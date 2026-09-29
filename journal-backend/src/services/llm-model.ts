/**
 * LLM MODEL CONFIG — jedan izvor istine za modele koje backend koristi.
 *
 * Model se menja BEZ izmene koda: postavi `DEEPSEEK_MODEL` / `GEMINI_MODEL` u .env.
 *
 * DeepSeek API (zvanična lista modela):
 *   `deepseek-flash`  = **DeepSeek-V4.1-Flash** — 1M kontekst, 384K max output, JSON output,
 *                       najjeftiniji ($0.15/$0.60 po 1M off-peak) i najveći concurrency (2500)
 *                       → default za Engine odluke (Price Engine / Auto-Trader / filter u sivoj zoni).
 *   `deepseek-v4-pro` = DeepSeek-V4-Pro-0813 — skuplji ($0.66/$1.98) i sporiji (concurrency 500);
 *                       ima smisla samo za retke, teške analize (npr. AI review trejda).
 *   (legacy imena `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp` se još prihvataju, ali su
 *    penzionisana — servira ih V4.1-Flash; `deepseek-chat`/`deepseek-reasoner` nisu u novoj listi.)
 *
 * THINKING MODE: DeepSeek ga uključuje PO DEFAULTU sa effort=high, što svaku odluku (svaki
 * gray-zone filter u Engine-u) čini sporijom i skupljom. Za trgovanje je prioritet brzina, pa je
 * default ovde `disabled`. Ako želiš maksimalan kvalitet analize po ceni latencije, postavi
 * `DEEPSEEK_THINKING=enabled` (i opciono `DEEPSEEK_REASONING_EFFORT=high`).
 *
 * Napomena: u thinking modu `temperature`/`presence_penalty`/`frequency_penalty` nemaju efekta.
 */

const THINKING_VALUES = ['enabled', 'disabled'] as const;
export type DeepSeekThinking = (typeof THINKING_VALUES)[number];

const EFFORT_VALUES = ['low', 'medium', 'high', 'max'] as const;
export type DeepSeekReasoningEffort = (typeof EFFORT_VALUES)[number];

function pickFrom<T extends readonly string[]>(value: string | undefined, allowed: T, fallback: T[number]): T[number] {
  const v = String(value ?? '').trim().toLowerCase();
  return (allowed as readonly string[]).includes(v) ? (v as T[number]) : fallback;
}

/** DeepSeek model id used by every backend LLM call (engine decisions, mentor, reviews). */
export const DEEPSEEK_MODEL: string = (process.env.DEEPSEEK_MODEL || 'deepseek-flash').trim();

/**
 * DeepSeek thinking mode for those calls. Default `disabled` = fastest + cheapest, which is what
 * a trading engine needs (the LLM is only a filter in the node funnel's gray zone).
 */
export const DEEPSEEK_THINKING: DeepSeekThinking = pickFrom(process.env.DEEPSEEK_THINKING, THINKING_VALUES, 'disabled');

/** Only sent when thinking is enabled — `high` is DeepSeek's own default. */
export const DEEPSEEK_REASONING_EFFORT: DeepSeekReasoningEffort = pickFrom(
  process.env.DEEPSEEK_REASONING_EFFORT,
  EFFORT_VALUES,
  'high',
);

/** Gemini model id (used when the user's configured provider is Gemini). */
export const GEMINI_MODEL: string = (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();

/** Request body fragment for the DeepSeek chat/completions call. */
export function deepSeekModelParams(): Record<string, unknown> {
  const params: Record<string, unknown> = { model: DEEPSEEK_MODEL, thinking: { type: DEEPSEEK_THINKING } };
  if (DEEPSEEK_THINKING === 'enabled') {
    params.reasoning_effort = DEEPSEEK_REASONING_EFFORT;
  }
  return params;
}

/**
 * Human-readable model name for a provider, used for display/provenance (e.g. the
 * AI Review footer, the per-trade chat header). Purely cosmetic — never used to
 * route a request.
 */
export function describeReviewModel(provider: string | null | undefined): string {
  const p = String(provider || '').trim().toLowerCase();
  if (p === 'gemini') return GEMINI_MODEL;
  if (p === 'deepseek' || p === '') return DEEPSEEK_MODEL;
  return p;
}
