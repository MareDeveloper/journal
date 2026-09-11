
import { Component, OnInit, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { CommonModule } from '@angular/common';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';

@Component({
  selector: 'app-forgot-password',
  templateUrl: './forgot-password.component.html',
  styleUrls: ['./forgot-password.component.scss'],
  standalone: true,
  imports: [ReactiveFormsModule, CommonModule, RouterModule, CaptchaComponent]
})
export class ForgotPasswordComponent implements OnInit {
  forgotForm: FormGroup;
  errorMessage = '';
  isSubmitting = false;
  captchaToken = '';
  sent = false;
  sentEmail = '';

  readonly captchaEnabled = !!environment.captchaSiteKey;

  @ViewChild(CaptchaComponent) captcha?: CaptchaComponent;

  constructor(private fb: FormBuilder, private authService: AuthService) {
    this.forgotForm = this.fb.group({
      email: ['', [Validators.required, Validators.email]]
    });
  }

  ngOnInit(): void {}

  onSubmit(): void {
    if (this.forgotForm.invalid || this.isSubmitting) return;

    if (this.captchaEnabled && !this.captchaToken) {
      this.errorMessage = 'Please complete the CAPTCHA verification.';
      return;
    }

    this.isSubmitting = true;
    this.errorMessage = '';

    const email = this.forgotForm.value.email;
    const payload: any = { email };
    if (this.captchaEnabled) payload.captchaToken = this.captchaToken;

    this.authService.forgotPassword(payload).subscribe({
      next: () => {
        this.isSubmitting = false;
        this.sentEmail = email;
        this.sent = true;
      },
      error: (err) => {
        this.isSubmitting = false;
        this.captcha?.reset();
        this.captchaToken = '';
        // Never reveal whether the email exists — only surface rate limiting.
        if (err?.status === 429) {
          this.errorMessage = 'Too many attempts. Please wait a few minutes and try again.';
          return;
        }
        // Strapi returns 400 for an unknown email; treat it as success to avoid
        // leaking account existence, but still show the generic confirmation.
        this.sentEmail = email;
        this.sent = true;
      }
    });
  }
}
