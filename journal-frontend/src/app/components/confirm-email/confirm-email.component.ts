
import { Component, OnInit, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, RouterModule } from '@angular/router';
import { CommonModule } from '@angular/common';
import { AuthService } from '../../core/services/auth.service';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';

type ConfirmStatus = 'pending' | 'success' | 'error';

@Component({
  selector: 'app-confirm-email',
  templateUrl: './confirm-email.component.html',
  styleUrls: ['./confirm-email.component.scss'],
  standalone: true,
  imports: [ReactiveFormsModule, CommonModule, RouterModule, CaptchaComponent]
})
export class ConfirmEmailComponent implements OnInit {
  status: ConfirmStatus = 'pending';
  errorMessage = '';

  resendForm: FormGroup;
  resendCaptchaToken = '';
  resendMessage = '';
  resendError = '';
  isResending = false;

  readonly captchaEnabled = !!environment.captchaSiteKey;

  @ViewChild(CaptchaComponent) captcha?: CaptchaComponent;

  constructor(
    private route: ActivatedRoute,
    private authService: AuthService,
    private fb: FormBuilder
  ) {
    this.resendForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]]
    });
  }

  ngOnInit(): void {
    const params = this.route.snapshot.queryParamMap;
    const token = params.get('confirmation') || params.get('confirmation_token') || '';

    // Strapi confirms on the backend and then 302-redirects the browser here
    // (email_confirmation_redirection = <APP_URL>/confirm-email), so arriving
    // WITHOUT a token means the account was already confirmed successfully.
    if (!token) {
      this.status = 'success';
      return;
    }

    // In-app flow (link kept its token) — confirm directly against the API so we
    // can report failures such as an expired or already-used token.
    this.authService.confirmEmail(token).subscribe({
      next: () => {
        this.status = 'success';
      },
      error: (err) => {
        const msg: string = err?.error?.error?.message || err?.error?.message || '';
        // Status 0 = the request never completed a readable response (e.g. the
        // backend's 302 to the frontend was blocked by CORS). The confirmation
        // itself may well have succeeded, so don't scare the user.
        if (err?.status === 0) {
          this.status = 'success';
          return;
        }
        this.status = 'error';
        this.errorMessage =
          msg || 'This confirmation link is invalid or has already been used.';
      }
    });
  }

  onResend(): void {
    if (this.resendForm.invalid || this.isResending) return;

    if (this.captchaEnabled && !this.resendCaptchaToken) {
      this.resendError = 'Please complete the CAPTCHA verification.';
      return;
    }

    this.isResending = true;
    this.resendMessage = '';
    this.resendError = '';

    this.authService
      .resendConfirmation(this.resendForm.value.email, this.captchaEnabled ? this.resendCaptchaToken : undefined)
      .subscribe({
        next: () => {
          this.isResending = false;
          this.resendMessage = 'Confirmation email sent. Please check your inbox.';
        },
        error: (err) => {
          this.isResending = false;
          this.captcha?.reset();
          this.resendCaptchaToken = '';
          this.resendError =
            err?.status === 429
              ? 'Too many attempts. Please wait a few minutes and try again.'
              : (err?.error?.error?.message || err?.error?.message || 'Could not resend the email.');
        }
      });
  }
}
