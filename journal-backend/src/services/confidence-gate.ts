/**
 * CONFIDENCE GATE — nijedan trejd ispod korisnikovog praga pouzdanosti.
 *
 * WHY THIS EXISTS
 * ---------------
 * Pre ovoga `confidence` NIJE bio filter nigde u sistemu. Jedina tri mesta gde
 * se poredio sa brojem:
 *
 *   - price-engine.ts   `confidence >= 60`  → bira LLM-suggested RR (ne blokira)
 *   - sl-tp-calculator  confidence ±0.5     → podešava RR (ne blokira)
 *   - email.ts          `>= 70`             → boja u mejlu (ne blokira)
 *
 * Jedini uslov za ulaz bio je `setupValid`. LLM je mogao vratiti
 * `setupValid: true, confidence: 12` i trejd je išao na broker. Zato su oba
 * engine-a ulazila u setup-e koje je i sam model ocenio kao slabe.
 *
 * PRAVILO
 * -------
 *   confidence >= minConfidence  → prolazi
 *   confidence <  minConfidence  → SKIP (i nikad ne ublažavaj na "skoro pa OK")
 *
 * Prag je PER-USER (`ai_trader_min_confidence`, default 75) i čita se LIVE na
 * mestu izvršenja — isto kao `resolveUserRiskPercent`. Vrednost zapisana u
 * `config`/`zone` na startu bi bila zastarela posle promene u Trading Settings.
 *
 * NEPOZNAT CONFIDENCE ≠ 50
 * ------------------------
 * Ranije je parser tiho vraćao 50 kada LLM ne vrati broj (`price-engine.ts`).
 * Uz prag 75 to je bio tihi SKIP sa pogrešnim razlogom — ili, gore, propuštanje
 * kada je prag niži. Ovde se takav slučaj tretira kao `unknown` i NIKAD ne
 * prolazi: trejd bez izmerene pouzdanosti nije trejd koji smo odobrili.
 */

/**
 * Default prag pouzdanosti — isti kao user schema default.
 *
 * 70, ne 80: node confidence skala (node-decision KORAK C) daje realnom dobrom
 * setup-u 75-91, a "moderate zona + oba TF usklađena + prosečan wick" tačno 67.
 * Prag 80 je zato zahtevao ILI jaku zonu ILI savršen wick da bi bilo šta prošlo,
 * a AutoTrader zone nikad nisu 'strong' — pa je 80% bilo praktično neprobojno.
 * 70 propušta kvalitetan setup, a i dalje odbija slab (50-65).
 */
export const DEFAULT_MIN_CONFIDENCE = 70;
/** Donja granica koju prihvatamo iz UI-ja (ispod ovoga gate gubi smisao). */
export const MIN_MIN_CONFIDENCE = 0;
/** Gornja granica — 100 bi značilo "nikad ne uđi". */
export const MAX_MIN_CONFIDENCE = 100;

/** Odakle dolazi ocena pouzdanosti. */
export type ConfidenceSource =
  /** LLM je vratio setupValid + confidence. */
  | 'llm'
  /** Node je prihvatio bez LLM-a (nodeDecisionFunnel 'accept'). */
  | 'node';

export interface ConfidenceVerdict {
  /** Da li trejd sme da ide dalje. */
  pass: boolean;
  /** Zašto ne (kada `pass === false`). */
  reason: string;
  /** Ocena koja je proveravana (može biti `null` = nepoznata). */
  confidence: number | null;
  /** Prag koji je primenjen. */
  minConfidence: number;
  /** Da li je ocena bila poznata (nepoznata nikad ne prolazi). */
  known: boolean;
}

/**
 * Koercuj zapisanu vrednost u upotrebljiv prag.
 * Vraća `null` za sve što nije konačan broj u dozvoljenom opsegu, da pozivalac
 * može da padne na default (nikad na "0 = sve prolazi").
 */
export function normalizeMinConfidence(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return null;
  if (num < MIN_MIN_CONFIDENCE || num > MAX_MIN_CONFIDENCE) return null;
  return num;
}

/**
 * Oceni da li confidence prolazi prag.
 *
 * Čista funkcija — bez DB-a, bez Strapi-ja (lako se testira).
 *
 * @param confidence    ocena 0-100 ili `null`/`undefined` kada je nepoznata
 * @param minConfidence prag (default `DEFAULT_MIN_CONFIDENCE`)
 * @param source        'llm' ili 'node' (samo za tekst razloga)
 */
export function evaluateConfidence(params: {
  confidence: number | null | undefined;
  minConfidence?: number;
  source: ConfidenceSource;
}): ConfidenceVerdict {
  const minConfidence = normalizeMinConfidence(params.minConfidence) ?? DEFAULT_MIN_CONFIDENCE;
  const raw = params.confidence;

  // Nepoznata ocena NIKAD ne prolazi: nemamo osnova da tvrdimo da je setup
  // dovoljno pouzdan. (Ranije je fallback bio 50 — broj izmišljen u parseru.)
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) {
    return {
      pass: false,
      reason:
        `${params.source} did not return a confidence score — treating the setup as unrated ` +
        `(the ${minConfidence}% minimum cannot be verified)`,
      confidence: null,
      minConfidence,
      known: false,
    };
  }

  const confidence = Math.min(100, Math.max(0, Number(raw)));
  if (confidence >= minConfidence) {
    return {
      pass: true,
      reason: `${params.source} confidence ${confidence}% ≥ minimum ${minConfidence}%`,
      confidence,
      minConfidence,
      known: true,
    };
  }

  return {
    pass: false,
    reason:
      `${params.source} confidence ${confidence}% is below your ${minConfidence}% minimum — ` +
      `setup skipped to protect the balance`,
    confidence,
    minConfidence,
    known: true,
  };
}

/**
 * Pročitaj korisnikov prag pouzdanosti iz baze (LIVE, na mestu izvršenja).
 *
 * @param strapi   Strapi instance
 * @param userId   numerički id korisnika
 * @param fallback vrednost kada lookup padne ili je zapis nevalidan
 */
export async function resolveUserMinConfidence(
  strapi: any,
  userId: number,
  fallback: number = DEFAULT_MIN_CONFIDENCE
): Promise<number> {
  const safeFallback = normalizeMinConfidence(fallback) ?? DEFAULT_MIN_CONFIDENCE;

  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({
      where: { id: userId },
    });
    const live = normalizeMinConfidence(user?.ai_trader_min_confidence);
    if (live !== null) return live;
  } catch (err: any) {
    strapi?.log?.warn(
      `[ConfidenceGate] Could not read ai_trader_min_confidence for user ${userId}: ` +
        `${err.message} — using ${safeFallback}%`
    );
  }

  return safeFallback;
}

/**
 * Break-even win rate za dati R:R — koliko procenata trejdova mora biti
 * pozitivno da bi sistem bio na nuli PRE troškova.
 *
 *   RR 1:2  → 33.3%   RR 1:1.5 → 40.0%   RR 1:3 → 25.0%
 *
 * Zašto se ovo loguje uz svaki trejd: korisnik vidi da "1 od 3 pozitivnih" na
 * 1:2 nije profit nego tačno nula, a sa spread-om i komisijom je minus. Bez
 * ovog broja statistika deluje bolje nego što jeste.
 */
export function breakEvenWinRatePct(rrMultiplier: number): number | null {
  if (!Number.isFinite(rrMultiplier) || rrMultiplier <= 0) return null;
  return (1 / (1 + rrMultiplier)) * 100;
}

/**
 * Ljudski čitljiva linija za log: R:R + potreban win rate.
 */
export function describeRrEconomics(rrMultiplier: number): string {
  const be = breakEvenWinRatePct(rrMultiplier);
  if (be === null) return `R:R 1:${rrMultiplier.toFixed(2)}`;
  return (
    `R:R 1:${rrMultiplier.toFixed(2)} → break-even win rate ${be.toFixed(1)}% ` +
    `(before spread/commission)`
  );
}

