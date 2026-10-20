
import { Component, OnInit, ViewChild } from '@angular/core';
import {
  AbstractControl,
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  ValidatorFn,
  Validators
} from '@angular/forms';
import { RouterModule } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { CommonModule } from '@angular/common';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';
import {
  INCOMPLETE_FORM_MESSAGE,
  syncFormFromDom,
  type DomFieldBinding,
} from '../../core/utils/autofill-sync';

/** Inputs that autofill can fill without Angular noticing (see autofill-sync.ts). */
const REGISTER_FIELDS: DomFieldBinding[] = [
  { id: 'username', control: 'username' },
  { id: 'email', control: 'email' },
  { id: 'password', control: 'password' },
  { id: 'passwordConfirmation', control: 'passwordConfirmation' },
  { id: 'terms', control: 'terms' },
];

/**
 * Mirrors the server-side policy in `password-policy.ts` so the user gets instant
 * feedback. The server remains the source of truth.
 */
const registerValidator: ValidatorFn = (group: AbstractControl): ValidationErrors | null => {
  const password: string = group.get('password')?.value ?? '';
  const confirm: string = group.get('passwordConfirmation')?.value ?? '';
  const username: string = (group.get('username')?.value ?? '').toString().toLowerCase().trim();
  const email: string = (group.get('email')?.value ?? '').toString().toLowerCase().trim();
  const errors: ValidationErrors = {};

  if (confirm && confirm !== password) errors['passwordMismatch'] = true;

  if (password) {
    if (password.length < 8 || password.length > 72) errors['passwordLength'] = true;
    if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
      errors['passwordComplexity'] = true;
    }
    const local = email.split('@')[0];
    const lower = password.toLowerCase();
    if (
      (username.length >= 3 && lower.includes(username)) ||
      (local.length >= 3 && lower.includes(local))
    ) {
      errors['passwordPersonal'] = true;
    }
  }

  return Object.keys(errors).length ? errors : null;
};

@Component({
  selector: 'app-register',
  templateUrl: './register.component.html',
  styleUrls: ['./register.component.scss'],
  standalone: true,
  imports: [ReactiveFormsModule, CommonModule, RouterModule, CaptchaComponent]
})
export class RegisterComponent implements OnInit {
  registerForm: FormGroup;
  errorMessage: string = '';
  showPassword = false;
  isSubmitting = false;
  captchaToken = '';

  /** Set to true after a successful register — shows the "check your email" screen. */
  registered = false;
  registeredEmail = '';

  readonly captchaEnabled = !!environment.captchaSiteKey;

  @ViewChild(CaptchaComponent) captcha?: CaptchaComponent;

  constructor(
    private fb: FormBuilder,
    private authService: AuthService
  ) {
    this.registerForm = this.fb.group(
      {
        username: ['', [Validators.required, Validators.minLength(3)]],
        email: ['', [Validators.required, Validators.email]],
        password: ['', [Validators.required]],
        passwordConfirmation: ['', [Validators.required]],
        terms: [false, [Validators.requiredTrue]]
      },
      { validators: registerValidator }
    );
  }

  ngOnInit(): void {}

  /**
   * Template hook for `(blur)` — reconciles autofilled values as soon as a field loses
   * focus, so validation state is correct before the user submits.
   * Public because Angular templates cannot call private members.
   */
  syncFromDomFromTemplate(): void {
    this.registerForm.markAllAsTouched();
  }

  // ===== password UX helpers =====

  get passwordValue(): string {
    return this.registerForm.get('password')?.value ?? '';
  }

  /** 0–4 score driving the strength meter. */
  get passwordScore(): number {
    const p = this.passwordValue;
    if (!p) return 0;
    let score = 0;
    if (p.length >= 8) score++;
    if (p.length >= 12) score++;
    if (/[a-z]/.test(p) && /[A-Z]/.test(p)) score++;
    if (/\d/.test(p) && /[^A-Za-z0-9]/.test(p)) score++;
    return Math.min(score, 4);
  }

  get strengthLabel(): string {
    return ['', 'Weak', 'Fair', 'Good', 'Strong'][this.passwordScore] || '';
  }

  get strengthPercent(): number {
    return this.passwordScore * 25;
  }

  get strengthClass(): string {
    return ['', 'strength-weak', 'strength-fair', 'strength-good', 'strength-strong'][this.passwordScore] || '';
  }

  /** First applicable (group-level) password/policy error, or ''. */
  get passwordError(): string {
    const form = this.registerForm;
    if (!this.passwordValue) return '';
    if (form.hasError('passwordLength')) return 'Password must be 8–72 characters long.';
    if (form.hasError('passwordComplexity')) {
      return 'Password must contain an uppercase letter, a lowercase letter and a digit.';
    }
    if (form.hasError('passwordPersonal')) {
      return 'Password must not contain your username or email address.';
    }
    const confirm = form.get('passwordConfirmation');
    if (confirm?.touched && confirm?.value && form.hasError('passwordMismatch')) {
      return 'Passwords do not match.';
    }
    return '';
  }

  onSubmit(): void {
    // Autofill writes into the DOM without emitting `input`, leaving the FormGroup
    // `invalid` while the fields look filled. Reconcile BEFORE validating.
    syncFormFromDom(this.registerForm, REGISTER_FIELDS);
    if (this.isSubmitting) return;

    if (this.registerForm.invalid) {
      this.registerForm.markAllAsTouched();
      this.errorMessage = this.passwordError || INCOMPLETE_FORM_MESSAGE;
      return;
    }

    if (this.captchaEnabled && !this.captchaToken) {
      // Invisible widget that expired/failed — request a fresh challenge.
      this.captcha?.reset();
      this.errorMessage = 'The security check expired. Please verify again.';
      return;
    }

    this.isSubmitting = true;
    this.errorMessage = '';

    const v = this.registerForm.value;
    const payload: any = {
      username: v.username,
      email: v.email,
      password: v.password,
      passwordConfirmation: v.passwordConfirmation,
      terms_accepted_at: new Date().toISOString(),
      terms_version: environment.termsVersion,
    };
    if (this.captchaEnabled) payload.captchaToken = this.captchaToken;

    this.authService.register(payload).subscribe({
      next: () => {
        this.isSubmitting = false;
        // Email confirmation is enforced — do NOT auto-login. Show the
        // "check your email" screen instead.
        this.registeredEmail = v.email;
        this.registered = true;
      },
      error: (err) => {
        this.isSubmitting = false;
        this.captcha?.reset();
        this.captchaToken = '';
        this.errorMessage = this.mapError(err);
      }
    });
  }

  /** Human readable message for the Strapi / middleware error response. */
  private mapError(err: any): string {
    const msg: string =
      err?.error?.error?.message || err?.error?.message || err?.message || '';

    if (err?.status === 429) {
      return 'Too many attempts. Please wait a few minutes and try again.';
    }
    if (/captcha/i.test(msg)) return msg;
    if (/already taken/i.test(msg) || /already registered/i.test(msg)) {
      return 'That email or username is already registered.';
    }
    if (err?.status === 400) return msg || 'Registration failed. Please check your details.';
    return msg || 'Registration failed. Please try again.';
  }
}

