/**
 * Server-side Engine Log Store
 *
 * The engines emit their logs over Socket.io into the user's room. A user who is
 * logged out — or simply not on the page — never receives them, so the history of
 * what the engines did while they were away was lost.
 *
 * This store records every emitted engine log + AI-reasoning event per user, keeps
 * a bounded in-memory ring buffer (same caps as the frontend), and flushes it to the
 * user record on a throttle. The frontend then loads the history on next visit, so
 * the logs are visible regardless of whether the user was watching.
 */

const ENGINE_CAP = 500;        // mirrors MAX_ENGINE_LOGS on the frontend
const REASONING_CAP = 100;     // mirrors MAX_AI_REASONING_LOGS on the frontend
const FLUSH_INTERVAL_MS = 10_000;
const PHASE1_SEEN_CAP = 2_000; // per-user dedup memory for phase-1 price spam

export interface StoredEngineLogs {
  engine: any[];
  reasoning: any[];
}

interface UserLogBuffer {
  engine: any[];
  reasoning: any[];
  dirty: boolean;
  /** True once the DB history has been merged in (guards the first flush). */
  hydrated: boolean;
  hydrating: boolean;
  /** phase1 dedup: one entry per pair+timeframe+integer price level. */
  seenPhase1: Set<string>;
}

const buffers = new Map<number, UserLogBuffer>();
let flushTimer: NodeJS.Timeout | null = null;
let strapiRef: any = null;

function getBuffer(userId: number): UserLogBuffer {
  let buf = buffers.get(userId);
  if (!buf) {
    buf = { engine: [], reasoning: [], dirty: false, hydrated: false, hydrating: false, seenPhase1: new Set() };
    buffers.set(userId, buf);
  }
  return buf;
}

/**
 * Merge the previously persisted history into the in-memory buffer. Runs once per
 * user (lazily, on the first recorded event) so a process restart does not wipe
 * the stored history on the first flush.
 */
async function hydrate(userId: number): Promise<void> {
  const buf = getBuffer(userId);
  if (buf.hydrated || buf.hydrating || !strapiRef) return;
  buf.hydrating = true;
  try {
    const user = await strapiRef.db.query('plugin::users-permissions.user').findOne({ where: { id: userId } });
    const stored = user?.engine_logs as StoredEngineLogs | undefined;
    if (stored && typeof stored === 'object') {
      const prevEngine = Array.isArray(stored.engine) ? stored.engine : [];
      const prevReasoning = Array.isArray(stored.reasoning) ? stored.reasoning : [];
      // Both lists are newest-first; the freshly recorded events are newer, so they
      // stay in front and the persisted history is appended behind them.
      buf.engine = [...buf.engine, ...prevEngine].slice(0, ENGINE_CAP);
      buf.reasoning = [...buf.reasoning, ...prevReasoning].slice(0, REASONING_CAP);
    }
  } catch {
    // best-effort — an empty history is better than blocking the flush forever
  } finally {
    buf.hydrated = true;
    buf.hydrating = false;
    buf.dirty = true;
  }
}

/**
 * Record a `price-engine:log` event for a user. Synchronous + allocation-light so
 * it can be called from the engines' emit path without any await.
 */
export function recordEngineLog(userId: number, event: any): void {
  if (!Number.isFinite(userId) || userId <= 0 || !event) return;
  const buf = getBuffer(userId);
  if (!buf.hydrated && !buf.hydrating) {
    hydrate(userId).catch(() => {}); // flush is guarded until hydration completes
  }
  // Dedup the phase-1 "price in zone" spam — exactly the rule the frontend uses,
  // so the persisted history matches what a live viewer would have seen.
  if (event.phase === 'phase1' && event.price !== undefined) {
    const key = `${event.pair}:${event.timeframe || '?'}:${Math.floor(Number(event.price))}`;
    if (buf.seenPhase1.has(key)) return;
    buf.seenPhase1.add(key);
    if (buf.seenPhase1.size > PHASE1_SEEN_CAP) buf.seenPhase1.clear();
  }
  buf.engine.unshift(event);
  if (buf.engine.length > ENGINE_CAP) buf.engine.length = ENGINE_CAP;
  buf.dirty = true;
}

/** Record a `price-engine:ai-reasoning` event for a user. */
export function recordReasoning(userId: number, event: any): void {
  if (!Number.isFinite(userId) || userId <= 0 || !event) return;
  const buf = getBuffer(userId);
  if (!buf.hydrated && !buf.hydrating) {
    hydrate(userId).catch(() => {});
  }
  buf.reasoning.unshift(event);
  if (buf.reasoning.length > REASONING_CAP) buf.reasoning.length = REASONING_CAP;
  buf.dirty = true;
}

/** Persist one user's buffer when dirty. Never throws. */
async function flushUser(userId: number): Promise<void> {
  const buf = buffers.get(userId);
  if (!buf || !buf.dirty || !buf.hydrated || !strapiRef) return;
  buf.dirty = false;
  try {
    await strapiRef.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { engine_logs: { engine: buf.engine, reasoning: buf.reasoning, updatedAt: Date.now() } },
    });
  } catch (err: any) {
    buf.dirty = true; // retry on the next tick
    strapiRef.log?.warn?.(`[EngineLogStore] Flush failed for user ${userId}: ${err.message}`);
  }
}

/** Start the periodic flusher. Idempotent. */
export function startEngineLogFlusher(strapi: any): void {
  strapiRef = strapi;
  if (flushTimer) return;
  flushTimer = setInterval(() => {
    for (const userId of Array.from(buffers.keys())) {
      flushUser(userId).catch(() => {});
    }
  }, FLUSH_INTERVAL_MS);
  if (flushTimer.unref) flushTimer.unref();
}

/** Force a flush for one user (used on demand). */
export async function flushEngineLogs(userId: number): Promise<void> {
  await flushUser(userId);
}

/**
 * Read a user's logs. Prefers the live in-memory buffer; falls back to the stored
 * history when the buffer is cold (freshly started process / inactive user).
 */
export async function getEngineLogs(strapi: any, userId: number): Promise<StoredEngineLogs> {
  strapiRef = strapiRef || strapi;
  const buf = buffers.get(userId);
  if (buf && (buf.engine.length > 0 || buf.reasoning.length > 0)) {
    return { engine: buf.engine, reasoning: buf.reasoning };
  }
  try {
    const user = await strapi.db.query('plugin::users-permissions.user').findOne({ where: { id: userId } });
    const stored = user?.engine_logs as StoredEngineLogs | undefined;
    if (stored && typeof stored === 'object') {
      return {
        engine: Array.isArray(stored.engine) ? stored.engine : [],
        reasoning: Array.isArray(stored.reasoning) ? stored.reasoning : [],
      };
    }
  } catch (err: any) {
    strapi.log?.warn?.(`[EngineLogStore] Load failed for user ${userId}: ${err.message}`);
  }
  return { engine: [], reasoning: [] };
}

/** Clear a user's stored logs (memory + DB). */
export async function clearEngineLogs(strapi: any, userId: number): Promise<void> {
  strapiRef = strapiRef || strapi;
  buffers.set(userId, { engine: [], reasoning: [], dirty: false, hydrated: true, hydrating: false, seenPhase1: new Set() });
  try {
    await strapi.db.query('plugin::users-permissions.user').update({
      where: { id: userId },
      data: { engine_logs: { engine: [], reasoning: [], updatedAt: Date.now() } },
    });
  } catch (err: any) {
    strapi.log?.warn?.(`[EngineLogStore] Clear failed for user ${userId}: ${err.message}`);
  }
}
