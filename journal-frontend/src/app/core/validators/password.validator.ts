import { AbstractControl, ValidationErrors, ValidatorFn } from '@angular/forms';

/**
 * Client-side mirror of the server-side password policy (`password-policy.ts`).
 * The server remains the source of truth — this only gives instant feedback.
 *
 * Applied as a GROUP validator on forms containing:
 *   password, passwordConfirmation, and (optionally) username / email.
 */
export const passwordPolicyValidator: ValidatorFn = (
  group: AbstractControl
): ValidationErrors | null => {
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

/** 0–4 score driving the strength meter. */
export function passwordStrength(password: string): number {
  if (!password) return 0;
  let score = 0;
  if (password.length >= 8) score++;
  if (password.length >= 12) score++;
  if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score++;
  if (/\d/.test(password) && /[^A-Za-z0-9]/.test(password)) score++;
  return Math.min(score, 4);
}

export const STRENGTH_LABELS = ['', 'Weak', 'Fair', 'Good', 'Strong'];
export const STRENGTH_CLASSES = ['', 'strength-weak', 'strength-fair', 'strength-good', 'strength-strong'];

/** First applicable (group-level) password/policy error, or '' when none apply. */
export function passwordPolicyError(form: AbstractControl): string {
  const password = form.get('password')?.value ?? '';
  if (!password) return '';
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
