/**
 * LEVEL PARSING — deljeni parseri za nivoe cena iz stringova.
 *
 * AI Monitor alerati čuvaju nivoe kao stringove ("4358.05000 - 4364.82500"), pa ih
 * i trade-sync (uparivanje trejda sa alertom) i AI Monitor auto-execute (validacija
 * nivoa pre ordera) moraju parsirati na isti način.
 */

export interface PriceRange {
  min: number;
  max: number;
  mid: number;
}

/**
 * Parsira string sa jednim ili dva (ili više) brojeva u raspon cena.
 * Vraća `null` kada nema nijednog upotrebljivog broja.
 */
export function parsePriceRange(value: unknown): PriceRange | null {
  const numbers = String(value ?? '').match(/\d+(?:\.\d+)?/g);
  if (!numbers || numbers.length === 0) return null;

  const parsed = numbers.map(Number).filter(n => Number.isFinite(n) && n > 0);
  if (parsed.length === 0) return null;

  const min = Math.min(...parsed);
  const max = Math.max(...parsed);
  return { min, max, mid: (min + max) / 2 };
}
