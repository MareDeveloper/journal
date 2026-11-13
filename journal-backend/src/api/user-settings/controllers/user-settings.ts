import { encrypt } from '../../../utils/encryption';
import { isNewsProviderConfigured } from '../../../services/news-filter';
import { isUserInAccessList, normalizeIdList } from '../../../services/access-list';
import { MAX_RISK_PERCENT, MIN_RISK_PERCENT } from '../../../services/risk-settings';
import { MAX_MIN_CONFIDENCE, MIN_MIN_CONFIDENCE } from '../../../services/confidence-gate';
import { TRADING_SESSIONS, sessionLocalWindow, isInAnyInactiveSession, getTradingSession, sessionsBlockedByStyle, sessionsActiveNow } from '../../../services/trading-sessions';
import { getStyleProfile, isWithinStyleSessions } from '../../../services/style-profile';

/**
 * Normalize an incoming `news_guard_events` value (array | JSON-encoded array |
 * comma-separated string) into an uppercase string array. Never throws.
 */
function normalizeEventList(raw: any): string[] {
  if (raw === null || raw === undefined) return [];
  let list: any[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      list = Array.isArray(parsed) ? parsed : String(parsed).split(',');
    } catch {
      // Not JSON → treat as a comma-separated list.
      list = trimmed.split(',');
    }
  }
  return list.map((e) => String(e).trim().toUpperCase()).filter(Boolean);
}

/**
 * Validate an incoming IANA timezone (e.g. "Europe/Zagreb"). Returns the trimmed
 * string only when `Intl` accepts it; otherwise `null` (so the field is cleared and
 * the session gate safely falls back to UTC). Never throws.
 */
function normalizeTimeZone(raw: any): string | null {
  if (typeof raw !== 'string') return null;
  const tz = raw.trim();
  if (!tz || tz.length > 64) return null;
  try {
    // Throws for an unknown IANA zone → we drop it.
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

/**
 * Which of the user's ACTIVE strategies are currently paused by a session window?
 * Pure over the stored plan + timezone; used to show the "paused" banner on load
 * (independent of any socket emit). Returns one entry per gated strategy.
 */
function resolveCurrentlyGatedStrategies(
  dbUser: any,
  timeZone: string | null
): Array<{
  strategyId: string;
  strategyName: string;
  sessionNames: string;
  resumeAt: string;
  resumeAtUtc: string;
  timeZone: string | null;
  /** 'inactive' = user unticked the session; 'style_window' = the STYLE trades only certain sessions. */
  cause: 'inactive' | 'style_window';
  /** Sessions this strategy trades (empty = no style window). */
  allowedSessions: string[];
}> {
  type Gate = ReturnType<typeof resolveCurrentlyGatedStrategies>[number];
  const out: Gate[] = [];
  try {
    const strategies = dbUser?.trading_plan?.strategies;
    if (!Array.isArray(strategies)) return out;
    const now = new Date();

    const push = (
      s: any,
      cause: 'inactive' | 'style_window',
      blockedIds: string[],
      allowedSessions: string[]
    ) => {
      // Name/list only the session actually running now (never one that ended).
      const activeNow = sessionsActiveNow(blockedIds, now);
      const shown = activeNow.length > 0 ? activeNow : blockedIds;
      if (shown.length === 0) return;
      const names = shown.map((id) => getTradingSession(id)?.label || id).join(', ');
      const w = sessionLocalWindow(shown[0], timeZone);
      const utcWin = getTradingSession(shown[0]);
      out.push({
        strategyId: typeof s.id === 'string' ? s.id : '',
        strategyName: s.title || 'Strategy',
        sessionNames: names,
        resumeAt: w?.toLabel || '',
        resumeAtUtc: utcWin?.toLabel || '',
        timeZone,
        cause,
        allowedSessions,
      });
    };

    for (const s of strategies) {
      if (!s || s.active === false) continue;

      // 1) Style window (scalping → London + NY only). The engine pauses these too, but
      //    the pause must be VISIBLE: it used to be a silent skip with no banner.
      //    Advisory styles yield to the user's own list, so the window applies only when
      //    the strategy has no session choice of its own — otherwise we would report a
      //    pause that the engine does not actually apply.
      const allowed = getStyleProfile(s.style).sessions;
      const userIds = Array.isArray(s.inactiveSessions)
        ? s.inactiveSessions.filter((x: any) => typeof x === 'string' && getTradingSession(x.trim().toLowerCase()))
        : [];
      if (allowed.length > 0 && !isWithinStyleSessions(s.style, userIds, now)) {
        const blocked = sessionsBlockedByStyle(allowed);
        if (!isInAnyInactiveSession(blocked, now, timeZone)) {
          // `blocked` is exactly what pauses it; isInAnyInactiveSession guards clock skew.
          push(s, 'style_window', blocked, allowed);
        }
        continue; // style already explains the pause — don't double-report
      }

      // 2) Sessions the user ticked OFF on this strategy.
      const ids = userIds;
      if (ids.length === 0) continue;
      if (!isInAnyInactiveSession(ids.map((x: string) => x.trim().toLowerCase()), now, timeZone)) continue;
      push(s, 'inactive', ids.map((x: string) => x.trim().toLowerCase()), allowed);
    }
  } catch {
    // best-effort
  }
  return out;
}

/**
 * Helper: fetch all users and return safe data
 */
async function fetchAndReturnAllUsers(ctx) {
  const allUsers = await strapi.db.query('plugin::users-permissions.user').findMany({
    orderBy: { createdAt: 'asc' },
  });

  const safeUsers = allUsers.map(u => ({
    id: u.id,
    documentId: u.documentId,
    username: u.username,
    email: u.email,
    confirmed: u.confirmed,
    blocked: u.blocked,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  }));

  return { data: safeUsers };
}

export default {
  async getMe(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number;

      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
        populate: ['role'],
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      // Remove sensitive fields before returning
      const { api_key, api_identifier, api_password, ai_api_key, password, resetPasswordToken, confirmationToken, ...safeUser } = dbUser;

      // Check if user is the app owner
      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      const isOwner = ownerEmail ? dbUser.email === ownerEmail : false;

      // Check if user has AI Trader access (i owner mora biti u listi)
      let hasAiTraderAccess = false;
      if (ownerEmail) {
        try {
          const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
            where: { email: ownerEmail },
          });
          if (ownerUser) {
            const rawAccess = ownerUser.ai_trader_access_users;
            // Type-safe: a JSON column can hold "7"/null and `includes()` would deny a
            // user the owner genuinely approved.
            hasAiTraderAccess = isUserInAccessList(rawAccess, numericId);
          }
        } catch (e) {
          // Default to false on error
        }
      }

      // Check if user has Auto-Trade access (i owner mora biti u listi)
      let hasAutoTradeAccess = false;
      if (ownerEmail) {
        try {
          const ownerUser = await strapi.db.query('plugin::users-permissions.user').findOne({
            where: { email: ownerEmail },
          });
          if (ownerUser) {
            const rawAccess = ownerUser.ai_auto_trade_users;
            hasAutoTradeAccess = isUserInAccessList(rawAccess, numericId);
          }
        } catch (e) {
          // Default to false on error
        }
      }

      return {
        ...safeUser,
        hasApiKey: !!dbUser.ai_api_key,
        hasAiApiKey: !!dbUser.ai_api_key,
        hasCapitalCredentials: dbUser.trading_provider === 'Capital' && !!dbUser.api_key && !!dbUser.api_identifier && !!dbUser.api_password,
        /** Whether the server has a news provider key configured (News Guard can only work if true). */
        newsGuardConfigured: isNewsProviderConfigured(),
        isOwner,
        hasAiTraderAccess,
        hasAutoTradeAccess,
        role: dbUser.role ? {
          id: dbUser.role.id,
          name: dbUser.role.name,
          type: dbUser.role.type,
        } : null,
      };
    } catch (error) {
      strapi.log.error('Failed to get user profile:', error);
      return ctx.badRequest(error.message);
    }
  },

  async updateMe(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { trading_provider, api_key, api_identifier, api_password, account_type, ai_provider, ai_api_key, ai_trader_risk_percent, ai_trader_small_account_sl, ai_trader_min_confidence, ai_trader_max_daily_trades, ai_trader_environment, ai_monitor_auto_execute, auto_trade_runs_logged_out, partial_tp_default, news_guard_enabled, news_guard_events, validated_entry_mode, timezone } = ctx.request.body;

    // Only allow updating specific fields
    const updateData: any = {};
    if (trading_provider !== undefined) updateData.trading_provider = trading_provider;
    if (api_key !== undefined) updateData.api_key = api_key;
    if (api_identifier !== undefined) updateData.api_identifier = api_identifier;
    if (api_password !== undefined) updateData.api_password = api_password;
    if (account_type !== undefined) updateData.account_type = account_type;
    if (ai_provider !== undefined) updateData.ai_provider = ai_provider;
    if (ai_api_key !== undefined) updateData.ai_api_key = ai_api_key;
    if (ai_trader_risk_percent !== undefined) {
      // ⚠️ Validate here: `strapi.db.query().update()` bypasses the schema min/max for
      // custom fields, so an out-of-range or non-numeric value used to be stored as-is.
      // The engines then sized positions from it (a stored 1.5% while the UI showed 1%).
      const risk = Number(ai_trader_risk_percent);
      if (!Number.isFinite(risk) || risk < MIN_RISK_PERCENT || risk > MAX_RISK_PERCENT) {
        return ctx.badRequest(
          `Risk per trade must be between ${MIN_RISK_PERCENT} and ${MAX_RISK_PERCENT} ` +
            `(received ${JSON.stringify(ai_trader_risk_percent)}).`,
        );
      }
      updateData.ai_trader_risk_percent = risk;
    }
    // Small-account SL widening (services/sl-width-policy.ts). When ON, accounts
    // below $1000 get a stop that scales with the balance so ordinary market noise
    // cannot stop them out. Only ever REDUCES position size — never increases risk.
    if (ai_trader_small_account_sl !== undefined) {
      updateData.ai_trader_small_account_sl = !!ai_trader_small_account_sl;
    }
    // Minimum confidence for ANY entry (services/confidence-gate.ts). Validated
    // here for the same reason as the risk %: `strapi.db.query().update()`
    // bypasses schema min/max, and a bogus value would either block every trade
    // (NaN) or silently disable the gate (negative).
    if (ai_trader_min_confidence !== undefined) {
      const minConf = Number(ai_trader_min_confidence);
      if (!Number.isFinite(minConf) || minConf < MIN_MIN_CONFIDENCE || minConf > MAX_MIN_CONFIDENCE) {
        return ctx.badRequest(
          `Minimum confidence must be between ${MIN_MIN_CONFIDENCE} and ${MAX_MIN_CONFIDENCE} ` +
            `(received ${JSON.stringify(ai_trader_min_confidence)}).`,
        );
      }
      updateData.ai_trader_min_confidence = Math.round(minConf);
    }
    if (ai_trader_max_daily_trades !== undefined) updateData.ai_trader_max_daily_trades = ai_trader_max_daily_trades;
    if (ai_trader_environment !== undefined) updateData.ai_trader_environment = ai_trader_environment;
    if (ai_monitor_auto_execute !== undefined) updateData.ai_monitor_auto_execute = ai_monitor_auto_execute;
    if (auto_trade_runs_logged_out !== undefined) updateData.auto_trade_runs_logged_out = auto_trade_runs_logged_out;
    if (partial_tp_default !== undefined) updateData.partial_tp_default = !!partial_tp_default;
    if (news_guard_enabled !== undefined) updateData.news_guard_enabled = !!news_guard_enabled;
    if (news_guard_events !== undefined) {
      // Accept an array, a JSON-encoded array, or a comma-separated string.
      updateData.news_guard_events = normalizeEventList(news_guard_events);
    }
    if (validated_entry_mode !== undefined) updateData.validated_entry_mode = !!validated_entry_mode;
    // Browser-reported IANA timezone (e.g. "Europe/Zagreb"). Validated so a bad
    // value can never reach Intl and break the session gate.
    if (timezone !== undefined) updateData.timezone = normalizeTimeZone(timezone);

    if (Object.keys(updateData).length === 0) {
      return ctx.badRequest('No valid fields to update');
    }

    // ======================================
    // PROTECT AI SETTINGS — only the app owner (email from .env) can update AI fields
    // ai_trader_risk_percent, ai_trader_max_daily_trades, ai_trader_environment, and
    // ai_monitor_auto_execute are Trading Settings (not AI Settings) — any user can update them.
    // Only ai_provider and ai_api_key require owner permission.
    // ======================================
    const hasOwnerOnlyUpdate = ai_provider !== undefined || ai_api_key !== undefined;
    if (hasOwnerOnlyUpdate) {
      // Resolve numeric ID to check the user's email
      let idForCheck: number;
      if (typeof user.id === 'number') {
        idForCheck = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        idForCheck = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        idForCheck = userByDocId.id;
      }

      const dbUserCheck = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: idForCheck }
      });

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      const isOwner = ownerEmail ? dbUserCheck?.email === ownerEmail : false;

      if (!isOwner) {
        return ctx.forbidden('Only the app owner can update AI settings');
      }
    }

    // Encrypt sensitive fields manually since strapi.db.query() bypasses lifecycle hooks
    const shouldEncrypt = (val: any) => val && typeof val === 'string' && !val.includes(':');
    if (shouldEncrypt(updateData.api_key)) updateData.api_key = encrypt(updateData.api_key);
    if (shouldEncrypt(updateData.api_identifier)) updateData.api_identifier = encrypt(updateData.api_identifier);
    if (shouldEncrypt(updateData.api_password)) updateData.api_password = encrypt(updateData.api_password);
    if (shouldEncrypt(updateData.ai_api_key)) updateData.ai_api_key = encrypt(updateData.ai_api_key);

    try {
      // Resolve numeric ID from user context
      // ctx.state.user.id may be numeric or documentId (UUID)
      let numericId: number;

      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        // It's a documentId (UUID) - resolve numeric ID
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) {
          return ctx.notFound('User not found');
        }
        numericId = userByDocId.id;
      }

      // Use db.query directly to avoid Strapi v5 draft/publish issues with entityService
      const updated = await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: updateData,
      });

      if (!updated) {
        return ctx.notFound('User not found');
      }

      // Ako je ai_monitor_auto_execute ili ai_trader_risk_percent promenjen, osveži zone
      // u Price Engine-u. Zone keširaju riskPercent u trenutku parsiranja (zone-parser),
      // pa bi bez ovoga novi risk % stupio na snagu tek posle restarta ili save-a plana.
      if (ai_monitor_auto_execute !== undefined || ai_trader_risk_percent !== undefined) {
        const priceEngine = (strapi as any).priceEngine;
        if (priceEngine && typeof priceEngine.refreshUserZones === 'function') {
          try {
            await priceEngine.refreshUserZones(strapi, numericId);
            strapi.log.info(
              `[UserSettings] Refreshed Price Engine zones for user ${numericId} after ` +
              `${ai_monitor_auto_execute !== undefined ? 'autoExecute toggle' : 'risk % change'}`
            );
          } catch (e: any) {
            strapi.log.warn(`[UserSettings] Could not refresh Price Engine zones: ${e.message}`);
          }
        }
      }

      // Switching the trading environment (demo ⇄ real) must move the realtime feed:
      // Capital.com only allows one session per API key, so we re-point the single
      // websocket at the account the user now trades on.
      //
      // INCIDENT: this used to re-point the feed and stop there. Two engines kept
      // stale state and went silent:
      //   • Auto-Trader cached `config.environment` in loadConfigs(), so it kept
      //     trading against the OLD account — and, because the rebuilt stream dropped
      //     its tick listeners, it received no ticks at all (no logs, no heartbeat).
      //   • Price Engine zones are built per environment, so the old account's zones
      //     kept being evaluated.
      // Both are refreshed below, and the stream now re-attaches its listeners.
      if (ai_trader_environment !== undefined) {
        try {
          const { reconfigureCapitalStream, getPersistentTickListenerCount } = require('../../../services/capital-stream');
          await reconfigureCapitalStream(strapi);
          strapi.log.info(
            `[UserSettings] Trading environment switched to ${ai_trader_environment} — ` +
            `realtime feed re-pointed (${getPersistentTickListenerCount()} persistent tick listener(s)).`
          );
        } catch (e: any) {
          strapi.log.warn(`[UserSettings] Could not re-point Capital stream: ${e.message}`);
        }

        // Auto-Trader: reload configs (environment + every other setting read in
        // loadConfigs) and re-subscribe EPICs on the NEW stream.
        try {
          const { getAutoTrader } = require('../../../services/auto-trader');
          const autoTrader = getAutoTrader();
          if (autoTrader && typeof autoTrader.refresh === 'function') {
            await autoTrader.refresh();
            strapi.log.info(
              `[UserSettings] Auto-Trader refreshed for user ${numericId} after environment switch ` +
              `to ${ai_trader_environment} — configs and EPIC subscriptions now follow the new account.`
            );
          }
        } catch (e: any) {
          strapi.log.warn(`[UserSettings] Could not refresh Auto-Trader after environment switch: ${e.message}`);
        }

        // Price Engine: zones carry the environment, so they must be rebuilt too.
        try {
          const priceEngine = (strapi as any).priceEngine;
          if (priceEngine && typeof priceEngine.refreshUserZones === 'function') {
            await priceEngine.refreshUserZones(strapi, numericId);
            strapi.log.info(
              `[UserSettings] Price Engine zones refreshed for user ${numericId} after environment switch ` +
              `to ${ai_trader_environment}.`
            );
          }
        } catch (e: any) {
          strapi.log.warn(`[UserSettings] Could not refresh Price Engine zones after environment switch: ${e.message}`);
        }
      }

      // Refresh the Auto-Trader configs when ANY setting that `loadConfigs()` reads
      // changes. Previously only `auto_trade_runs_logged_out` and
      // `ai_trader_risk_percent` were listed, so changing e.g. the daily trade limit
      // left `config.maxDailyTrades` stale until a restart — the engine kept using the
      // OLD limit (and, because nothing re-subscribed, could stay without ticks).
      //
      // `ai_trader_environment` is refreshed separately above (it also rebuilds the feed).
      const autoTraderRefreshFields: Array<[string, unknown]> = [
        ['auto_trade_runs_logged_out', auto_trade_runs_logged_out],
        ['ai_trader_risk_percent', ai_trader_risk_percent],
        ['ai_trader_max_daily_trades', ai_trader_max_daily_trades],
        ['ai_trader_small_account_sl', ai_trader_small_account_sl],
      ];
      const changedAutoTraderFields = autoTraderRefreshFields
        .filter(([, value]) => value !== undefined)
        .map(([name]) => name);

      if (changedAutoTraderFields.length > 0) {
        try {
          const { getAutoTrader } = require('../../../services/auto-trader');
          const autoTrader = getAutoTrader();
          if (autoTrader && typeof autoTrader.refresh === 'function') {
            await autoTrader.refresh();
            strapi.log.info(
              `[UserSettings] Refreshed Auto-Trader configs for user ${numericId} after ` +
              `${changedAutoTraderFields.join(', ')} change`
            );
          }
        } catch (e: any) {
          strapi.log.warn(`[UserSettings] Could not refresh Auto-Trader configs: ${e.message}`);
        }
      }

      return {
        ok: true,
        message: 'Profile updated successfully',
      };
    } catch (error) {
      strapi.log.error('Failed to update user profile:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/timezone
   * Lightweight endpoint the frontend calls on app load / login with the browser's
   * IANA timezone (Intl...timeZone). Kept separate from updateMe so a page visit
   * does not require sending the whole settings payload. No-op when unchanged.
   */
  async setTimezone(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const tz = normalizeTimeZone(ctx.request.body?.timezone);

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id },
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });
      if (!dbUser) return ctx.notFound('User not found');

      // Only write when it actually changed — avoids needless DB writes on load.
      if ((dbUser.timezone || null) !== (tz || null)) {
        await strapi.db.query('plugin::users-permissions.user').update({
          where: { id: numericId },
          data: { timezone: tz },
        });
        strapi.log.info(`[UserSettings] Timezone for user ${numericId} set to ${tz || '(none)'}`);
      }

      return { ok: true, timezone: tz };
    } catch (error) {
      strapi.log.error('Failed to set user timezone:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * GET /user-settings/sessions
   * Returns every trading-session window in BOTH UTC (canonical) and the caller's
   * local timezone, so the UI can display "Asia (02:00–11:00 local)" next to the
   * UTC label. `timeZone` is echoed so the client knows which zone was used.
   */
  async getSessions(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    try {
      let numericId: number | null = null;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id },
        });
        numericId = userByDocId?.id ?? null;
      }

      let timeZone: string | null = null;
      let dbUser: any = null;
      if (numericId != null) {
        dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { id: numericId },
        });
        timeZone = typeof dbUser?.timezone === 'string' && dbUser.timezone.trim()
          ? dbUser.timezone.trim()
          : null;
      }

      const sessions = TRADING_SESSIONS.map((s) => {
        const local = sessionLocalWindow(s.id, timeZone);
        return {
          id: s.id,
          label: s.label,
          utc: { from: s.fromLabel, to: s.toLabel },
          // null when no timezone is known → the UI shows UTC only.
          local: local
            ? { from: local.fromLabel, to: local.toLabel, crossesMidnight: local.crossesMidnight }
            : null,
        };
      });

      // Which ACTIVE strategies are currently paused by a session window? Lets the UI
      // show the "paused" banner deterministically on load, without waiting for a
      // socket emit (which only fires while an engine tick is processing).
      const activeGate = resolveCurrentlyGatedStrategies(dbUser, timeZone);

      return { ok: true, timeZone, sessions, activeGate };
    } catch (error) {
      strapi.log.error('Failed to read sessions:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * GET /user-settings/users
   * Returns all registered users (only for the app owner).
   */
  async getAllUsers(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const ownerEmail = process.env.JOURNAL_USER_EMAIL;
    if (!ownerEmail) {
      return ctx.internalServerError('Owner email not configured');
    }

    // Use ctx.state.user.email directly if available (Strapi v5 includes it)
    if (user.email && user.email === ownerEmail) {
      return await fetchAndReturnAllUsers(ctx);
    }

    try {
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        if (userByDocId.email === ownerEmail) {
          return await fetchAndReturnAllUsers(ctx);
        }
        return ctx.forbidden('Only the app owner can access this resource');
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('User not found');
      }

      if (dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can access this resource');
      }

      return await fetchAndReturnAllUsers(ctx);
    } catch (error) {
      strapi.log.error('Failed to get all users:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/toggle-auto-execute
   * Toggle a user's auto-execute permission.
   * Body: { userId: number, allow: boolean }
   * The owner's user record stores an array of user IDs that are allowed
   * to have their AI Monitor alerts auto-executed.
   */
  async toggleAutoExecute(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { userId: targetUserId, allow } = ctx.request.body;

    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      // Resolve requester's numeric ID
      let numericId: number;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^\d+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      // Only the app owner can toggle auto-execute
      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('Authenticated user not found');
      }

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage auto-execute permissions');
      }

      // Read current auto-execute users list (stored on the owner's record)
      // JSON polja mogu doci kao string (neparsirani JSON) iz baze
      const rawAllowed = dbUser.ai_monitor_auto_execute_users;
      const allowedUsers: number[] = Array.isArray(rawAllowed) ? rawAllowed : [];

      const targetId = Number(targetUserId);

      let updatedList: number[];
      if (allow) {
        // Add user ID to the list
        if (!allowedUsers.includes(targetId)) {
          updatedList = [...allowedUsers, targetId];
        } else {
          updatedList = allowedUsers;
        }
      } else {
        // Remove user ID from the list
        updatedList = allowedUsers.filter(id => id !== targetId);
      }

      // Update the owner's record
      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_monitor_auto_execute_users: updatedList },
      });

      strapi.log.info(`[UserSettings] Auto-execute ${allow ? 'enabled' : 'disabled'} for user ${targetUserId} by owner (${ownerEmail})`);

      return {
        ok: true,
        allowedUsers: updatedList,
      };
    } catch (error) {
      strapi.log.error('Failed to toggle auto-execute:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/toggle-ai-trader-access
   * Toggle AI Trader page access for a user.
   * Body: { userId: number, allow: boolean }
   * The owner's user record stores an array of user IDs that are allowed
   * to access the AI Trader page.
   */
  async toggleAiTraderAccess(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { userId: targetUserId, allow } = ctx.request.body;

    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      let numericId;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^[0-9]+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('Authenticated user not found');
      }

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage AI Trader access');
      }

      // JSON polja mogu doci kao string (neparsirani JSON) iz baze
      const rawAccess = dbUser.ai_trader_access_users;
      const accessUsers: number[] = Array.isArray(rawAccess) ? rawAccess : [];

      const targetId = Number(targetUserId);

      let updatedList;
      if (allow) {
        if (!accessUsers.includes(targetId)) {
          updatedList = [...accessUsers, targetId];
        } else {
          updatedList = accessUsers;
        }
      } else {
        updatedList = accessUsers.filter(id => id !== targetId);
      }

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_trader_access_users: updatedList },
      });

      strapi.log.info('[UserSettings] AI Trader access ' + (allow ? 'granted' : 'revoked') + ' for user ' + targetUserId + ' by owner (' + ownerEmail + ')');

      return {
        ok: true,
        accessUsers: updatedList,
      };
    } catch (error) {
      strapi.log.error('Failed to toggle AI Trader access:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * GET /user-settings/auto-trade-diagnose
   *
   * "Why is auto-trade not trading for user X?" — answered from the data the engines
   * actually read, instead of guessing from the UI flag.
   *
   * IMPORTANT: `hasAutoTradeAccess` is only a UI permission (whether the toggle can be
   * switched on). The engine's own gate is `ai_monitor_enabled` + a strategy with
   * `autoTradeEnabled: true` + resolvable pairs. A user can therefore have access and
   * still not trade — this endpoint reports every condition.
   *
   * Owner may inspect any user: ?userId=<id>. A regular user may only inspect themselves.
   */
  async diagnoseAutoTrade(ctx) {
    const caller = ctx.state.user;
    if (!caller) return ctx.unauthorized('You must be logged in');

    try {
      const callerId =
        typeof caller.id === 'number'
          ? caller.id
          : /^\d+$/.test(String(caller.id))
            ? parseInt(String(caller.id), 10)
            : (await strapi.db.query('plugin::users-permissions.user').findOne({
                where: { documentId: String(caller.id) },
              }))?.id;
      if (!callerId) return ctx.unauthorized('You must be logged in');

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail) {
        return ctx.badRequest('JOURNAL_USER_EMAIL is not configured on this server');
      }

      const callerRow = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: callerId },
      });
      const isOwner = callerRow?.email === ownerEmail;

      const requested = ctx.query?.userId;
      const targetId = requested !== undefined ? Number(requested) : callerId;
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return ctx.badRequest(`Invalid userId: ${JSON.stringify(requested)}`);
      }
      if (!isOwner && targetId !== callerId) {
        return ctx.forbidden('Only the owner can inspect another user');
      }

      const user = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: targetId },
      });
      if (!user) return ctx.notFound(`User ${targetId} does not exist`);

      const owner = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { email: ownerEmail },
      });

      const hasAccess = isUserInAccessList(owner?.ai_auto_trade_users, targetId);
      const hasAiTrader = isUserInAccessList(owner?.ai_trader_access_users, targetId);

      const strategies: any[] = Array.isArray(user.trading_plan?.strategies)
        ? user.trading_plan.strategies
        : [];
      const autoStrategy = strategies.find(
        (s: any) => s && s.autoTradeEnabled === true && s.active !== false && s.title,
      );

      // The engine's own gate, in the same order auto-trader.ts applies it.
      const blocking: string[] = [];
      if (!user.ai_monitor_enabled) blocking.push('ai_monitor_enabled is false — engine skips this user');
      if (!autoStrategy) {
        blocking.push(
          'no strategy with autoTradeEnabled: true AND active !== false — nothing to auto-trade',
        );
      } else if (!Array.isArray(autoStrategy.pairs) || autoStrategy.pairs.length === 0) {
        blocking.push(`strategy "${autoStrategy.title}" has no pairs — engine skips it`);
      }
      if (!hasAccess) {
        blocking.push("user is NOT in the owner's ai_auto_trade_users list (UI toggle stays disabled)");
      }

      return {
        data: {
          userId: targetId,
          email: user.email,
          /** UI permission only — not the engine gate. */
          hasAutoTradeAccess: hasAccess,
          hasAiTraderAccess: hasAiTrader,
          /** The engine's actual gates. */
          aiMonitorEnabled: !!user.ai_monitor_enabled,
          runsWhenLoggedOut: user.auto_trade_runs_logged_out !== false,
          riskPercent: typeof user.ai_trader_risk_percent === 'number' ? user.ai_trader_risk_percent : 1.0,
          environment: user.ai_trader_environment || null,
          hasCapitalCredentials:
            user.trading_provider === 'Capital' && !!user.api_key && !!user.api_identifier && !!user.api_password,
          strategy: autoStrategy
            ? {
                id: autoStrategy.id,
                title: autoStrategy.title,
                style: autoStrategy.style || null,
                timeframe: autoStrategy.timeframe || null,
                pairs: Array.isArray(autoStrategy.pairs) ? autoStrategy.pairs : [],
                inactiveSessions: Array.isArray(autoStrategy.inactiveSessions)
                  ? autoStrategy.inactiveSessions
                  : [],
              }
            : null,
          /** Raw stored list, so a type mismatch ("7" vs 7) is visible, not inferred. */
          rawAccessList: owner?.ai_auto_trade_users ?? null,
          blocking,
        },
      };
    } catch (error: any) {
      strapi.log.error('Auto-trade diagnose failed:', error);
      return ctx.badRequest(error.message);
    }
  },

  /**
   * POST /user-settings/toggle-auto-trade-access
   * Toggle Auto-Trade approved permission for a user.
   * Body: { userId: number, allow: boolean }
   * The owner's user record stores an array of user IDs that are allowed
   * to enable auto-trade on their strategies.
   */
  async toggleAutoTradeAccess(ctx) {
    const user = ctx.state.user;
    if (!user) {
      return ctx.unauthorized('You must be logged in');
    }

    const { userId: targetUserId, allow } = ctx.request.body;

    if (!targetUserId || allow === undefined) {
      return ctx.badRequest('Missing required fields: userId, allow');
    }

    try {
      let numericId;
      if (typeof user.id === 'number') {
        numericId = user.id;
      } else if (typeof user.id === 'string' && /^[0-9]+$/.test(user.id)) {
        numericId = parseInt(user.id, 10);
      } else {
        const userByDocId = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { documentId: user.id }
        });
        if (!userByDocId) return ctx.notFound('User not found');
        numericId = userByDocId.id;
      }

      const dbUser = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: numericId },
      });

      if (!dbUser) {
        return ctx.notFound('Authenticated user not found');
      }

      const ownerEmail = process.env.JOURNAL_USER_EMAIL;
      if (!ownerEmail || dbUser.email !== ownerEmail) {
        return ctx.forbidden('Only the app owner can manage Auto-Trade access');
      }

      // Normalizuj postojeću listu PRE upisa: JSON kolona može da sadrži "7", null ili
      // mixed zapise — bez ovoga `includes()` u getMe() bi i dalje odbijao validne naloge.
      const accessUsers = normalizeIdList(dbUser.ai_auto_trade_users);

      // Target id MORA biti numerički. Ranije je `Number(garbage)` dao NaN i u listu bi
      // otišao `null` — pristup je bio „odobren" a korisnik nikad nije dobio pristup.
      const targetId = Number(targetUserId);
      if (!Number.isInteger(targetId) || targetId <= 0) {
        return ctx.badRequest(
          `Invalid userId: ${JSON.stringify(targetUserId)}. Expected the user's numeric id.`,
        );
      }

      const target = await strapi.db
        .query('plugin::users-permissions.user')
        .findOne({ where: { id: targetId } });
      if (!target) {
        return ctx.notFound(`User ${targetId} does not exist`);
      }

      let updatedList;
      if (allow) {
        updatedList = accessUsers.includes(targetId) ? accessUsers : [...accessUsers, targetId];
      } else {
        updatedList = accessUsers.filter(id => id !== targetId);
      }

      await strapi.db.query('plugin::users-permissions.user').update({
        where: { id: numericId },
        data: { ai_auto_trade_users: updatedList },
      });

      strapi.log.info(
        `[UserSettings] Auto-Trade access ${allow ? 'granted' : 'revoked'} for user ${targetId} ` +
          `(${target.email}) by owner (${ownerEmail}). List is now: ${JSON.stringify(updatedList)}`,
      );

      return {
        ok: true,
        autoTradeUsers: updatedList,
        /** Šta korisnik treba da vidi posle reload-a (da se ne oslanja na keš). */
        target: { id: targetId, email: target.email, hasAutoTradeAccess: allow },
      };
    } catch (error) {
      strapi.log.error('Failed to toggle Auto-Trade access:', error);
      return ctx.badRequest(error.message);
    }
  },


};

