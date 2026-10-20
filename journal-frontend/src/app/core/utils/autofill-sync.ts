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
 * Copy the REAL values out of the DOM into `form`.
 *
 * Only assigns when the value actually differs, so change detection and
 * `valueChanges` subscribers are not spammed on every keystroke/blur.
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
    const next = el.type === 'checkbox' ? el.checked : el.value;
    const current = form.controls[control]?.value;
    if (current !== next) form.controls[control]?.setValue(next);
  }
}

/** Message shown when a submit is blocked by missing/invalid input (never a dead button). */
export const INCOMPLETE_FORM_MESSAGE = 'Please fill in all required fields.';
