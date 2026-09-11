/**
 * Password policy — shared by register and reset-password.
 *
 * Enforced SERVER-SIDE so it cannot be bypassed by calling the API directly
 * (the frontend check is only a convenience).
 */

export interface PasswordPolicyResult {
  valid: boolean;
  errors: string[];
}

const MIN_LENGTH = 8;
const MAX_LENGTH = 72; // bcrypt only uses the first 72 bytes

/** Very small common-password denylist (extend / swap for a breached-password API later). */
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password123', '12345678', '123456789', 'qwerty123',
  'letmein', 'iloveyou', 'admin123', 'welcome1', 'zaq12wsx', 'abc12345', 'passw0rd',
]);

/**
 * Validate a password against the policy.
 * Optionally cross-checks against the username / email local-part.
 */
export function validatePassword(
  password: string,
  opts: { username?: string; email?: string } = {}
): PasswordPolicyResult {
  const errors: string[] = [];
  const pw = String(password ?? '');

  if (pw.length < MIN_LENGTH) errors.push(`Password must be at least ${MIN_LENGTH} characters.`);
  if (pw.length > MAX_LENGTH) errors.push(`Password must be at most ${MAX_LENGTH} characters.`);
  if (!/[a-z]/.test(pw)) errors.push('Password must contain a lowercase letter.');
  if (!/[A-Z]/.test(pw)) errors.push('Password must contain an uppercase letter.');
  if (!/[0-9]/.test(pw)) errors.push('Password must contain a number.');
  if (COMMON_PASSWORDS.has(pw.toLowerCase())) errors.push('Password is too common — choose something less predictable.');

  const local = String(opts.email || '').split('@')[0]?.toLowerCase();
  if (local && local.length >= 3 && pw.toLowerCase().includes(local)) {
    errors.push('Password must not contain your email address.');
  }
  if (opts.username && opts.username.length >= 3 && pw.toLowerCase().includes(opts.username.toLowerCase())) {
    errors.push('Password must not contain your username.');
  }

  return { valid: errors.length === 0, errors };
}
