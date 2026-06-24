/**
 * Market Hours Service
 *
 * Determines whether financial markets are open or closed based on:
 *   - Day of the week (weekend closure)
 *   - Time of day (forex session hours)
 *   - Known public holidays
 *
 * Forex market hours (standard):
 *   - Opens: Sunday 21:00 GMT (some brokers 22:00 GMT)
 *   - Closes: Friday 22:00 GMT (some brokers 21:00 GMT)
 *   - Runs 24 hours a day during the week
 *
 * XAU/USD (Gold) follows the same schedule.
 */

import 'dotenv/config';

// ==============================
// HOLIDAY CALENDAR
// ==============================
// Format: 'MM-DD' for recurring holidays, 'YYYY-MM-DD' for specific dates
// Trading volume is significantly reduced or markets are closed entirely.

interface HolidayEntry {
  date: string;       // 'MM-DD' or 'YYYY-MM-DD'
  name: string;
  type: 'full_close' | 'early_close' | 'late_open';
}

const HOLIDAYS: HolidayEntry[] = [
  // New Year's Day
  { date: '01-01', name: 'New Year\'s Day', type: 'full_close' },
  // Good Friday (varies each year — approximate)
  { date: '2025-04-18', name: 'Good Friday', type: 'full_close' },
  { date: '2026-04-03', name: 'Good Friday', type: 'full_close' },
  // Easter Monday
  { date: '2025-04-21', name: 'Easter Monday', type: 'full_close' },
  { date: '2026-04-06', name: 'Easter Monday', type: 'full_close' },
  // US Independence Day
  { date: '07-04', name: 'US Independence Day', type: 'full_close' },
  // US Thanksgiving (4th Thursday of November — approximated)
  // Thanksgiving 2025: Nov 27, 2026: Nov 26
  { date: '2025-11-27', name: 'Thanksgiving Day', type: 'full_close' },
  { date: '2026-11-26', name: 'Thanksgiving Day', type: 'full_close' },
  // Christmas Day
  { date: '12-25', name: 'Christmas Day', type: 'full_close' },
  // Boxing Day / St. Stephen's Day
  { date: '12-26', name: 'Boxing Day', type: 'full_close' },
  // New Year's Eve (early close)
  { date: '12-31', name: 'New Year\'s Eve', type: 'early_close' },
];

const FOREX_WEEKEND_CLOSE_DAY = 5;   // Friday
const FOREX_WEEKEND_CLOSE_HOUR = 22; // 22:00 GMT Friday
const FOREX_WEEKEND_OPEN_DAY = 0;    // Sunday
const FOREX_WEEKEND_OPEN_HOUR = 21;  // 21:00 GMT Sunday

// ==============================
// TYPES
// ==============================

export interface MarketStatus {
  open: boolean;
  reason?: string;
  nextOpen?: string;       // ISO date string of when market reopens
  lastClose?: string;      // ISO date string of when market last closed
  label: 'open' | 'closed_weekend' | 'closed_holiday' | 'closed_afterhours';
}

export interface HistoricalPeriod {
  from: string;  // ISO date string
  to: string;    // ISO date string
  label: string; // Human-readable description
}

// ==============================
// PRIVATE HELPERS
// ==============================

/**
 * Convert a date to a simple date string (no time) for comparison
 */
function toDateStr(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Get the current time in GMT (UTC)
 */
function nowGMT(): Date {
  return new Date(); // Date object is always in UTC when using .getUTC* methods
}

/**
 * Check if a given date is a known holiday
 */
function findHoliday(date: Date): HolidayEntry | null {
  const mmdd = `${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  const yyyymmdd = toDateStr(date);

  // Check exact date first, then recurring MM-DD
  for (const h of HOLIDAYS) {
    if (h.date === yyyymmdd || h.date === mmdd) {
      return h;
    }
  }

  return null;
}

// ==============================
// PUBLIC API
// ==============================

/**
 * Check the current market status for a given instrument/pair.
 *
 * All forex pairs and XAU/USD follow the same schedule:
 *   - Open: Sunday 21:00 GMT → Friday 22:00 GMT
 *   - Closed: Friday 22:00 GMT → Sunday 21:00 GMT
 *   - Holidays may cause full or partial closures
 *
 * For simplicity, all instruments use the same rule set.
 * If you add crypto or indices later, you can extend this.
 */
export function getMarketStatus(instrumentName?: string): MarketStatus {
  const now = nowGMT();
  const utcDay = now.getUTCDay();      // 0=Sunday, 1=Monday, ..., 6=Saturday
  const utcHour = now.getUTCHours();
  const utcMin = now.getUTCMinutes();
  const utcTotalMinutes = utcHour * 60 + utcMin;

  // 1. Check holidays
  const holiday = findHoliday(now);
  if (holiday) {
    const holidayName = holiday.name;
    if (holiday.type === 'full_close') {
      return {
        open: false,
        reason: `Market closed for ${holidayName}`,
        label: 'closed_holiday',
        nextOpen: getNextOpenTime(now).toISOString(),
        lastClose: getLastCloseTime(now).toISOString(),
      };
    }
    if (holiday.type === 'early_close') {
      // Early close at 19:00 GMT (example)
      if (utcTotalMinutes >= 19 * 60) {
        return {
          open: false,
          reason: `Early market close for ${holidayName}`,
          label: 'closed_holiday',
          nextOpen: getNextOpenTime(now).toISOString(),
          lastClose: getLastCloseTime(now).toISOString(),
        };
      }
    }
    if (holiday.type === 'late_open') {
      // Late open at 13:00 GMT (example)
      if (utcTotalMinutes < 13 * 60) {
        return {
          open: false,
          reason: `Late market open for ${holidayName}`,
          label: 'closed_holiday',
          nextOpen: getNextOpenTime(now).toISOString(),
          lastClose: getLastCloseTime(now).toISOString(),
        };
      }
    }
  }

  // 2. Weekend closure
  // Friday after 22:00 GMT → closed
  if (utcDay === FOREX_WEEKEND_CLOSE_DAY && utcTotalMinutes >= FOREX_WEEKEND_CLOSE_HOUR * 60) {
    const nextOpen = getNextOpenTime(now);
    return {
      open: false,
      reason: 'Weekend — forex markets closed (Friday after 22:00 GMT)',
      label: 'closed_weekend',
      nextOpen: nextOpen.toISOString(),
      lastClose: getLastCloseTime(now).toISOString(),
    };
  }

  // Saturday → closed all day
  if (utcDay === 6) {
    const nextOpen = getNextOpenTime(now);
    return {
      open: false,
      reason: 'Weekend — forex markets closed (Saturday)',
      label: 'closed_weekend',
      nextOpen: nextOpen.toISOString(),
      lastClose: getLastCloseTime(now).toISOString(),
    };
  }

  // Sunday before 21:00 GMT → closed
  if (utcDay === FOREX_WEEKEND_OPEN_DAY && utcTotalMinutes < FOREX_WEEKEND_OPEN_HOUR * 60) {
    const nextOpen = getNextOpenTime(now);
    return {
      open: false,
      reason: 'Weekend — forex markets not yet open (Sunday before 21:00 GMT)',
      label: 'closed_weekend',
      nextOpen: nextOpen.toISOString(),
      lastClose: getLastCloseTime(now).toISOString(),
    };
  }

  // 3. Market is open
  return {
    open: true,
    reason: 'Market is open',
    label: 'open',
  };
}

/**
 * Check if ALL tracked markets are currently closed
 */
export function isAllMarketsClosed(): boolean {
  return !getMarketStatus().open;
}

/**
 * Get a human-readable status message for the AI chat context
 */
export function getMarketStatusMessage(instrumentName?: string): string {
  const status = getMarketStatus(instrumentName);

  if (status.open) {
    return `Market is OPEN for ${instrumentName || 'all pairs'}. Live data available.`;
  }

  let msg = `⚠️ Market CLOSED — ${status.reason || 'No reason available'}.`;

  if (status.lastClose) {
    const closeDate = new Date(status.lastClose);
    msg += `\n   Last close: ${closeDate.toUTCString()}`;
  }
  if (status.nextOpen) {
    const openDate = new Date(status.nextOpen);
    msg += `\n   Next open: ${openDate.toUTCString()}`;
  }

  return msg;
}

/**
 * Get the historical period to fetch when markets are closed.
 * Returns the last 7 trading days (roughly Mon-Fri of the previous week).
 */
export function getHistoricalPeriod(): HistoricalPeriod {
  const now = nowGMT();
  const utcDay = now.getUTCDay();

  // If we're in the weekend gap (Fri 22:00 → Sun 21:00),
  // the last close was Friday 22:00 GMT
  // Go back 7 days from the last close to get a full trading week

  let lastCloseDate: Date;

  if (utcDay === 6) {
    // Saturday — last close was Friday 22:00
    lastCloseDate = new Date(now);
    lastCloseDate.setUTCDate(lastCloseDate.getUTCDate() - 1);
    lastCloseDate.setUTCHours(22, 0, 0, 0);
  } else if (utcDay === 0 && now.getUTCHours() < 21) {
    // Sunday before 21:00 — last close was Friday 22:00
    lastCloseDate = new Date(now);
    lastCloseDate.setUTCDate(lastCloseDate.getUTCDate() - 2);
    lastCloseDate.setUTCHours(22, 0, 0, 0);
  } else if (utcDay === 5 && now.getUTCHours() >= 22) {
    // Friday after 22:00
    lastCloseDate = new Date(now);
    lastCloseDate.setUTCHours(22, 0, 0, 0);
  } else {
    // Market is open or we're in an odd window — use last 7 days from now
    lastCloseDate = new Date(now);
  }

  const fromDate = new Date(lastCloseDate);
  fromDate.setUTCDate(fromDate.getUTCDate() - 7); // 7 days back

  return {
    from: fromDate.toISOString(),
    to: lastCloseDate.toISOString(),
    label: `Last 7 trading days (${fromDate.toUTCString().slice(0, 11)} – ${lastCloseDate.toUTCString().slice(0, 11)})`,
  };
}

/**
 * Get a prediction context message for the AI prompt.
 * This explains to the LLM what data is available and what to do with it.
 */
export function getClosedMarketAnalysisPrompt(
  pair: string,
  historicalDataSummary: string
): string {
  const status = getMarketStatus();
  const { nextOpen } = status;
  const openTime = nextOpen ? new Date(nextOpen) : null;

  let prompt = `\n## MARKET CLOSED ANALYSIS MODE\n`;
  prompt += `The market for ${pair} is currently CLOSED (${status.reason || 'unknown reason'}).\n`;
  prompt += `\n### YOUR TASK:\n`;
  prompt += `Since you cannot provide live analysis, you must do the following:\n\n`;
  prompt += `1. **Start your response with a clear notice** that the market is currently closed.\n`;
  prompt += `2. **Analyze the historical data** provided (last 7 trading days). Identify:\n`;
  prompt += `   - Where price closed (last closing price)\n`;
  prompt += `   - Key support/resistance levels from the recent data\n`;
  prompt += `   - Trend direction before the close\n`;
  prompt += `   - Any notable price patterns or formations\n`;
  prompt += `3. **Provide a weekend/holiday prediction**: Based on the last week's price action, what do you anticipate when the market reopens? Consider:\n`;
  prompt += `   - Where price is likely to gap or react\n`;
  prompt += `   - Key levels to watch at the open\n`;
  prompt += `   - Potential scenarios (bullish continuation, reversal, ranging)\n`;
  prompt += `4. **End with a disclaimer** that this is historical analysis and speculation — the actual open may differ based on weekend news/events.\n`;

  if (openTime) {
    prompt += `\nMarket is expected to reopen: ${openTime.toUTCString()}\n`;
  }

  prompt += `\n### HISTORICAL DATA AVAILABLE:\n${historicalDataSummary}\n`;

  return prompt;
}

/**
 * Calculate the next market open time after a closure
 */
function getNextOpenTime(from: Date): Date {
  const next = new Date(from);
  const utcDay = next.getUTCDay();
  const utcHour = next.getUTCHours();
  const utcMin = next.getUTCMinutes();
  const totalMinutes = utcHour * 60 + utcMin;

  if (utcDay === 5 && totalMinutes >= 22 * 60) {
    // Friday after 22:00 → next open is Sunday 21:00
    next.setUTCDate(next.getUTCDate() + 2);
    next.setUTCHours(21, 0, 0, 0);
  } else if (utcDay === 6) {
    // Saturday → next open is Sunday 21:00
    next.setUTCDate(next.getUTCDate() + 1);
    next.setUTCHours(21, 0, 0, 0);
  } else if (utcDay === 0 && totalMinutes < 21 * 60) {
    // Sunday before 21:00 → next open is today at 21:00
    next.setUTCHours(21, 0, 0, 0);
  } else {
    // Holiday or other closure — next open is the next day 00:00 (approximate)
    next.setUTCDate(next.getUTCDate() + 1);
    next.setUTCHours(0, 0, 0, 0);
  }

  return next;
}

/**
 * Calculate the last market close time
 */
function getLastCloseTime(from: Date): Date {
  const last = new Date(from);
  const utcDay = last.getUTCDay();

  if (utcDay === 0 && last.getUTCHours() < 21) {
    // Sunday before 21:00 — last close was Friday 22:00
    last.setUTCDate(last.getUTCDate() - 2);
    last.setUTCHours(22, 0, 0, 0);
  } else if (utcDay === 6) {
    // Saturday — last close was Friday 22:00
    last.setUTCDate(last.getUTCDate() - 1);
    last.setUTCHours(22, 0, 0, 0);
  } else if (utcDay === 5 && last.getUTCHours() >= 22) {
    // Friday after 22:00
    last.setUTCHours(22, 0, 0, 0);
  } else {
    // Otherwise, last close was yesterday 22:00 GMT (approximate)
    last.setUTCDate(last.getUTCDate() - 1);
    last.setUTCHours(22, 0, 0, 0);
  }

  return last;
}

/**
 * Get a display-friendly market status label
 */
export function getMarketStatusLabel(status: MarketStatus): string {
  switch (status.label) {
    case 'open':
      return 'Open';
    case 'closed_weekend':
      return 'Closed (Weekend)';
    case 'closed_holiday':
      return `Closed (${status.reason?.replace('Market closed for ', '') || 'Holiday'})`;
    case 'closed_afterhours':
      return 'Closed (After Hours)';
    default:
      return 'Unknown';
  }
}
