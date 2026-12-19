/**
 * Pure RWA / tokenized-equities market-hours guard (opt-in, default OFF).
 *
 * Tokenized US equities (xStocks and similar) trade only during the US cash
 * session. An LP left quoting off-hours or over a weekend is exposed to gap
 * arbitrage when the underlying reopens. This module answers the pure timing
 * question (America/New_York, DST-aware via Intl) and the pool-level gate
 * verdict; it performs no I/O and never assumes the operator opted in.
 */

const NEW_YORK_TIME_ZONE = "America/New_York";
const US_EQUITY_OPEN_MINUTES = 9 * 60 + 30; // 09:30 ET
const US_EQUITY_CLOSE_MINUTES = 16 * 60; // 16:00 ET
const US_EQUITY_EARLY_CLOSE_MINUTES = 13 * 60; // 13:00 ET
export const DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES = 15;
const TRADING_WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

const newYorkFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: NEW_YORK_TIME_ZONE,
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

interface NewYorkClock {
  readonly weekday: string;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly minutesSinceMidnight: number;
}

function newYorkClock(nowMs: number): NewYorkClock | null {
  if (!Number.isFinite(nowMs)) return null;
  const date = new Date(nowMs);
  if (Number.isNaN(date.getTime())) return null;
  const parts: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of newYorkFormatter.formatToParts(date)) parts[part.type] = part.value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);
  if (![year, month, day, hour, minute].every((value) => Number.isFinite(value))) return null;
  // Some ICU builds render midnight as 24 even under h23; normalize it.
  const normalizedHour = hour === 24 ? 0 : hour;
  return {
    weekday: parts.weekday ?? "",
    year,
    month,
    day,
    minutesSinceMidnight: normalizedHour * 60 + minute,
  };
}

/**
 * NYSE full-day closures for 2026-2028 (`YYYY-MM-DD` in America/New_York),
 * with Saturday holidays observed on the preceding Friday and Sunday holidays
 * observed on the following Monday. The 13:00 ET early-close sessions are in
 * `NYSE_EARLY_CLOSE_2026_2028` below.
 *
 * New Year's Day is the documented exception: NYSE does not observe a Friday
 * closure when Jan 1 falls on a Saturday, so 2027-12-31 is a regular session
 * and 2028 has no New Year's Day closure at all.
 */
export const NYSE_HOLIDAYS_2026_2028: ReadonlyArray<string> = Object.freeze([
  // 2026
  "2026-01-01", // New Year's Day (Thu)
  "2026-01-19", // Martin Luther King Jr. Day
  "2026-02-16", // Presidents' Day
  "2026-04-03", // Good Friday
  "2026-05-25", // Memorial Day
  "2026-06-19", // Juneteenth (Fri)
  "2026-07-03", // Independence Day observed (Jul 4 is Sat)
  "2026-09-07", // Labor Day
  "2026-11-26", // Thanksgiving
  "2026-12-25", // Christmas (Fri)
  // 2027
  "2027-01-01", // New Year's Day (Fri)
  "2027-01-18", // Martin Luther King Jr. Day
  "2027-02-15", // Presidents' Day
  "2027-03-26", // Good Friday
  "2027-05-31", // Memorial Day
  "2027-06-18", // Juneteenth observed (Jun 19 is Sat)
  "2027-07-05", // Independence Day observed (Jul 4 is Sun)
  "2027-09-06", // Labor Day
  "2027-11-25", // Thanksgiving
  "2027-12-24", // Christmas observed (Dec 25 is Sat)
  // 2028
  "2028-01-17", // Martin Luther King Jr. Day
  "2028-02-21", // Presidents' Day
  "2028-04-14", // Good Friday
  "2028-05-29", // Memorial Day
  "2028-06-19", // Juneteenth (Mon)
  "2028-07-04", // Independence Day (Tue)
  "2028-09-04", // Labor Day
  "2028-11-23", // Thanksgiving
  "2028-12-25", // Christmas (Mon)
]);

const NYSE_HOLIDAY_SET: ReadonlySet<string> = new Set(NYSE_HOLIDAYS_2026_2028);

/**
 * NYSE 13:00 ET early-close sessions for 2026-2028: the Friday after
 * Thanksgiving and Christmas Eve / July 3 when those are regular weekday
 * sessions (an observed full-day closure takes precedence).
 */
export const NYSE_EARLY_CLOSE_2026_2028: ReadonlyArray<string> = Object.freeze([
  "2026-11-27", // Friday after Thanksgiving
  "2026-12-24", // Christmas Eve (Thu; Christmas is Fri)
  "2027-11-26", // Friday after Thanksgiving
  "2028-07-03", // Monday before Independence Day (Tue)
  "2028-11-24", // Friday after Thanksgiving
]);

const NYSE_EARLY_CLOSE_SET: ReadonlySet<string> = new Set(NYSE_EARLY_CLOSE_2026_2028);

function nyseDateKey(year: number, month: number, day: number): string {
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day
    .toString()
    .padStart(2, "0")}`;
}

function isNyseDateIn(nowMs: number, dates: ReadonlySet<string>): boolean {
  const clock = newYorkClock(nowMs);
  if (clock === null) return false;
  return dates.has(nyseDateKey(clock.year, clock.month, clock.day));
}

/** True when the America/New_York calendar date is an NYSE full-day holiday. */
export function isNyseMarketHoliday(nowMs: number): boolean {
  return isNyseDateIn(nowMs, NYSE_HOLIDAY_SET);
}

/** True when the America/New_York calendar date is an NYSE 13:00 ET early close. */
export function isNyseEarlyClose(nowMs: number): boolean {
  return isNyseDateIn(nowMs, NYSE_EARLY_CLOSE_SET);
}

/**
 * True when the US equity market is open for LP purposes: Mon-Fri,
 * 09:30 to (close minus `preCloseBufferMinutes`) America/New_York time, where
 * close is 16:00 on a regular session and 13:00 on an NYSE early-close day.
 * DST (EST/EDT) is handled by Intl. A 15-minute default pre-close buffer
 * stops new exposure before the closing auction/off-hours gap risk.
 */
export function isUsEquityMarketOpen(
  nowMs: number,
  preCloseBufferMinutes: number = DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES,
): boolean {
  const clock = newYorkClock(nowMs);
  if (clock === null || !TRADING_WEEKDAYS.has(clock.weekday)) return false;
  if (isNyseDateIn(nowMs, NYSE_HOLIDAY_SET)) return false;
  const buffer =
    Number.isFinite(preCloseBufferMinutes) && preCloseBufferMinutes > 0 ? preCloseBufferMinutes : 0;
  const closeMinutes = isNyseDateIn(nowMs, NYSE_EARLY_CLOSE_SET)
    ? US_EQUITY_EARLY_CLOSE_MINUTES
    : US_EQUITY_CLOSE_MINUTES;
  const effectiveCloseMinutes = closeMinutes - buffer;
  return (
    clock.minutesSinceMidnight >= US_EQUITY_OPEN_MINUTES &&
    clock.minutesSinceMidnight < effectiveCloseMinutes
  );
}

export interface RwaMarketHoursGateInput {
  readonly nowMs: number;
  readonly tokenXMint: string;
  readonly tokenYMint: string;
  readonly rwaMints: Iterable<string>;
  readonly enabled: boolean;
  readonly preCloseBufferMinutes?: number;
  readonly hasOpenPosition?: boolean;
}

export interface RwaMarketHoursGateResult {
  readonly blockEnter: boolean;
  readonly recommendExit: boolean;
  readonly reason: string;
}

function containsMint(rwaMints: Iterable<string>, mint: string): boolean {
  for (const candidate of rwaMints) {
    if (candidate === mint) return true;
  }
  return false;
}

/**
 * Pool-level RWA market-hours verdict.
 *
 * - Disabled switch or a pool with no configured RWA mint is fully inert.
 * - While the US equity session is open (after the pre-close buffer): allow
 *   ENTER and keep open positions (`blockEnter: false`, `recommendExit: false`).
 * - While closed (weekend, off-hours, or inside the pre-close buffer): block
 *   new ENTER and recommend EXIT when a position is open, so the LP is not
 *   left quoting into the reopening gap.
 */
export function evaluateRwaMarketHoursGate(
  input: RwaMarketHoursGateInput,
): RwaMarketHoursGateResult {
  if (input.enabled !== true) {
    return { blockEnter: false, recommendExit: false, reason: "guard_disabled" };
  }
  const poolIsRwa =
    containsMint(input.rwaMints, input.tokenXMint) ||
    containsMint(input.rwaMints, input.tokenYMint);
  if (!poolIsRwa) {
    return { blockEnter: false, recommendExit: false, reason: "not_rwa_pool" };
  }
  const open = isUsEquityMarketOpen(
    input.nowMs,
    input.preCloseBufferMinutes ?? DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES,
  );
  if (open) {
    return { blockEnter: false, recommendExit: false, reason: "us_equity_market_open" };
  }
  return {
    blockEnter: true,
    recommendExit: input.hasOpenPosition === true,
    reason: "us_equity_market_closed",
  };
}
