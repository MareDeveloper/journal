/**
 * trade service
 */

import { factories } from '@strapi/strapi';
import axios from 'axios';
import 'dotenv/config';
import { decrypt } from '../../../utils/encryption';
import { capitalRateLimiter } from '../../agent/services/capital-auth';
import { reviewClosedTrade } from '../../../services/ai-review';
import { parsePriceRange } from '../../../services/level-parsing';

const CAPITAL_API_BASE_URL = process.env.CAPITAL_API_BASE_URL + 'api/v1';
const CAPITAL_API_DEMO_URL = process.env.CAPITAL_DEMO_URL + 'api/v1';

/**
 * Map Capital API "source" field to human-readable close reason.
 */
function mapCloseSource(source: string): string {
    const sourceMap: Record<string, string> = {
        'USER': 'Manual close',
        'SL': 'Stop Loss',
        'TP': 'Take Profit',
    };
    
    return sourceMap[source] || source;
}

// ================================================
// ALERT → TRADE METADATA ENRICHMENT
// ================================================
// Capital.com does not expose SL/TP once a position is closed, and the journal
// trade does not record the strategy or the planned R:R. The AI Monitor alert
// that generated the trade DOES carry all of it (SL/TP columns, and `reasoning`
// containing "Strategy: X" and "RR 1:2.00"). We best-effort copy those onto the
// journal trade so the AI review can reason about them.

/**
 * How far BEFORE the trade's entry an alert may have been created.
 *
 * NOTE: this is a BACKSTOP only. The timestamp is not a reliable key: alert
 * `createdAt` (local wall-clock stored as timestamp-without-timezone) and the
 * trade's `entry_time` (a real UTC instant) are read on different clocks, so a
 * perfect match can appear ~2h apart. The authoritative check is the alert's
 * ENTRY ZONE vs the trade's entry PRICE (see `enrichTradeFromAlert`).
 */
const ALERT_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000; // 6h
/** Clock/timezone skew allowance for "the alert must precede the entry" rule. */
const ALERT_TIME_SKEW_MS = 15 * 60 * 1000; // 15 min
/** Price tolerance (fraction of price) when an alert has no parseable entry zone. */
const ALERT_PRICE_TOLERANCE = 0.003; // 0.3%

/** Normalise an instrument name/epic so alert.pair and trade.instrument_name compare equal. */
function canonicalInstrument(name: string): string {
    const n = String(name || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (/OILCRUDE|CRUDEOIL|USOIL|WTI/.test(n)) return 'CRUDEOIL';
    if (/XAUUSD|GOLD/.test(n)) return 'GOLD';
    if (/XAGUSD|SILVER/.test(n)) return 'SILVER';
    if (/NATURALGAS|NATGAS/.test(n)) return 'NATURALGAS';
    return n;
}

/** Extract "Strategy: X" from an alert reasoning string. */
function parseStrategyFromReasoning(reasoning: string): string | null {
    const m = /strategy\s*:\s*(.+)/i.exec(reasoning || '');
    if (!m) return null;
    const name = m[1].split('\n')[0].trim();
    return name ? name.slice(0, 200) : null;
}

/** Extract a planned R:R like "RR 1:2.00" from an alert reasoning string. */
function parseRRFromReasoning(reasoning: string): number | null {
    const m = /\bRR\s*1\s*:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(reasoning || '');
    if (!m) return null;
    const v = parseFloat(m[1]);
    return Number.isFinite(v) && v > 0 ? v : null;
}

/**
 * Find the AI Monitor alert that most likely generated this trade and extract
 * strategy / SL / TP / planned R:R from it.
 *
 * Matching is conservative: same user + direction + instrument, alert created
 * within ALERT_MATCH_WINDOW_MS of the trade's entry; the closest alert wins.
 * Returns an empty object when nothing matches. Never throws.
 */
async function enrichTradeFromAlert(
    strapi: any,
    userId: number,
    tradeLike: { instrument_name?: string; direction?: string; entry_time?: any; entry_price?: number | null }
): Promise<{ strategy_name?: string; stop_loss?: number; take_profit?: number; r_multiple?: number; alertId?: number }> {
    try {
        const pair = canonicalInstrument(tradeLike.instrument_name);
        const direction = String(tradeLike.direction || '').toUpperCase();
        if (!pair || !direction) return {};

        const entryMs = tradeLike.entry_time ? new Date(tradeLike.entry_time).getTime() : Date.now();
        const entryPrice = Number(tradeLike.entry_price);
        const hasEntryPrice = Number.isFinite(entryPrice) && entryPrice > 0;

        const alerts = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
            where: { user: userId, direction },
            orderBy: { createdAt: 'desc' },
            limit: 30,
        });
        if (!alerts || alerts.length === 0) return {};

        // Only an alert that was EXECUTED can explain a position. A mere suggestion
        // (pending/acted-on-by-hand, or one the user passed on) must never donate its
        // strategy/SL/TP — and must never make a manual trade look automation-made.
        const executedAlerts = alerts.filter((a: any) => isExecutedAlert(a));
        if (executedAlerts.length === 0) return {};

        // Pick the LATEST alert that is compatible (price first, then time). Alerts are
        // read newest-first, so the first compatible candidate wins. Rationale: among
        // several alerts pointing at this exact price level, the most recent one is the
        // least stale. (Timestamps alone CANNOT rank them here: `createdAt` and the
        // trade's `entry_time` are read with different timezone conventions, so a
        // perfect match can look ~2h apart.)
        let best: any = null;
        for (const a of executedAlerts) {
            if (canonicalInstrument(a.pair) !== pair) continue;

            const createdMs = a.createdAt ? new Date(a.createdAt).getTime() : 0;
            if (!createdMs) continue;

            // An alert can only be the source of a trade that was entered AFTER it was
            // created. A small negative delta is tolerated (clock/timezone skew), but an
            // alert created well after the entry belongs to a DIFFERENT trade.
            const delta = entryMs - createdMs;
            if (delta < -ALERT_TIME_SKEW_MS || delta > ALERT_MATCH_WINDOW_MS) continue;

            // STRONGEST SIGNAL: the trade must have been entered at (or very near) the
            // alert's own entry zone. Without this check a stale alert for the same
            // instrument (e.g. created 3h earlier, $16 away) silently donates its SL/TP
            // to this trade — which is how journal rows ended up with stops that sat on
            // the WRONG SIDE of their entry.
            const zone = parsePriceRange(a.entryZone);
            if (zone && hasEntryPrice) {
                const zoneWidth = zone.max - zone.min;
                const tolerance = Math.max(zoneWidth, entryPrice * ALERT_PRICE_TOLERANCE);
                if (Math.abs(entryPrice - zone.mid) > zoneWidth / 2 + tolerance) continue;
            }

            best = a;
            break;
        }
        if (!best) return {};

        const out: { strategy_name?: string; stop_loss?: number; take_profit?: number; r_multiple?: number; alertId?: number } = {};

        const sl = parseFloat(best.stopLoss);
        const tp = parseFloat(best.takeProfit);
        if (Number.isFinite(sl) && sl > 0) out.stop_loss = sl;
        if (Number.isFinite(tp) && tp > 0) out.take_profit = tp;

        const strategy = parseStrategyFromReasoning(best.reasoning);
        if (strategy) out.strategy_name = strategy;

        const rr = parseRRFromReasoning(best.reasoning);
        if (rr) out.r_multiple = rr;

        // Remember WHICH alert explained this trade — it is the provenance link the
        // snapshot needs (an automated entry can then name the approval it came from).
        out.alertId = best.id;

        strapi.log.info(
            `[Sync] 🔗 Matched trade (${tradeLike.instrument_name}) to alert #${best.id} ` +
            `→ strategy="${out.strategy_name || '-'}", SL=${out.stop_loss ?? '-'}, TP=${out.take_profit ?? '-'}, RR=${out.r_multiple ?? '-'}`
        );
        return out;
    } catch (err: any) {
        strapi.log.warn(`[Sync] Alert enrichment skipped: ${err?.message}`);
        return {};
    }
}

/**
 * Which alert is closest to a position's fill, within the match window.
 *
 * Returns `{ alert, distanceMs }` or null. Used both to ATTRIBUTE a position (the
 * closest claim wins) and to PROVE that no executed alert explains it.
 */
function closestExecutedAlert(
    alerts: any[],
    tradeLike: { instrument_name?: string; direction?: string; entry_time?: any; entry_price?: number | null }
): { alert: any; distanceMs: number } | null {
    const pair = canonicalInstrument(tradeLike.instrument_name);
    const direction = String(tradeLike.direction || '').toUpperCase();
    if (!pair || !direction) return null;

    const entryMs = tradeLike.entry_time ? new Date(tradeLike.entry_time).getTime() : NaN;
    if (!Number.isFinite(entryMs)) return null;
    const entryPrice = Number(tradeLike.entry_price);
    const hasEntryPrice = Number.isFinite(entryPrice) && entryPrice > 0;

    let best: { alert: any; distanceMs: number } | null = null;
    for (const a of alerts || []) {
        if (!isExecutedAlert(a)) continue;
        if (canonicalInstrument(a.pair) !== pair) continue;
        if (String(a.direction || '').toUpperCase() !== direction) continue;

        const executedMs = a.executed_at ? new Date(a.executed_at).getTime() : NaN;
        if (!Number.isFinite(executedMs)) continue;
        const delta = entryMs - executedMs;
        // A fill slightly BEFORE the alert is tolerated (Capital sends UTC without a
        // zone, so the parsed entry time can be off by the server's UTC offset).
        if (delta < -ALERT_TIME_SKEW_MS || delta > ORIGIN_MATCH_WINDOW_MS) continue;

        // Filled at the alert's own entry zone (when the alert has one).
        const zone = parsePriceRange(a.entryZone);
        if (zone && hasEntryPrice) {
            const zoneWidth = zone.max - zone.min;
            const tolerance = Math.max(zoneWidth, entryPrice * ALERT_PRICE_TOLERANCE);
            if (Math.abs(entryPrice - zone.mid) > zoneWidth / 2 + tolerance) continue;
        }

        const distanceMs = Math.abs(delta);
        if (!best || distanceMs < best.distanceMs) best = { alert: a, distanceMs };
    }
    return best;
}

/**
 * Attribute the new positions of ONE sync pass to executed alerts.
 *
 * An alert explains at most ONE position: two different fills (e.g. 38 minutes apart,
 * $0.29 apart) must never both claim the same alert. The closest claim wins; a position
 * whose only candidate was already taken stays unattributed — and is then recorded as
 * "unknown origin" rather than "manual", because it was clearly automated.
 */
function attributePassToAlerts(
    alerts: any[],
    candidates: Array<{ key: string; tradeLike: any }>
): Map<string, any> {
    const scored = candidates
        .map(({ key, tradeLike }) => {
            const hit = closestExecutedAlert(alerts, tradeLike);
            return hit ? { key, alert: hit.alert, distanceMs: hit.distanceMs } : null;
        })
        .filter(Boolean) as Array<{ key: string; alert: any; distanceMs: number }>;

    // Closest claim first, so the position the engine actually filled wins the alert.
    scored.sort((a, b) => a.distanceMs - b.distanceMs);

    const byKey = new Map<string, any>();
    const usedAlerts = new Set<any>();
    for (const claim of scored) {
        if (usedAlerts.has(claim.alert.id)) continue;
        usedAlerts.add(claim.alert.id);
        byKey.set(claim.key, claim.alert);
    }
    return byKey;
}

/**
 * Was this AI Monitor alert actually EXECUTED by an engine?
 *
 * Statuses `executed` / `auto_executed` are written by the AI Monitor and the Price
 * Engine right after the order was placed. Anything else (pending, expired, ignored)
 * is only a suggestion and must never be used as a trade's origin.
 */
function isExecutedAlert(alert: any): boolean {
  const status = String(alert?.status || '').toLowerCase();
  return status === 'executed' || status === 'auto_executed' || alert?.is_auto_executed === true;
}

/**
 * Rough tolerance between an alert's `executed_at` and the time the BROKER actually
 * filled the position. They differ by the request round-trip and by
 * `AUTO_EXECUTE_DELAY_MS`, so a few minutes — never hours.
 */
const ORIGIN_MATCH_WINDOW_MS = 15 * 60 * 1000;

/**
 * The user's alerts for one sync pass — read ONCE (never per trade).
 *
 * The origin of a position is read from EXECUTED alerts only; the pass hands the list
 * to `attributePassToAlerts()`, which makes sure one alert explains at most one fill.
 */
async function loadExecutedAlertsForPass(strapi: any, userId: number): Promise<any[]> {
    try {
        const alerts = await strapi.db.query('api::ai-monitor.ai-monitor').findMany({
            where: { user: userId },
            orderBy: { createdAt: 'desc' },
            limit: 100,
        });
        return (alerts || []).filter((a: any) => isExecutedAlert(a));
    } catch (err: any) {
        strapi.log.warn(`[Sync] Could not read execution alerts: ${err?.message}`);
        return [];
    }
}

/**
 * Best-effort extraction of a position's SL/TP from a Capital.com activity
 * `details` object.
 *
 * NOTE: Capital.com does not reliably expose stop-loss / take-profit levels for
 * CLOSED positions (they are present while a position is open, and on order
 * creation). So callers must treat the result as optional — a `null` simply
 * means the level was not available, NOT that the trade had no SL/TP.
 */
function extractActivitySlTp(details: any): { stopLoss: number | null; takeProfit: number | null } {
    if (!details) return { stopLoss: null, takeProfit: null };
    const sl = details.stopLevel ?? details.stop_loss ?? null;
    const tp = details.profitLevel ?? details.take_profit ?? null;
    return {
        stopLoss: typeof sl === 'number' && sl > 0 ? sl : null,
        takeProfit: typeof tp === 'number' && tp > 0 ? tp : null,
    };
}

/**
 * Get an authenticated API client using the shared auth module.
 * This reuses the existing auth cache (8h TTL) instead of authenticating
 * fresh on every sync cycle, reducing API calls and avoiding rate limits.
 */
async function getApiClient(strapi: any, user: any, accountType: string, baseUrl: string) {
    // Use the shared authentication from capital-auth which caches tokens for 8 hours
    const { getAuthenticatedClient } = await import('../../agent/services/capital-auth.js');
    const client = await getAuthenticatedClient(strapi, user.id, accountType as 'demo' | 'real');
    
    // Override the baseURL to match the sync environment (shared auth works for both)
    client.defaults.baseURL = baseUrl;
    
    return client;
}

/**
 * Build the journal row for a NEW position from the broker's own data.
 *
 * Returns null when the activity lookup failed (the caller then skips the position —
 * a row with invented numbers is worse than no row). Provenance and the snapshot are
 * decided AFTERWARDS (see `createDeferredTrade`), once the whole sync pass is known.
 */
async function buildNewTradeData(
    strapi: any,
    user: any,
    trans: any,
    accountType: string,
    baseUrl: string,
    pairName: string
): Promise<any | null> {
    const transReference = trans.reference;
    const transDealId = trans.dealId;
    const formatDate = (date: Date) => date.toISOString().split('.')[0];
    const apiClient = await getApiClient(strapi, user, accountType, baseUrl);
                let closeReason = trans.note;

                let tradeData: any = {
                    // Key the row by the POSITION dealId (stable across its open/close
                    // transactions); fall back to the transaction reference when absent.
                    // This is what makes the close transaction UPDATE this row instead of
                    // creating a duplicate one.
                    external_id: transDealId || transReference,
                    instrument_name: pairName,
                    profit_loss: parseFloat(trans.size),
                    currency: trans.currency,
                    close_reason: closeReason,
                    status_type: trans.status,
                    account_type: accountType as 'demo' | 'real',
                    publishedAt: new Date(),
                    owner: user.id
                };

                const parseDate = (dStr) => {
                    if (!dStr) return null;
                    const s = String(dStr);
                    // Capital.com sends UTC instants WITHOUT a timezone designator
                    // (e.g. "2026-09-11T06:15:18.124"). `new Date()` would parse that as
                    // LOCAL time, shifting every entry/exit by the server's UTC offset
                    // (2h in Croatia) — which made the alert-enrichment below match the
                    // WRONG alert's SL/TP. Append 'Z' only when no zone is present.
                    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
                    return new Date(hasZone ? s : s + 'Z');
                };

                const transDate = parseDate(trans.dateUtc || trans.date);

                try {
                    let allActivities = [];
                    let toDateWindow = new Date(transDate.getTime() + 1 * 60 * 60 * 1000); 
                    const maxDaysBack = 14; // Reduced from 30

                    for (let i = 0; i < maxDaysBack; i++) {
                        const fromDateWindow = new Date(toDateWindow.getTime() - 24 * 60 * 60 * 1000);
                    
                        try {
                            await capitalRateLimiter.acquire(15000);
                            const activityRes = await apiClient.get('/history/activity', {
                                params: {
                                    from: formatDate(fromDateWindow),
                                    to: formatDate(toDateWindow),
                                    dealId: trans.dealId,
                                    detailed: true
                                }
                            });

                            const activities = activityRes.data.activities || [];
                            if (activities.length > 0) {
                                allActivities.push(...activities);
                                const posActs = allActivities.filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED');
                                if (posActs.length >= 2) break;
                            }
                        } catch (e) {
                            if (e.response?.data?.errorCode !== 'error.invalid.daterange') {
                                strapi.log.warn(`Error fetching activity window for ${user.username}: ${e.message}`);
                            }
                        }
                        toDateWindow = fromDateWindow;
                    }

                    const positionActivities = allActivities
                        .filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED')
                        .sort((a, b) => parseDate(a.dateUTC || a.date).getTime() - parseDate(b.dateUTC || b.date).getTime());

                    if (positionActivities.length >= 2) {
                        const openActivity = positionActivities[0];
                        const closeActivity = positionActivities[positionActivities.length - 1];
                        tradeData.entry_price = openActivity.details.level;
                        tradeData.entry_time = parseDate(openActivity.dateUTC || openActivity.date);
                        tradeData.exit_price = closeActivity.details.level;
                        tradeData.exit_time = parseDate(closeActivity.dateUTC || closeActivity.date);
                        tradeData.lot_size = openActivity.details.size;
                        tradeData.direction = openActivity.details.direction;

                        // Best-effort: capture SL/TP from the open activity if available.
                        const openSlTp = extractActivitySlTp(openActivity.details);
                        if (openSlTp.stopLoss != null) tradeData.stop_loss = openSlTp.stopLoss;
                        if (openSlTp.takeProfit != null) tradeData.take_profit = openSlTp.takeProfit;

                        if (closeActivity.source) {
                            closeReason = mapCloseSource(closeActivity.source);
                        }
                    } else if (positionActivities.length === 1) {
                        const closeActivity = positionActivities[0];
                        tradeData.entry_price = closeActivity.details.openPrice || closeActivity.details.level;
                        tradeData.exit_price = closeActivity.details.level;
                        tradeData.lot_size = closeActivity.details.size;
                        tradeData.direction = closeActivity.details.direction;

                        // Best-effort SL/TP capture (may be absent for closed positions).
                        const singleSlTp = extractActivitySlTp(closeActivity.details);
                        if (singleSlTp.stopLoss != null) tradeData.stop_loss = singleSlTp.stopLoss;
                        if (singleSlTp.takeProfit != null) tradeData.take_profit = singleSlTp.takeProfit;

                        const closeDate = parseDate(closeActivity.dateUTC || closeActivity.date);
                        tradeData.exit_time = closeDate;
                        // Use NOW for entry_time so today's filter works correctly.
                        // Capital.com's transaction dateUtc is the CLOSE date, not the entry date.
                        // Using closeDate as entry_time would cause trades to be filtered out of
                        // "Today's Trades" if the trade was opened on a previous day.
                        tradeData.entry_time = new Date();

                        if (closeActivity.source) {
                            closeReason = mapCloseSource(closeActivity.source);
                        }
                    } else {
                        // No activity data at all — use transDate (close date) for exit_time
                        // and NOW for entry_time so it appears in today's trades filter.
                        tradeData.exit_time = transDate;
                        tradeData.entry_time = new Date();
                    }
                
                    tradeData.close_reason = closeReason;

                } catch (err) {
                    strapi.log.error(`Failed to fetch activity for user ${user.username}, deal ${trans.dealId}: ${err.message}`);
                    return null;
                }

    return tradeData;
}

/**
 * Journal ONE new position discovered by the sync, with its PROVENANCE.
 *
 * Called only after the whole pass has been collected, so `entry.originKey` already
 * resolves to the executed alert that explains this fill (or to nothing). Absence of an
 * alert is a MEANINGFUL answer: it is the only case that may be recorded as a manual /
 * hand-opened entry — an algorithmically executed position must never be labelled so.
 */
async function createDeferredTrade(
    strapi: any,
    ctx: {
        user: any;
        entry: {
            transReference: string;
            transDealId: string;
            transaction: any;
            tradeData: any;
            alerts: any[];
            pairName: string;
            dedupeKeys: string[];
            originKey: string;
        };
        executedAlerts: any[];
        accountType: string;
        credentials: any;
        baseUrl: string;
        /** Shared per-pass map so a position handled here is never re-created. */
        processedInThisRun: Map<string, string | number>;
    }
): Promise<void> {
    const { user, entry, accountType, credentials, baseUrl, processedInThisRun } = ctx;
    const trans = entry.transaction;
    const transReference = entry.transReference;
    const transDealId = entry.transDealId;

                const tradeData: any = entry.tradeData;

                // Attach setup snapshot if the Trade Manager tracked this position —
                // lets the Learning Engine trace this closed trade back to the
                // winning setup / anti-pattern that generated it.
                try {
                    const { getSetupSnapshot } = await import('../../../services/trade-manager-monitor.js');
                    const snapshot = getSetupSnapshot(user.id, trans.dealId);
                    if (snapshot) {
                        tradeData.setup_snapshot = snapshot;
                        // The snapshot carries the FINAL, live stop/target (updated by the
                        // Trade Manager as the position was managed: BE / trailing). Prefer
                        // it over the open-time value captured from the activity, otherwise
                        // the journal would show a stop that is no longer the real one.
                        if (snapshot.stopLoss != null) {
                            tradeData.stop_loss = snapshot.stopLoss;
                        }
                        if (snapshot.takeProfit != null) {
                            tradeData.take_profit = snapshot.takeProfit;
                        }
                    }
                } catch (snapErr) {
                    // Trade Manager nije dostupan — preskoči snapshot (soft-degrade).
                }

                // Best-effort: copy strategy / planned R:R / SL / TP from the alert that
                // generated this trade so the AI review can reason about them.
                // Only FILL missing values — the broker/activity values always win, and a
                // wrong SL/TP here poisons the AI review + the learning engine.
                //
                // NOTE the order: this runs BEFORE the manual snapshot is built, because the
                // snapshot embeds the strategy + planned R:R and DERIVES THE SETUP SIGNATURE
                // from the entry candles. Built earlier, a "don't repeat this setup" rule
                // made from the trade could not carry the strategy or the signature.
                const alertMeta = await enrichTradeFromAlert(strapi, user.id, tradeData);
                if (alertMeta.strategy_name && !tradeData.strategy_name) tradeData.strategy_name = alertMeta.strategy_name;
                if (alertMeta.stop_loss != null && tradeData.stop_loss == null) tradeData.stop_loss = alertMeta.stop_loss;
                if (alertMeta.take_profit != null && tradeData.take_profit == null) tradeData.take_profit = alertMeta.take_profit;
                if (alertMeta.r_multiple != null && tradeData.r_multiple == null) tradeData.r_multiple = alertMeta.r_multiple;

                // PROVENANCE + snapshot for a NEW journal row.
                //
                // Order matters:
                //   1. Trade Manager snapshot → the engine opened it AND tracked it;
                //   2. executed AI Monitor alert → an engine opened it, but the in-memory
                //      snapshot is gone (restart / the sync journaled it first);
                //   3. otherwise → hand-opened by the trader, or unknown origin.
                // Falling back to (3) straight away is what recorded automatically executed
                // trades as `source: 'manual'`.
                const originAlert: any = entry.alerts[0] || null;
                if (!tradeData.setup_snapshot && originAlert) {
                    try {
                        const { buildEngineTradeSnapshot } = await import('../../../services/setup-snapshot.js');
                        const engineSnap = await buildEngineTradeSnapshot(strapi, {
                            userId: user.id,
                            environment: accountType as 'demo' | 'real',
                            pair: entry.pairName,
                            direction: tradeData.direction,
                            entryPrice: tradeData.entry_price,
                            stopLoss: tradeData.stop_loss ?? null,
                            takeProfit: tradeData.take_profit ?? null,
                            size: tradeData.lot_size,
                            entryTime: tradeData.entry_time ? new Date(tradeData.entry_time) : null,
                            timeframe: typeof originAlert.timeframe === 'string' ? originAlert.timeframe : undefined,
                            strategyName: tradeData.strategy_name ?? alertMeta.strategy_name ?? null,
                            riskRewardRatio: tradeData.r_multiple ?? null,
                            alertId: alertMeta.alertId ?? null,
                            alert: originAlert,
                        });
                        if (engineSnap) {
                            tradeData.setup_snapshot = engineSnap;
                            strapi.log.info(
                                `[Sync] 🔗 Trade ${transReference} attributed to ENGINE alert #${originAlert.id} ` +
                                `(${engineSnap.source}) — recorded as an automated entry`
                            );
                        }
                    } catch (engineSnapErr: any) {
                        strapi.log.warn(`[Sync] Engine snapshot skipped: ${engineSnapErr.message}`);
                    }
                }

                // 3. Nothing proves an engine opened it: the trader opened it by hand, or
                // the origin cannot be established at all.
                if (!tradeData.setup_snapshot) {
                    if (originAlert) {
                        // An executed alert explains this position but the snapshot could not
                        // be rebuilt → record the origin as unknown; NEVER as "manual".
                        try {
                            const { buildUnknownOriginSnapshot } = await import('../../../services/setup-snapshot.js');
                            tradeData.setup_snapshot = buildUnknownOriginSnapshot({
                                pair: entry.pairName,
                                direction: tradeData.direction,
                                entryPrice: tradeData.entry_price,
                                stopLoss: tradeData.stop_loss ?? null,
                                takeProfit: tradeData.take_profit ?? null,
                                size: tradeData.lot_size,
                                timeframe: typeof originAlert.timeframe === 'string' ? originAlert.timeframe : '15m',
                            });
                        } catch { /* soft-degrade */ }
                    } else {
                        try {
                            const { buildManualTradeSnapshot } = await import('../../../services/setup-snapshot.js');
                            const manual = await buildManualTradeSnapshot(strapi, {
                                userId: user.id,
                                environment: accountType as 'demo' | 'real',
                                pair: entry.pairName,
                                direction: tradeData.direction,
                                entryPrice: tradeData.entry_price,
                                stopLoss: tradeData.stop_loss ?? null,
                                takeProfit: tradeData.take_profit ?? null,
                                size: tradeData.lot_size,
                                entryTime: tradeData.entry_time ? new Date(tradeData.entry_time) : null,
                                // Timeframe is unknown for a hand-opened trade; '15m' is the
                                // app-wide default and is recorded in the snapshot as such.
                                timeframe: '15m',
                                strategyName: tradeData.strategy_name ?? alertMeta.strategy_name ?? null,
                                riskRewardRatio: tradeData.r_multiple ?? null,
                                // Keep the alert link even for a hand-opened trade: it explains
                                // where the SL/TP and strategy context came from.
                                alertId: alertMeta.alertId ?? null,
                            });
                            if (manual) tradeData.setup_snapshot = manual;
                        } catch (manualSnapErr: any) {
                            strapi.log.warn(`[Sync] Manual setup snapshot skipped: ${manualSnapErr.message}`);
                        }
                    }
                }

                const newTrade = await strapi.entityService.create('api::trade.trade', { data: tradeData });
                strapi.log.info(`Saved ${accountType} trade ${trans.reference} (id=${newTrade.id}) for ${user.username}`);
                for (const key of entry.dedupeKeys) processedInThisRun.set(key, newTrade.id);

                // Automatski pokreni AI review za zatvoreni trejd
                // Ovo popunjava lessons_learned, mistakes i ai_review polja.
                // AI review za zatvoreni trejd, pa losses-only učenje (silentno —
                // pamti matematiku setup-a + mistakes, ali NIKAD ne blokira ulaze).
                try {
                    const review = await reviewClosedTrade(strapi, newTrade, credentials, baseUrl, user.id);
                    try {
                        const { ingestLostTrade } = await import('../../../services/learning-engine.js');
                        await ingestLostTrade(strapi, user.id, newTrade, review?.mistakes);
                    } catch (ingestErr: any) {
                        strapi.log.warn(`[Sync] Loss learning skipped for user ${user.id}: ${ingestErr.message}`);
                    }
                } catch (reviewErr: any) {
                    strapi.log.warn(`[Sync] AI Review failed for trade #${newTrade.id}: ${reviewErr.message}`);
                }
}

export default factories.createCoreService('api::trade.trade', ({ strapi }) => ({
    async syncTrades() {
        try {
            const users = await strapi.db.query('plugin::users-permissions.user').findMany({
                where: { trading_provider: 'Capital' }
            });

            if (!users || users.length === 0) {
                strapi.log.info('No users with active trading provider found for sync.');
                return;
            }

            strapi.log.info(`Starting trade sync for ${users.length} users...`);

            for (const user of users) {
                try {
                    await this.syncUserTrades(user);
                } catch (userError) {
                    strapi.log.error(`Failed to sync trades for user ${user.username}: ${userError.message}`);
                }
            }

            strapi.log.info('Multi-user trade sync completed successfully');

        } catch (error) {
            strapi.log.error('Error during multi-user trade sync:', error.message);
        }
    },

    async syncUserTrades(user) {
        // Determine which environments to sync based on user's account_type preference
        const accountType = user.account_type || 'all';

        const environments: { type: string; baseUrl: string }[] = [];

        if (accountType === 'demo' || accountType === 'all') {
            environments.push({ type: 'demo', baseUrl: CAPITAL_API_DEMO_URL });
        }
        if (accountType === 'real' || accountType === 'all') {
            environments.push({ type: 'real', baseUrl: CAPITAL_API_BASE_URL });
        }

        if (environments.length === 0) {
            strapi.log.warn(`No environments to sync for user ${user.username} (account_type: ${accountType})`);
            return;
        }

        // Decrypt credentials (same credentials work for both demo and real with different URLs)
        const credentials = {
            apiKey: decrypt(user.api_key),
            identifier: decrypt(user.api_identifier),
            password: decrypt(user.api_password)
        };

        if (!credentials.apiKey || !credentials.identifier || !credentials.password) {
            throw new Error('Missing or invalid API credentials after decryption.');
        }

        // Sync from each environment
        for (const env of environments) {
            strapi.log.info(`Syncing ${env.type} trades for user: ${user.username}`);
            try {
                await this.syncFromEnvironment(user, env.type, env.baseUrl, credentials);
            } catch (envError) {
                strapi.log.warn(`Could not sync ${env.type} trades for ${user.username}: ${envError.message}. This is normal if the account is not registered on the ${env.type} environment.`);
            }
        }
    },

    async syncFromEnvironment(user, accountType: string, baseUrl: string, credentials: { apiKey: string; identifier: string; password: string }) {
        const apiClient = await getApiClient(strapi, user, accountType, baseUrl);

        // Capital.com API only returns transactions within the last 24 hours.
        // We look back 24 hours to match the API's actual data window.
        // Trades are synced every 30 minutes via cron, so no trade closed within
        // the last 24 hours should be missed (the CRON runs frequently enough).
        const toDate = new Date();
        const fromDate = new Date();
        fromDate.setHours(fromDate.getHours() - 24);
        const formatDate = (date: Date) => date.toISOString().split('.')[0];

        // ⚠️ Rate-limited API call
        await capitalRateLimiter.acquire();
        const resTransactions = await apiClient.get('/history/transactions', {
            params: { from: formatDate(fromDate), to: formatDate(toDate), type: 'TRADE' }
        });

        const transactions = resTransactions.data.transactions || [];
        strapi.log.info(`Fetched ${transactions.length} ${accountType} transactions for ${user.username}`);

        // Fetch open positions (rate-limited separately)
        let openPositionIds = new Set<string>();
        try {
            await capitalRateLimiter.acquire(15000);
            const positionsRes = await apiClient.get('/positions');
            const positions = positionsRes.data.positions || [];
            for (const p of positions) {
                if (p.position?.dealId) {
                    openPositionIds.add(p.position.dealId);
                }
            }
            strapi.log.info(`[Sync] User ${user.username}: ${openPositionIds.size} open positions on Capital.com`);
        } catch (e) {
            strapi.log.warn(`[Sync] Could not fetch open positions for ${user.username}: ${e.message}`);
        }

        // Check for existing trades with same external_id AND same account_type
        // to skip creating duplicates.
        //
        // A journal row is keyed by Capital's DEAL id: the app stores the position's
        // dealId in `external_id` when it opens a trade, while a transaction carries BOTH
        // its own `reference` and the position's `dealId`. Matching on BOTH id spaces is
        // what makes the sync idempotent — otherwise the "open" transaction creates a row
        // and the "close" transaction creates a SECOND row for the same position.
        const transactionRefs = transactions.map(t => t.reference).filter(Boolean);
        const transactionDealIds = transactions.map(t => t.dealId).filter(Boolean);
        const existingTradesByExternalId = await strapi.entityService.findMany('api::trade.trade', {
            filters: { 
                external_id: { $in: [...transactionRefs, ...transactionDealIds] },
                owner: { id: user.id },
                account_type: accountType as 'demo' | 'real'
            }
        });
        const existingIdsByRef = new Set(existingTradesByExternalId.map(t => t.external_id));

        // Build a map from external_id → trade for quick lookup by Strategy A.
        // Also track which transaction refs are already taken, so Strategy B doesn't
        // match an open trade to the wrong transaction.
        const existingTradeByRef = new Map<string, any>();
        for (const t of existingTradesByExternalId) {
            if (t.external_id) {
                existingTradeByRef.set(t.external_id, t);
            }
        }

        // Also fetch all trades (open AND closed) that match these transaction references
        // via instrument_name, so we can detect trades that were auto-executed, then
        // matched by Strategy B in a previous sync (which updated their external_id).
        const allUserTrades = await strapi.db.query('api::trade.trade').findMany({
            where: {
                owner: { id: user.id },
                account_type: accountType,
            },
        });
        const allExternalIds = new Set(allUserTrades.map(t => t.external_id).filter(Boolean));

        // Load ALL open trades for this user+account_type that were created by the system
        // (AI Monitor auto-execute, AI Trader frontend), so we can update them when
        // Capital.com transactions show they've been closed.
        const openSystemTrades = await strapi.db.query('api::trade.trade').findMany({
            where: {
                owner: { id: user.id },
                account_type: accountType,
                status_type: 'open',
            },
        });
        strapi.log.info(`[Sync] User ${user.username}: ${openSystemTrades.length} open local trades that may need closing`);

        // Tracks positions already journaled in THIS run (dealId/reference -> trade id).
        // The existing-ids lookup above is done BEFORE the loop, so it cannot see rows this
        // run creates; without this map the second record of the same position created a
        // duplicate row (73 identical pairs in the local DB, same-millisecond timestamps).
        const processedInThisRun = new Map<string, string | number>();

        // PROVENANCE: the user's executed alerts, read ONCE per pass, and which NEW
        // position each one explains. Attribution happens after the loop below has
        // gathered every new position (an alert may never explain two fills).
        const executedAlerts = await loadExecutedAlertsForPass(strapi, user.id);
        const newTradesForOrigin = new Map<string, any>();

        // Capital.com epic → journal pair label (e.g. "GOLD" → "XAU/USD"), shared by the
        // matching above and by the deferred creation below.
        const epicToPair: Record<string, string> = {
            EURUSD: 'EUR/USD',
            GBPUSD: 'GBP/USD',
            GOLD: 'XAU/USD',
            USDJPY: 'USD/JPY',
        };

        for (const trans of transactions) {
            if (!trans.dealId) continue;

            const transReference = trans.reference;
            const transDealId = trans.dealId;
            const isClosedOnCapital = !openPositionIds.has(transDealId);
            const isTradeClosed = trans.status === 'CLOSED' || (trans as any).status === 'closed';

            // Capital.com can return more than one TRADE record for the same position in one
            // batch (an open and a close record can even share the deal reference). Skip a
            // repeat of a position we already handled in this run — unless the row we
            // journaled for it still lacks the close data, so nothing is lost.
            const dedupeKeys = [transDealId, transReference].filter(Boolean) as string[];
            const handledTradeId = dedupeKeys
                .map(key => processedInThisRun.get(key))
                .find(id => id !== undefined);
            if (handledTradeId) {
                const handledRow = await strapi.db.query('api::trade.trade').findOne({ where: { id: handledTradeId } });
                if (handledRow && handledRow.exit_time) {
                    strapi.log.info(
                        `[Sync] Skipping repeated record for ${transReference} (position already journaled in this run as trade #${handledTradeId})`
                    );
                    continue;
                }
            }

            // --- STEP 1: Try to UPDATE an existing trade that matches this transaction ---
            // This handles the case where AI Monitor auto-executed a trade and now Capital.com
            // shows it as closed (via transactions history).
            // We match by instrument_name + dealId proximity (the transaction has a different
            // reference than the original positionId used by AI Monitor).
            
            let matchedLocalTrade = null;

            // Strategy A: match by Capital id — the transaction reference OR the position
            // dealId (the id the app/previous sync runs store as `external_id`).
            for (const candidateId of [transReference, transDealId]) {
                if (!candidateId) continue;
                if (existingIdsByRef.has(candidateId)) {
                    matchedLocalTrade = existingTradeByRef.get(candidateId) || null;
                    if (matchedLocalTrade) break;
                }
            }

            if (matchedLocalTrade) {
                strapi.log.info(
                    `[Sync] Matched transaction ${transReference} (dealId=${transDealId}) to trade #${matchedLocalTrade.id} by Capital id`
                );
            }
            // Strategy B (LAST RESORT): match by instrument_name with an existing OPEN
            // journal trade. Needed only for legacy rows whose `external_id` is neither the
            // transaction reference nor the position dealId (they were rewritten by older
            // sync runs). Kept deliberately conservative: only for closed transactions.
            if (!matchedLocalTrade && (isTradeClosed || isClosedOnCapital)) {
                const instrumentName = trans.instrumentName || '';
                // Uses the pass-level epic→pair map (declared above the loop).
                const pairName = epicToPair[instrumentName] || instrumentName;

                // Build set of transaction references from the current Capital.com batch.
                // This prevents Strategy B from matching a trade that was ALREADY matched
                // to a DIFFERENT transaction in a previous sync run.
                const allTransactionRefs = new Set(transactions.map(t => t.reference));
                
                // First try: match open trades only (most common case - trade still open in journal)
                // Ovo su AI-auto-executed trejdovi koji još uvek nisu zatvoreni.
                const openCandidates = openSystemTrades.filter(t => 
                    t.instrument_name === pairName || t.instrument_name === instrumentName
                );

                if (openCandidates.length > 0) {
                    // Take the most recent open trade for this instrument
                    matchedLocalTrade = openCandidates.sort((a, b) => 
                        new Date(b.entry_time || b.createdAt).getTime() - new Date(a.entry_time || a.createdAt).getTime()
                    )[0];
                }
            }

            // If we found a matching local open trade and it's closed on Capital, UPDATE it
            if (matchedLocalTrade && (isTradeClosed || isClosedOnCapital)) {
                // ⚠️ SAFETY CHECK: Ne overwajtuj trejd koji je već zatvoren sa podacima
                // (ima postavljen exit_time, close_reason ili profit_loss).
                // Ovo sprečava da se ručni trejdovi (npr. +$19) slučajno prepišu
                // sa podacima AI trejda (-$7.33) kada Capital.com vrati transakciju
                // za isti instrument.
                if (matchedLocalTrade.status_type === 'closed' && (matchedLocalTrade.exit_time || matchedLocalTrade.close_reason || matchedLocalTrade.profit_loss)) {
                    strapi.log.info(`[Sync] ⚠️ Trade #${matchedLocalTrade.id} (${trans.instrumentName}) is already closed with data. Skipping update to prevent overwrite.`);
                    continue;
                }

                strapi.log.info(`[Sync] Found matching open trade #${matchedLocalTrade.id} for transaction ${transReference} (${trans.instrumentName}). Updating with close data...`);

                let closeReason = trans.note || 'Trade closed';
                let profitLoss = parseFloat(trans.size) || 0;
                let tradeUpdateData: any = {
                    status_type: 'closed',
                    close_reason: closeReason,
                    profit_loss: profitLoss,
                };

                const parseDate = (dStr) => {
                    if (!dStr) return null;
                    const s = String(dStr);
                    // Capital.com sends UTC instants WITHOUT a timezone designator
                    // (e.g. "2026-09-11T06:15:18.124"). `new Date()` would parse that as
                    // LOCAL time, shifting every entry/exit by the server's UTC offset
                    // (2h in Croatia) — which is what made the alert-enrichment below
                    // match the WRONG alert. Append 'Z' only when no zone is present.
                    const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
                    return new Date(hasZone ? s : s + 'Z');
                };

                const transDate = parseDate(trans.dateUtc || trans.date);
                if (transDate) {
                    tradeUpdateData.exit_time = transDate;
                }

                // Fetch activity details to get exit price and better close reason
                try {
                    let allActivities = [];
                    let toDateWindow = new Date((transDate || new Date()).getTime() + 1 * 60 * 60 * 1000);
                    const maxDaysBack = 14; // Reduced from 30 to limit API calls

                    for (let i = 0; i < maxDaysBack; i++) {
                        const fromDateWindow = new Date(toDateWindow.getTime() - 24 * 60 * 60 * 1000);

                        try {
                            await capitalRateLimiter.acquire(15000);
                            const activityRes = await apiClient.get('/history/activity', {
                                params: {
                                    from: formatDate(fromDateWindow),
                                    to: formatDate(toDateWindow),
                                    dealId: transDealId,
                                    detailed: true
                                }
                            });

                            const activities = activityRes.data.activities || [];
                            if (activities.length > 0) {
                                allActivities.push(...activities);
                                const posActs = allActivities.filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED');
                                if (posActs.length >= 2) break;
                            }
                        } catch (e) {
                            if (e.response?.data?.errorCode !== 'error.invalid.daterange') {
                                strapi.log.warn(`Error fetching activity for close update: ${e.message}`);
                            }
                        }
                        toDateWindow = fromDateWindow;
                    }

                    const closeActivities = allActivities
                        .filter(a => (a.type === 'POSITION' || a.type === 'TRADE') && a.status === 'ACCEPTED')
                        .sort((a, b) => parseDate(a.dateUTC || a.date).getTime() - parseDate(b.dateUTC || b.date).getTime());

                    if (closeActivities.length >= 2) {
                        // We have both open and close activity
                        const openActivity = closeActivities[0];
                        const closeActivity = closeActivities[closeActivities.length - 1];

                        // Only set entry data if the trade doesn't have it yet
                        if (!matchedLocalTrade.entry_price || matchedLocalTrade.entry_price === 0) {
                            tradeUpdateData.entry_price = openActivity.details.level;
                            tradeUpdateData.direction = openActivity.details.direction;
                            tradeUpdateData.lot_size = openActivity.details.size;
                        }
                        if (!matchedLocalTrade.entry_time) {
                            tradeUpdateData.entry_time = parseDate(openActivity.dateUTC || openActivity.date);
                        }

                        tradeUpdateData.exit_price = closeActivity.details.level;
                        if (!tradeUpdateData.exit_time) {
                            tradeUpdateData.exit_time = parseDate(closeActivity.dateUTC || closeActivity.date);
                        }

                        if (closeActivity.source) {
                            tradeUpdateData.close_reason = mapCloseSource(closeActivity.source);
                        }

                        // Best-effort: capture SL/TP from the open activity if available.
                        const openSlTp = extractActivitySlTp(openActivity.details);
                        if (openSlTp.stopLoss != null && !matchedLocalTrade.stop_loss) {
                            tradeUpdateData.stop_loss = openSlTp.stopLoss;
                        }
                        if (openSlTp.takeProfit != null && !matchedLocalTrade.take_profit) {
                            tradeUpdateData.take_profit = openSlTp.takeProfit;
                        }
                    } else if (closeActivities.length === 1) {
                        const activity = closeActivities[0];
                        tradeUpdateData.exit_price = activity.details.level;
                        if (!matchedLocalTrade.entry_price || matchedLocalTrade.entry_price === 0) {
                            tradeUpdateData.entry_price = activity.details.openPrice || activity.details.level;
                            tradeUpdateData.direction = activity.details.direction;
                            tradeUpdateData.lot_size = activity.details.size;
                        }
                        if (activity.source) {
                            tradeUpdateData.close_reason = mapCloseSource(activity.source);
                        }
                        // Best-effort SL/TP capture (may be absent for closed positions).
                        const singleSlTp = extractActivitySlTp(activity.details);
                        if (singleSlTp.stopLoss != null && !matchedLocalTrade.stop_loss) {
                            tradeUpdateData.stop_loss = singleSlTp.stopLoss;
                        }
                        if (singleSlTp.takeProfit != null && !matchedLocalTrade.take_profit) {
                            tradeUpdateData.take_profit = singleSlTp.takeProfit;
                        }
                    }
                } catch (err) {
                    strapi.log.warn(`[Sync] Could not fetch detailed activity for close update of ${transReference}: ${err.message}`);
                }

                // IMPORTANT: Also update external_id to this transaction's reference
                // so that future syncs can find this trade by external_id and won't
                // create duplicates. The auto-executed trade was created with
                // external_id = positionId, but the transaction reference is different.
                // Never rewrite an existing journal id: the row is keyed by the position's
                // dealId (stable across the open/close transactions). Only fill it in when
                // the row has none yet.
                if (!matchedLocalTrade.external_id) {
                    tradeUpdateData.external_id = transDealId || transReference;
                }

                // Attach setup snapshot from the Trade Manager (matched by positionId)
                // without overwriting one that may already exist on this trade.
                if (!matchedLocalTrade.setup_snapshot) {
                    try {
                        const { getSetupSnapshot } = await import('../../../services/trade-manager-monitor.js');
                        const snapshot = getSetupSnapshot(user.id, transDealId);
                        if (snapshot) {
                            tradeUpdateData.setup_snapshot = snapshot;
                        }
                    } catch (snapErr) {
                        // Trade Manager nije dostupan — preskoči snapshot (soft-degrade).
                    }
                }

                // WHY the position closed. The broker reports source 'USER' also for a close
                // WE sent, so a time-stop or a scalping 1R exit would otherwise be journaled
                // as "Manual close" and the UI could never explain it. Read BEFORE untracking
                // (the reason lives on the in-memory rule).
                try {
                    const { getAutoCloseReason } = await import('../../../services/trade-manager-monitor.js');
                    const autoClose = getAutoCloseReason(user.id, transDealId, trans.instrumentName);
                    if (autoClose) {
                        tradeUpdateData.close_reason = autoClose.label;
                    }
                } catch {
                    // best-effort — never block the sync on a label
                }

                // The position is closed — stop tracking it for partial TP + BE and
                // drop it from the persisted map (otherwise the in-memory map leaks
                // entries forever and a reused epic could misfire on stale data).
                try {
                    const { untrackClosedPosition } = await import('../../../services/trade-manager-monitor.js');
                    untrackClosedPosition(user.id, transDealId, trans.instrumentName);
                } catch {
                    // best-effort
                }

                // Best-effort: fill strategy / planned R:R / SL / TP from the alert
                // that generated this trade, when the journal trade lacks them.
                const alertMeta = await enrichTradeFromAlert(strapi, user.id, {
                    ...matchedLocalTrade,
                    ...tradeUpdateData,
                });
                if (alertMeta.strategy_name && !matchedLocalTrade.strategy_name) {
                    tradeUpdateData.strategy_name = alertMeta.strategy_name;
                }
                if (alertMeta.stop_loss != null && !matchedLocalTrade.stop_loss) {
                    tradeUpdateData.stop_loss = alertMeta.stop_loss;
                }
                if (alertMeta.take_profit != null && !matchedLocalTrade.take_profit) {
                    tradeUpdateData.take_profit = alertMeta.take_profit;
                }
                if (alertMeta.r_multiple != null && !matchedLocalTrade.r_multiple) {
                    tradeUpdateData.r_multiple = alertMeta.r_multiple;
                }

                // Do the UPDATE
                await strapi.db.query('api::trade.trade').update({
                    where: { id: matchedLocalTrade.id },
                    data: tradeUpdateData,
                });
                strapi.log.info(`[Sync] ✅ Updated trade #${matchedLocalTrade.id} (${trans.instrumentName}): status=closed, exit_price=${tradeUpdateData.exit_price}, profit_loss=${tradeUpdateData.profit_loss}, close_reason=${tradeUpdateData.close_reason}, external_id=${transReference}`);
                for (const key of dedupeKeys) processedInThisRun.set(key, matchedLocalTrade.id);

                // AI review za zatvoreni trejd, pa losses-only učenje (silentno —
                // pamti matematiku setup-a + mistakes, ali NIKAD ne blokira ulaze).
                try {
                    const updatedTrade = {
                        ...matchedLocalTrade,
                        ...tradeUpdateData,
                        id: matchedLocalTrade.id,
                    };
                    const review = await reviewClosedTrade(strapi, updatedTrade, credentials, baseUrl, user.id);
                    try {
                        const { ingestLostTrade } = await import('../../../services/learning-engine.js');
                        const updatedTradeForLearning = {
                            ...updatedTrade,
                            setup_snapshot: (await (async () => {
                                const { getSetupSnapshot } = await import('../../../services/trade-manager-monitor.js');
                                return (matchedLocalTrade.setup_snapshot) || getSetupSnapshot(user.id, transDealId) || null;
                            }))(),
                        };
                        await ingestLostTrade(strapi, user.id, updatedTradeForLearning, review?.mistakes);
                    } catch (ingestErr: any) {
                        strapi.log.warn(`[Sync] Loss learning skipped: ${ingestErr.message}`);
                    }
                } catch (reviewErr: any) {
                    strapi.log.warn(`[Sync] AI Review failed for updated trade #${matchedLocalTrade.id}: ${reviewErr.message}`);
                }

                // Remove from openSystemTrades so we don't try to match it again
                const idx = openSystemTrades.findIndex(t => t.id === matchedLocalTrade.id);
                if (idx >= 0) openSystemTrades.splice(idx, 1);

                continue; // Skip creating a new trade entry
            }

            // --- STEP 2: Create new trade if no duplicate exists ---
            // Check by BOTH id spaces: the transaction reference AND the position dealId
            // (the latter is what the app stores when it opens a trade, and what previous
            // sync runs stored), against this batch and against all existing rows.
            const isAlreadyJournaled =
                existingIdsByRef.has(transReference) || allExternalIds.has(transReference) ||
                (!!transDealId && (existingIdsByRef.has(transDealId) || allExternalIds.has(transDealId)));
            if (isAlreadyJournaled) {
                strapi.log.info(
                    `[Sync] Skipping duplicate creation for ${transReference} (dealId=${transDealId}): trade already exists (external_id match)`
                );
                continue;
            }

            const pairName = epicToPair[trans.instrumentName] || trans.instrumentName;
            const tradeData = await buildNewTradeData(strapi, user, trans, accountType, baseUrl, pairName);
            if (!tradeData) continue; // the activity fetch failed — skip, never invent numbers

            // --- STEP 1.5: remember this new position for the pass-level origin pass ---
            // Creation is DEFERRED to after the loop: an executed alert may explain only
            // ONE fill, so attribution needs every new position of the pass at once.
            newTradesForOrigin.set(String(transDealId || transReference), {
                transReference,
                transDealId,
                transaction: trans,
                tradeData,
                alerts: [],
                pairName,
                dedupeKeys,
                originKey: String(transDealId || transReference),
            });
            continue;
        }
        // --- STEP 2: attribute the pass, THEN journal every deferred position ----------
        // One alert explains at most ONE fill: the closest claim wins, and a position
        // whose candidate was already taken is recorded as "unknown" (never "manual").
        // The Trade Manager snapshot (if the engine tracked the position) already sets
        // the provenance, so only rows without a snapshot take part in the claim.
        //
        // Alerts that ALREADY explain an existing trade (e.g. position 1 was journaled in
        // an earlier pass) stay excluded, so the follow-up position 2 is never attributed
        // to the same alert.
        const alertsAlreadyUsed = new Set(
            allUserTrades
                .map(t => t?.setup_snapshot?.alertId)
                .filter((id): id is number => id !== null && id !== undefined)
        );
        const claims = attributePassToAlerts(
            executedAlerts.filter(a => !alertsAlreadyUsed.has(a.id)),
            [...newTradesForOrigin.values()]
                .filter((e: any) => !e.tradeData.setup_snapshot)
                .map((e: any) => ({
                    key: e.originKey,
                    tradeLike: {
                        instrument_name: e.pairName,
                        direction: e.tradeData.direction,
                        entry_time: e.tradeData.entry_time,
                        entry_price: e.tradeData.entry_price,
                    },
                }))
        ) as Map<string, any>;

        for (const entry of newTradesForOrigin.values()) {
            const claimed = claims.get((entry as any).originKey);
            (entry as any).alerts = claimed ? [claimed] : [];
            await createDeferredTrade(strapi, {
                user,
                entry,
                executedAlerts,
                accountType,
                credentials,
                baseUrl,
                processedInThisRun,
            });
        }
    }
}));
