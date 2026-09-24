
import { Component, OnInit, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { CommonModule } from '@angular/common';
import { AuthService } from '../../core/services/auth.service';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';
import {
  passwordPolicyError,
  passwordPolicyValidator,
  passwordStrength,
  STRENGTH_CLASSES,
  STRENGTH_LABELS
} from '../../core/validators/password.validator';

@Component({
  selector: 'app-reset-password',
  templateUrl: './reset-password.component.html',
  styleUrls: ['./reset-password.component.scss'],
  standalone: true,
  imports: [ReactiveFormsModule, CommonModule, RouterModule, CaptchaComponent]
})
export class ResetPasswordComponent implements OnInit {
  resetForm: FormGroup;
  errorMessage = '';
  isSubmitting = false;
  captchaToken = '';
  showPassword = false;
  done = false;

  /** The `code` emailed by Strapi, taken from the URL. */
  code = '';

  readonly captchaEnabled = !!environment.captchaSiteKey;

  @ViewChild(CaptchaComponent) captcha?: CaptchaComponent;

  constructor(
    private fb: FormBuilder,
    private authService: AuthService,
    private router: Router,
    private route: ActivatedRoute
  ) {
    this.resetForm = this.fb.group(
      {
        password: ['', [Validators.required]],
        passwordConfirmation: ['', [Validators.required]]
      },
      { validators: passwordPolicyValidator }
    );
  }

  ngOnInit(): void {
    this.code = this.route.snapshot.queryParamMap.get('code')
      || this.route.snapshot.queryParamMap.get('reset_password_token')
      || '';

    if (!this.code) {
      this.errorMessage = 'This reset link is invalid or has expired. Please request a new one.';
    }
  }

  get passwordValue(): string {
    return this.resetForm.get('password')?.value ?? '';
  }

  get passwordScore(): number {
    return passwordStrength(this.passwordValue);
  }

  get strengthLabel(): string {
    return STRENGTH_LABELS[this.passwordScore] || '';
  }

  get strengthPercent(): number {
    return this.passwordScore * 25;
  }

  get strengthClass(): string {
    return STRENGTH_CLASSES[this.passwordScore] || '';
  }

  get passwordError(): string {
    return passwordPolicyError(this.resetForm);
  }

  onSubmit(): void {
    if (this.resetForm.invalid || this.isSubmitting || !this.code) return;

    if (this.captchaEnabled && !this.captchaToken) {
      this.errorMessage = 'Please complete the CAPTCHA verification.';
      return;
    }

    this.isSubmitting = true;
    this.errorMessage = '';

    const payload: any = {
      code: this.code,
      password: this.resetForm.value.password,
      passwordConfirmation: this.resetForm.value.passwordConfirmation
    };
    if (this.captchaEnabled) payload.captchaToken = this.captchaToken;

    this.authService.resetPassword(payload).subscribe({
      // Strapi also returns a jwt here, but we deliberately do NOT auto-login:
      // the user signs in explicitly so email confirmation stays enforced.
      next: () => {
        this.isSubmitting = false;
        this.done = true;
      },
      error: (err) => {
        this.isSubmitting = false;
        this.captcha?.reset();
        this.captchaToken = '';
        this.errorMessage = this.mapError(err);
      }
    });
  }

  private mapError(err: any): string {
    const msg: string =
      err?.error?.error?.message || err?.error?.message || err?.message || '';

    if (err?.status === 429) {
      return 'Too many attempts. Please wait a few minutes and try again.';
    }
    if (/incorrect code|invalid.*code|expired/i.test(msg)) {
      return 'This reset link is invalid or has expired. Please request a new one.';
    }
    return msg || 'Could not reset the password. Please request a new link.';
  }
}
