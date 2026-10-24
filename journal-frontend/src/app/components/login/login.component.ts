
import { Component, OnInit, ViewChild } from '@angular/core';
import { FormBuilder, FormGroup, Validators, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { AuthService } from '../../core/services/auth.service';
import { CommonModule } from '@angular/common';
import { CaptchaComponent } from '../shared/captcha/captcha.component';
import { environment } from '../../../environments/environment';
import { syncFormFromDom, sanitizeAuthValue, type DomFieldBinding } from '../../core/utils/autofill-sync';

/** Inputs that autofill can fill without Angular noticing (see autofill-sync.ts). */
const LOGIN_FIELDS: DomFieldBinding[] = [
  { id: 'identifier', control: 'identifier' },
  { id: 'password', control: 'password' },
];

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
   * `loginForm.invalid`, stayed disabled. The user saw a grey button and could not log
   * in at all (desktop worked because typing emits `input`).
   *
   * Delegates to the shared helper so every auth form behaves identically.
   */
  private syncFromDom(): void {
    syncFormFromDom(this.loginForm, LOGIN_FIELDS);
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

    // MOBILE 401 GUARD: also sanitize the values Angular already holds. On a phone
    // autofill can write into the input AND leave a stale-but-truthy value in the
    // control, or the user pastes a credential with a trailing newline — either way
    // the payload carried invisible characters and Strapi answered 401 for correct
    // credentials. `syncFromDom` handles the DOM side; this covers the control side.
    const identifier = sanitizeAuthValue(this.loginForm.get('identifier')?.value).toLowerCase();
    const password = sanitizeAuthValue(this.loginForm.get('password')?.value);
    if (identifier !== this.loginForm.get('identifier')?.value) {
      this.loginForm.get('identifier')?.setValue(identifier);
    }
    if (password !== this.loginForm.get('password')?.value) {
      this.loginForm.get('password')?.setValue(password);
    }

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
      // Widget is usually invisible (managed) and solves itself. Distinguish "expired"
      // from "never loaded" — on mobile a blocked challenge looked identical to an
      // expired one, and the generic message sent people hunting a widget that wasn't there.
      this.captcha?.reset();
      this.errorMessage =
        this.captcha?.unavailableReason || 'The security check is not ready yet. Please try again.';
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
    // A 401 from Strapi's local provider means the identifier/password pair was
    // rejected. Say that plainly — and hint at the mobile-specific cause, because a
    // hidden character from autofill is the usual reason the SAME credentials work
    // on desktop. (Previously any 400/401 with an empty body also produced the
    // generic "Invalid email or password", hiding CAPTCHA and rate-limit failures.)
    if (err?.status === 401) {
      return msg || 'Invalid email or password. If these credentials work on desktop, retype the password — autofill can add invisible characters on mobile.';
    }
    if (err?.status === 400) {
      return msg || 'The sign-in request was rejected. Please retry.';
    }
    // A non-JSON body (proxy/Cloudflare HTML page) leaves `msg` empty — never let that
    // look like a credential problem.
    return msg || `Login failed (${err?.status ?? 'no response'}). Please try again.`;
  }
}

