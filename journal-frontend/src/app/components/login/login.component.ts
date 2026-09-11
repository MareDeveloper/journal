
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

  onSubmit(): void {
    if (this.loginForm.invalid || this.isSubmitting) return;

    if (this.captchaEnabled && !this.captchaToken) {
      this.errorMessage = 'Please complete the CAPTCHA verification.';
      return;
    }

    this.isSubmitting = true;
    this.errorMessage = '';
    this.infoMessage = '';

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

