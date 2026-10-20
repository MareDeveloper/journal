
import { Component, OnInit, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { CommonModule } from '@angular/common';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';
import {
  syncFormFromDom,
  type DomFieldBinding,
} from '../../core/utils/autofill-sync';

/** Inputs that autofill can fill without Angular noticing (see autofill-sync.ts). */
const FORGOT_FIELDS: DomFieldBinding[] = [{ id: 'email', control: 'email' }];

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

  /**
   * Template hook for `(blur)` — reconciles autofilled values as soon as the field loses
   * focus. Public because Angular templates cannot call private members.
   */
  syncFromDomFromTemplate(): void {
    this.forgotForm.markAllAsTouched();
  }

  onSubmit(): void {
    // Autofill writes into the DOM without emitting `input` — reconcile first.
    syncFormFromDom(this.forgotForm, FORGOT_FIELDS);
    if (this.isSubmitting) return;

    if (this.forgotForm.invalid) {
      this.forgotForm.markAllAsTouched();
      this.errorMessage = 'Enter a valid email address.';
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
