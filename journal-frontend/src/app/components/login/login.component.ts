
import { Component, OnInit, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, Validators, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { CommonModule } from '@angular/common';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';

@Component({
  selector: 'app-login',
  templateUrl: './login.component.html',
  styleUrls: ['./login.component.scss'],
  standalone: true,
  imports: [ReactiveFormsModule, CommonModule, RouterModule, CaptchaComponent]
})
export class LoginComponent implements OnInit {
  loginForm: FormGroup;
  errorMessage: string = '';
  infoMessage: string = '';
  showPassword = false;
  isSubmitting = false;
  captchaToken = '';

  readonly captchaEnabled = !!environment.captchaSiteKey;

  @ViewChild(CaptchaComponent) captcha?: CaptchaComponent;

  constructor(
    private fb: FormBuilder,
    private authService: AuthService,
    private router: Router,
    private route: ActivatedRoute
  ) {
    this.loginForm = this.fb.group({
      identifier: ['', [Validators.required, Validators.email]],
      password: ['', Validators.required],
      rememberMe: [false]
    });
  }

  ngOnInit(): void {
    // The 401 interceptor redirects here with ?reason=expired.
    if (this.route.snapshot.queryParamMap.get('reason') === 'expired') {
      this.infoMessage = 'Your session expired. Please sign in again.';
    }
    // Coming back from a successful registration / email confirmation.
    if (this.route.snapshot.queryParamMap.get('registered') === '1') {
      this.infoMessage = 'Account created. Please confirm your email address, then sign in.';
    }
  }

  /**
   * Pull the REAL values out of the DOM into the Angular form.
   *
   * WHY: mobile password managers, autofill services and some in-app browsers write
   * straight into the input elements WITHOUT emitting an `input` event. Angular's
   * Reactive Forms only learn about changes through those events, so the FormGroup
   * stays `invalid` while the fields look filled in — and the submit button, bound to
   * `loginForm.invalid`, stays disabled. The user sees a grey button and cannot log in
   * at all (desktop works because typing emits `input`).
   *
   * Reads by element id, which is stable in the template. Never overwrites a value the
   * user typed (only assigns when it actually differs) so change detection stays quiet.
   */
  private syncFromDom(): void {
    if (typeof document === 'undefined') return;
    const read = (id: string): string =>
      (document.getElementById(id) as HTMLInputElement | null)?.value ?? '';

    const controls = this.loginForm.controls;
    const identifier = read('identifier');
    const password = read('password');

    if (controls['identifier'].value !== identifier) controls['identifier'].setValue(identifier);
    if (controls['password'].value !== password) controls['password'].setValue(password);
  }

  /**
   * Template hook for `(blur)` — reconciles autofilled values as soon as a field loses
   * focus, so the form (and its field errors) is already correct before the user submits.
   * Public because Angular templates cannot call private members.
   */
  syncFromDomFromTemplate(): void {
    this.syncFromDom();
    this.loginForm.markAllAsTouched();
  }

  onSubmit(): void {
    // Autofill must be reconciled BEFORE validating — otherwise a filled-in form is
    // rejected as empty (see syncFromDom).
    this.syncFromDom();

    if (this.isSubmitting) return;

    if (this.loginForm.invalid) {
      // Say what is missing instead of leaving a dead button (see the template).
      this.loginForm.markAllAsTouched();
      this.errorMessage = 'Please enter your email and password.';
      return;
    }

    this.errorMessage = '';
    this.infoMessage = '';

    if (this.captchaEnabled && !this.captchaToken) {
      // The widget is usually invisible (managed) and solves itself — if its token is
      // missing it has expired or failed. Ask for a fresh challenge explicitly.
      this.captcha?.reset();
      this.errorMessage = 'The security check expired. Please verify again.';
      return;
    }

    this.isSubmitting = true;

    const { rememberMe, ...credentials } = this.loginForm.value;
    const payload: any = { ...credentials };
    if (this.captchaEnabled) payload.captchaToken = this.captchaToken;

    this.authService.login(payload, !!rememberMe).subscribe({
      next: () => {
        this.isSubmitting = false;
        this.router.navigate(['/']);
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
    if (/confirmed/i.test(msg)) {
      return 'Your email address is not confirmed yet. Check your inbox for the confirmation link.';
    }
    if (err?.status === 400) {
      return msg || 'Invalid email or password.';
    }
    return msg || 'Login failed. Please try again.';
  }
}

