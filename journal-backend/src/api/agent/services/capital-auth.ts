/**
 * Shared Capital.com Authentication Module
 *
 * Both market-data.ts (agent service) and ai-trader.ts use this module
 * to authenticate with Capital.com. This ensures:
 * - A single auth cache is shared across all services
 * - A single concurrency lock prevents hitting the 1 req/sec rate limit
 * - Credential decryption logic is centralized
 *
 * ⚠️ GLOBAL RATE LIMITER
 * Capital.com's API tokens are shared across REST and WebSocket sessions.
 * When too many concurrent REST API calls are made (even for different users),
 * Capital.com can invalidate the session tokens, which kills the WebSocket
 * stream with "error.invalid.session.token".
 *
 * This module enforces a GLOBAL rate limit of ~3 requests/second across
 * ALL Capital.com REST API calls, regardless of which user or service.
 * This protects the WebSocket connection stability.
 */

import axios from 'axios';
import 'dotenv/config';

const CAPITAL_API_BASE_URL = process.env.CAPITAL_API_BASE_URL + 'api/v1';
const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';

export interface CapitalAuth {
  securityToken: string;
  cstToken: string;
}

interface CachedAuth {
  auth: CapitalAuth;
  expiresAt: number;
}

// ================================================
// GLOBAL RATE LIMITER (token bucket)
// ================================================
// Capital.com allows ~3 requests/second. Bursting more than that causes
// token invalidation, which kills the WebSocket stream.
// This is a PROCESS-LEVEL singleton — all modules share the same bucket.

interface PendingRequest {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

class GlobalRateLimiter {
  private maxTokens: number;
  private tokens: number;
  private refillIntervalMs: number = 1000;
  private refillTimer: NodeJS.Timeout | null = null;
  private queue: PendingRequest[] = [];
  private totalRequests: number = 0;

  constructor(maxPerSecond: number = 3) {
    this.maxTokens = maxPerSecond;
    this.tokens = maxPerSecond;
  }

  /**
   * Acquire a rate-limit token. Waits if all tokens are used.
   * Rejects after timeoutMs if still waiting.
   */
  async acquire(timeoutMs: number = 30000): Promise<void> {
    if (this.tokens > 0) {
      this.tokens--;
      this.totalRequests++;
      this.ensureRefillTimer();
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex(p => p.timer === timer);
        if (idx !== -1) this.queue.splice(idx, 1);
        reject(new Error(`[CapitalRateLimit] Timeout after ${timeoutMs}ms — queue depth: ${this.queue.length}`));
      }, timeoutMs);
      this.queue.push({ resolve, reject, timer });
      this.ensureRefillTimer();
    });
  }

  /** Return a token early (e.g. if request failed before hitting API) */
  release(): void {
    this.tokens = Math.min(this.tokens + 1, this.maxTokens);
  }

  getQueueDepth(): number {
    return this.queue.length;
  }

  private ensureRefillTimer(): void {
    if (this.refillTimer) return;
    this.refillTimer = setInterval(() => {
      this.tokens = this.maxTokens;
      while (this.queue.length > 0 && this.tokens > 0) {
        const next = this.queue.shift()!;
        clearTimeout(next.timer);
        this.tokens--;
        this.totalRequests++;
        next.resolve();
      }
      if (this.queue.length === 0 && this.tokens === this.maxTokens) {
        clearInterval(this.refillTimer!);
        this.refillTimer = null;
      }
    }, this.refillIntervalMs);
    if (this.refillTimer) this.refillTimer.unref();
  }
}

/** GLOBAL instance — shared across all services */
export const capitalRateLimiter = new GlobalRateLimiter(3);

// ================================================
// AUTH CACHE
// ================================================

// Auth cache — shared across all services importing this module
const AUTH_CACHE_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours
const authCache: Map<string, CachedAuth> = new Map();

// Lock to prevent multiple simultaneous auth calls (Capital.com has 1 req/sec limit)
const authLocks: Map<string, Promise<CapitalAuth>> = new Map();

// ---------------------------------------------------------------
// REFRESH DE-DUPLICATION
// ---------------------------------------------------------------
// Without this, a stale token makes EVERY in-flight request get a 401 at the
// same instant, and each one calls refreshAuth() → POST /session. Capital.com
// allows only ~1 session/second per API key and answers the extras with
// `error.too-many.requests`, so the refresh throws and the caller (account-info,
// positions, engines…) reports the account as empty/unavailable even though the
// funds are there. We therefore:
//   • coalesce concurrent refreshes into ONE in-flight promise per key, and
//   • reuse a token refreshed very recently instead of minting another session.
const refreshLocks: Map<string, Promise<CapitalAuth>> = new Map();
const lastRefreshAt: Map<string, number> = new Map();
/** A token refreshed within this window is handed back instead of re-minting a session. */
const REFRESH_REUSE_WINDOW_MS = 10_000;
/** Capital.com rejects a second /session within the same second with too-many.requests. */
const SESSION_MIN_INTERVAL_MS = 1100;

/**
 * Get SHARED session tokens for the given user + environment, for use by the
 * WebSocket stream.
 *
 * ⚠️ WHY THIS EXISTS (critical):
 * Capital.com allows only ONE active session per API key. The websocket stream used
 * to mint its OWN `POST /session`, while every REST call (account-info, positions,
 * market data…) went through THIS module's separate session. The two sessions share
 * the same key, so each new one INVALIDATES the other. Result: after any REST auth
 * refresh, the WS session died — the socket stayed "open" and subscriptions kept
 * answering "PROCESSED", but NO `quote` frames arrived, so the engines went silent.
 *
 * By handing the stream the SAME cached tokens every REST call uses, there is exactly
 * one session for the whole process, and neither side can kill the other.
 */
export async function getSessionTokensForStream(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<CapitalAuth> {
  const cacheKey = `${userId}:${environment}`;
  const cached = authCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.auth;
  }

  // No fresh token — mint exactly one (coalesced) and cache it so REST reuses it too.
  return getAuthenticatedClient(strapi, userId, environment).then(() => {
    const fresh = authCache.get(cacheKey);
    if (fresh && fresh.expiresAt > Date.now()) return fresh.auth;
    throw new Error('Capital.com session unavailable for stream');
  });
}

/**
 * Invalidate the cached session for a user+env and mint a fresh one. Used by the
 * websocket when Capital.com reports the shared session token as invalid, so the
 * stream and REST both move to the new session together (instead of fighting).
 */
export async function refreshSessionForStream(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<CapitalAuth> {
  return refreshAuth(strapi, userId, environment);
}

/**
 * Get the base URL for a given environment
 */
export function getBaseUrl(environment: 'demo' | 'real'): string {
  return environment === 'demo' ? CAPITAL_API_DEMO_URL : CAPITAL_API_BASE_URL;
}

/**
 * Decrypt credentials helper that handles both encrypted and plain text
 */
function safeDecrypt(decryptFn: (text: string) => string, value: string): string {
  try {
    const decrypted = decryptFn(value);
    return decrypted || value;
  } catch {
    return value;
  }
}

/**
 * Internal: perform the actual authentication with Capital.com (no caching, no locking)
 */
async function authenticateWithCapital(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<{ auth: CapitalAuth; baseUrl: string }> {
  const { decrypt } = await import('../../../utils/encryption.js');

  const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
    where: { id: userId },
  });

  if (!dbUser || !dbUser.api_key || !dbUser.api_identifier || !dbUser.api_password) {
    throw new Error('No Capital.com API credentials configured. Please set them in Settings.');
  }

  const credentials = {
    apiKey: safeDecrypt(decrypt, dbUser.api_key),
    identifier: safeDecrypt(decrypt, dbUser.api_identifier),
    password: safeDecrypt(decrypt, dbUser.api_password),
  };

  const baseUrl = getBaseUrl(environment);

  const response = await axios.post(`${baseUrl}/session`, {
    identifier: credentials.identifier,
    password: credentials.password,
  }, {
    headers: {
      'X-CAP-API-KEY': credentials.apiKey,
      'Content-Type': 'application/json',
    },
  });

  return {
    auth: {
      securityToken: response.headers['x-security-token'],
      cstToken: response.headers['cst'],
    },
    baseUrl,
  };
}

/**
 * Get authenticated Capital.com API client for a user.
 *
 * - Uses a concurrency lock to prevent hitting Capital's 1 req/sec limit on /session
 * - Caches auth tokens for 8 hours
 * - When multiple requests arrive simultaneously for the same user+env, only one
 *   authenticates and the others wait for the cached result
 */
export async function getAuthenticatedClient(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real' = 'demo'
) {
  const cacheKey = `${userId}:${environment}`;
  const cached = authCache.get(cacheKey);

  if (cached && cached.expiresAt > Date.now()) {
    return createClient(cached.auth, environment);
  }

  // Use a lock to prevent simultaneous auth calls
  let pendingAuth = authLocks.get(cacheKey);

  if (!pendingAuth) {
    pendingAuth = (async () => {
      try {
        const result = await authenticateWithCapital(strapi, userId, environment);

        authCache.set(cacheKey, {
          auth: result.auth,
          expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
        });

        return result.auth;
      } catch (error: any) {
        const logMsg = `[Capital] Auth failed for user ${userId} (${environment}): ${error.response?.data?.errorCode || error.message}`;
        if (strapi && typeof strapi.log?.error === 'function') {
          strapi.log.error(logMsg);
        } else {
          console.error(logMsg);
        }
        throw new Error(error.response?.data?.errorCode || 'Failed to authenticate with Capital.com');
      } finally {
        authLocks.delete(cacheKey);
      }
    })();

    authLocks.set(cacheKey, pendingAuth);
  } else {
    if (strapi && typeof strapi.log?.debug === 'function') {
      strapi.log.debug(`[Capital] Waiting for ongoing auth to ${environment}...`);
    }
  }

  const auth = await pendingAuth;
  return createClient(auth, environment);
}

/**
 * Re-authenticate and update the cache (used when a 401 is detected).
 *
 * ⚠️ CONCURRENCY-SAFE:
 *   • Coalesces simultaneous refreshes for the same user+environment into a
 *     single in-flight promise — N callers that all saw a 401 share ONE /session.
 *   • Reuses a token minted within REFRESH_REUSE_WINDOW_MS instead of creating a
 *     new session (creating a session invalidates the previous one, so minting
 *     extras is both wasteful and actively harmful).
 *   • Enforces SESSION_MIN_INTERVAL_MS between session creations so Capital.com
 *     never answers `error.too-many.requests` — the error that used to bubble up
 *     to the UI as an "account is empty" state.
 */
export async function refreshAuth(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real'
): Promise<CapitalAuth> {
  const cacheKey = `${userId}:${environment}`;
  const now = Date.now();

  // Someone just refreshed this key — hand that token back instead of minting another.
  const cached = authCache.get(cacheKey);
  const refreshedAt = lastRefreshAt.get(cacheKey) ?? 0;
  if (cached && cached.expiresAt > now && now - refreshedAt < REFRESH_REUSE_WINDOW_MS) {
    return cached.auth;
  }

  // Coalesce concurrent refreshes for the same key onto a single /session call.
  const inFlight = refreshLocks.get(cacheKey);
  if (inFlight) {
    return inFlight;
  }

  const attempt = (async () => {
    authCache.delete(cacheKey); // drop the stale entry

    // Space session creations out so Capital.com accepts them (1 req/sec limit).
    const since = Date.now() - (lastRefreshAt.get(cacheKey) ?? 0);
    if (since < SESSION_MIN_INTERVAL_MS) {
      await new Promise((resolve) => setTimeout(resolve, SESSION_MIN_INTERVAL_MS - since));
    }

    let lastError: any;
    for (let attemptNo = 0; attemptNo < 3; attemptNo++) {
      try {
        // Honour the global bucket too — /session competes with every other call.
        await capitalRateLimiter.acquire();
        const result = await authenticateWithCapital(strapi, userId, environment);
        lastRefreshAt.set(cacheKey, Date.now());
        authCache.set(cacheKey, {
          auth: result.auth,
          expiresAt: Date.now() + AUTH_CACHE_TTL_MS,
        });
        return result.auth;
      } catch (error: any) {
        lastError = error;
        const status = error?.response?.status;
        const code = error?.response?.data?.errorCode;
        // too-many.requests / 429 and 5xx are transient — back off and retry.
        const transient = status === 429 || (status >= 500 && status < 600) ||
          code === 'error.too-many.requests';
        if (!transient || attemptNo === 2) break;
        await new Promise((resolve) => setTimeout(resolve, 1200 * (attemptNo + 1)));
      }
    }

    const msg = lastError?.response?.data?.errorCode || lastError?.message;
    if (strapi && typeof strapi.log?.warn === 'function') {
      strapi.log.warn(`[Capital] refreshAuth failed for user ${userId} (${environment}): ${msg}`);
    }
    throw lastError;
  })();

  refreshLocks.set(cacheKey, attempt);
  try {
    return await attempt;
  } finally {
    refreshLocks.delete(cacheKey);
  }
}

/**
 * Clear auth cache for a user (useful when credentials are updated)
 */
export function clearAuthCache(userId: number) {
  for (const key of authCache.keys()) {
    if (key.startsWith(`${userId}:`)) {
      authCache.delete(key);
    }
  }
}

/**
 * Create an axios client with auth headers for subsequent API calls
 */
export function createClient(auth: CapitalAuth, environment: 'demo' | 'real') {
  return axios.create({
    baseURL: getBaseUrl(environment),
    headers: {
      'X-SECURITY-TOKEN': auth.securityToken,
      'CST': auth.cstToken,
      'Content-Type': 'application/json',
    },
  });
}

/**
 * Execute an API call with automatic retry on 401 (stale session).
 * On 401, it refreshes authentication and retries exactly once.
 * 
 * ⚠️ RATE LIMITED: acquires a global token before each API call.
 * This prevents flooding Capital.com with concurrent requests
 * which would invalidate the WebSocket session tokens.
 * 
 * NOTE: When Capital.com returns 401 due to rate limiting (too many concurrent
 * requests), refreshing auth doesn't help directly — the session is invalidated
 * server-side. The retry with fresh auth gives us a new session, but the root
 * cause (concurrent requests) must be addressed by callers (e.g., avoid Promise.all
 * with multiple executeWithRetry calls).
 */
export async function executeWithRetry<T>(
  strapi: any,
  userId: number,
  environment: 'demo' | 'real',
  label: string,
  fn: (client: any) => Promise<T>,
  retried: boolean = false
): Promise<T> {
  const client = await getAuthenticatedClient(strapi, userId, environment);

  // ⚠️ Acquire GLOBAL rate-limit token before hitting the API
  await capitalRateLimiter.acquire();

  try {
    return await fn(client);
  } catch (error: any) {
    // If it's a 401 and we haven't retried yet, refresh auth and try once more.
    // The extra delay lets any concurrent refresh settle so we reuse its token
    // instead of racing to mint another session (see refreshAuth de-duplication).
    if (error?.response?.status === 401 && !retried) {
      if (strapi && typeof strapi.log?.warn === 'function') {
        strapi.log.warn(`[Capital] 401 on ${label} — refreshing auth and retrying...`);
      }
      await new Promise(resolve => setTimeout(resolve, 500));
      let auth: CapitalAuth;
      try {
        auth = await refreshAuth(strapi, userId, environment);
      } catch (refreshError: any) {
        // The refresh itself failed (e.g. Capital rate-limited /session). Surface
        // the ORIGINAL 401 so callers can classify it as a transient auth problem
        // rather than mistaking it for a real "no funds" answer.
        if (strapi && typeof strapi.log?.error === 'function') {
          strapi.log.error(
            `[Capital] Auth refresh failed on ${label}: ` +
            `${refreshError?.response?.data?.errorCode || refreshError?.message}`
          );
        }
        throw error;
      }
      const freshClient = createClient(auth, environment);
      // Acquire another token for the retry
      await capitalRateLimiter.acquire();
      return await fn(freshClient);
    }
    throw error;
  }
}
