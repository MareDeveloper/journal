/**
 * AUTOFILL RECONCILIATION for the auth forms.
 *
 * WHY THIS EXISTS
 * ---------------
 * Angular Reactive Forms learn about values ONLY through `input` events. Mobile password
 * managers, autofill services and some in-app browsers write straight into the `<input>`
 * elements without emitting one — so a visibly filled form stays `invalid` in the
 * FormGroup. Any submit button bound to `form.invalid` then stays permanently disabled
 * and the user cannot submit at all (this is exactly the "Login button is grey on my
 * phone" bug).
 *
 * Two rules for every auth form:
 *   1. call `syncFormFromDom()` BEFORE validating on submit;
 *   2. never bind the submit button to `form.invalid` — only to `isSubmitting`.
 *
 * Fields are addressed by their element `id`, which is stable in these templates.
 */
export interface DomFieldBinding {
  /** `id` attribute of the input in the template. */
  id: string;
  /** Name of the FormControl it drives. */
  control: string;
}

/**
 * Strip characters that mobile keyboards / password managers inject but the user
 * never typed.
 *
 * INCIDENT: login worked on desktop and returned 401 ("Invalid identifier or
 * password") on a phone for the SAME credentials. The request reached Strapi's
 * controller (so the CAPTCHA passed) and bcrypt rejected the password.
 *
 * iOS password autofill and some Android keyboards write characters that are
 * invisible in a password field but DO travel in the payload:
 *   - U+00A0 NO-BREAK SPACE (iOS inserts it when autofilling around a space)
 *   - U+200B ZERO-WIDTH SPACE / U+FEFF ZERO-WIDTH NO-BREAK SPACE (BOM)
 *   - U+2028/2029 line/paragraph separators from a paste
 *   - a trailing "\n" from an "Enter" in the field
 * Autocapitalize/autocorrect can also silently change the first letter or turn
 * "–" into "-" , which no template attribute can undo — but trimming the
 * whitespace/zero-width family fixes the overwhelming majority of cases.
 *
 * Passwords are otherwise preserved EXACTLY (no case change, no internal-space
 * remover) — a password may legitimately contain spaces.
 */
export function sanitizeAuthValue(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    // Zero-width + BOM + line/paragraph separators (all invalid in credentials).
    .replace(/[\u200B-\u200D\uFEFF\u2028\u2029]/g, '')
    // Non-breaking / thin / hair spaces -> a normal space, so a stray NBSP from
    // autofill does not silently become part of the password.
    .replace(/[\u00A0\u2007\u202F\u2009\u200A]/g, ' ')
    // Control characters (includes the trailing \n / \r from an "Enter" key).
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]/g, '')
    // Leading/trailing whitespace: never part of a credential.
    .trim();
}

/**
 * Copy the REAL values out of the DOM into `form`.
 *
 * Only assigns when the value actually differs, so change detection and
 * `valueChanges` subscribers are not spammed on every keystroke/blur.
 *
 * Text/email/password values pass through `sanitizeAuthValue()` — see the incident
 * note there (mobile autofill injecting invisible characters caused a 401).
 *
 * Safe to call when `document` is unavailable (SSR / unit tests) — it simply returns.
 */
export function syncFormFromDom(
  form: { controls: Record<string, { value: unknown; setValue(v: unknown): void }> },
  fields: DomFieldBinding[],
): void {
  if (typeof document === 'undefined') return;

  for (const { id, control } of fields) {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (!el) continue;

    // Checkboxes must be read via `checked`; text/email/password via `value`.
    const raw = el.type === 'checkbox' ? el.checked : el.value;
    const next = typeof raw === 'string' ? sanitizeAuthValue(raw) : raw;

    // Keep the input element itself in sync, otherwise it still shows the dirty
    // value and the next sync would "restore" it.
    if (typeof next === 'string' && el.value !== next) {
      el.value = next;
    }

    const current = form.controls[control]?.value;
    if (current !== next) form.controls[control]?.setValue(next);
  }
}

/** Message shown when a submit is blocked by missing/invalid input (never a dead button). */
export const INCOMPLETE_FORM_MESSAGE = 'Please fill in all required fields.';
