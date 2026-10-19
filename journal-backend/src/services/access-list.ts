/**
 * MEMBERSHIP TEST for the owner's access lists (`ai_auto_trade_users`,
 * `ai_trader_access_users`).
 *
 * WHY THIS EXISTS
 * ---------------
 * These lists live in a JSON column, so what is stored is whatever the writer put there.
 * The old check was `accessUsers.includes(userId)` — a STRICT comparison, so any of these
 * denied access to a user the owner had genuinely approved:
 *   ["7"]      → string vs number mismatch
 *   [null]     → a NaN slipped in from a non-numeric id
 *   ["7.0"]    → JSON round-trip through another service
 *   [7, "7"]   → mixed writers
 *
 * Access is a permission decision, so it must be robust to representation while still
 * being exact about identity: we compare NORMALISED numbers, and anything that is not a
 * valid integer id is ignored rather than silently matching.
 */
export function normalizeIdList(raw: any): number[] {
  let list: any[] = [];

  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    // Some deployments store the JSON-encoded form as text.
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      list = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      list = trimmed.split(',');
    }
  } else if (raw && typeof raw === 'object') {
    return [];
  }

  const out = new Set<number>();
  for (const item of list) {
    if (typeof item === 'number') {
      if (Number.isInteger(item) && item > 0) out.add(item);
      continue;
    }
    if (typeof item === 'string') {
      const n = Number(item.trim());
      if (Number.isInteger(n) && n > 0) out.add(n);
    }
    // null / NaN / objects / booleans: ignored on purpose.
  }
  return Array.from(out);
}

/** Does the owner's list contain this user id? (Type-safe, see `normalizeIdList`.) */
export function isUserInAccessList(raw: any, userId: number): boolean {
  return normalizeIdList(raw).includes(userId);
}
