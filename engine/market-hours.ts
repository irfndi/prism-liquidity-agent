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

const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** Day of week (0=Sunday..6=Saturday, Sakamoto) for a proleptic Gregorian date. */
function dayOfWeek(year: number, month: number, day: number): number {
  const offsets = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
  const shiftedYear = month < 3 ? year - 1 : year;
  return (
    (shiftedYear +
      Math.floor(shiftedYear / 4) -
      Math.floor(shiftedYear / 100) +
      Math.floor(shiftedYear / 400) +
      (offsets[month - 1] ?? 0) +
      day) %
    7
  );
}

function shiftDate(date: CalendarDate, days: number): CalendarDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day) + days * MS_PER_DAY);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function nthWeekdayOfMonth(
  year: number,
  month: number,
  weekday: number,
  occurrence: number,
): CalendarDate {
  const firstDow = dayOfWeek(year, month, 1);
  return {
    year,
    month,
    day: 1 + ((weekday - firstDow + 7) % 7) + (occurrence - 1) * 7,
  };
}

function lastWeekdayOfMonth(year: number, month: number, weekday: number): CalendarDate {
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    year,
    month,
    day: lastDay - ((dayOfWeek(year, month, lastDay) - weekday + 7) % 7),
  };
}

/** Gregorian Easter Sunday (Meeus/Jones/Butcher). */
function easterSunday(year: number): CalendarDate {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { year, month, day };
}

function nyseDateKey(year: number, month: number, day: number): string {
  return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day
    .toString()
    .padStart(2, "0")}`;
}

/**
 * Add a fixed-date holiday with NYSE weekend observance: a Sunday closure
 * moves to the following Monday; a Saturday closure moves to the preceding
 * Friday unless the holiday is New Year's Day (`"none"` — NYSE does not close
 * on Dec 31 when Jan 1 falls on a Saturday).
 */
function pushObservedFixed(
  keys: string[],
  date: CalendarDate,
  saturdayRule: "friday" | "none",
): void {
  const weekday = dayOfWeek(date.year, date.month, date.day);
  if (weekday === 0) {
    const observed = shiftDate(date, 1);
    keys.push(nyseDateKey(observed.year, observed.month, observed.day));
    return;
  }
  if (weekday === 6) {
    if (saturdayRule === "friday") {
      const observed = shiftDate(date, -1);
      keys.push(nyseDateKey(observed.year, observed.month, observed.day));
    }
    return;
  }
  keys.push(nyseDateKey(date.year, date.month, date.day));
}

/**
 * NYSE full-day closures for ANY year, computed from the exchange's recurring
 * rules: fixed-date holidays with weekend observance, nth-Monday holidays,
 * Good Friday (Gregorian Easter minus two days), Memorial Day (last Monday in
 * May), Labor Day, and Thanksgiving. Juneteenth is included from 2022 (the
 * first year NYSE observed it).
 *
 * Ad-hoc closures (national days of mourning, weather) are not derivable from
 * a calendar; an operator can still stop the engine manually. The opt-in RWA
 * guard is fail-safe away from those except during a session the exchange
 * unexpectedly closes.
 */
export function nyseHolidayKeysForYear(year: number): ReadonlyArray<string> {
  const keys: string[] = [];
  pushObservedFixed(keys, { year, month: 1, day: 1 }, "none"); // New Year's Day
  const mlk = nthWeekdayOfMonth(year, 1, 1, 3);
  keys.push(nyseDateKey(mlk.year, mlk.month, mlk.day)); // MLK Day (3rd Mon)
  const presidents = nthWeekdayOfMonth(year, 2, 1, 3);
  keys.push(nyseDateKey(presidents.year, presidents.month, presidents.day)); // Presidents' Day
  const goodFriday = shiftDate(easterSunday(year), -2);
  keys.push(nyseDateKey(goodFriday.year, goodFriday.month, goodFriday.day));
  const memorial = lastWeekdayOfMonth(year, 5, 1);
  keys.push(nyseDateKey(memorial.year, memorial.month, memorial.day));
  if (year >= 2022) pushObservedFixed(keys, { year, month: 6, day: 19 }, "friday"); // Juneteenth
  pushObservedFixed(keys, { year, month: 7, day: 4 }, "friday"); // Independence Day
  const labor = nthWeekdayOfMonth(year, 9, 1, 1);
  keys.push(nyseDateKey(labor.year, labor.month, labor.day));
  const thanksgiving = nthWeekdayOfMonth(year, 11, 4, 4);
  keys.push(nyseDateKey(thanksgiving.year, thanksgiving.month, thanksgiving.day));
  pushObservedFixed(keys, { year, month: 12, day: 25 }, "friday"); // Christmas
  return keys.sort();
}

/**
 * NYSE 13:00 ET early-close sessions for ANY year:
 * - the Friday after Thanksgiving (always);
 * - July 3 when Independence Day falls Tue-Fri (a Saturday Jul 4 observes
 *   Friday Jul 3 as a FULL closure instead, and a Sunday Jul 4 observes the
 *   following Monday);
 * - Christmas Eve when Christmas falls Tue-Fri (a Saturday Christmas observes
 *   Friday Dec 24 as a FULL closure instead).
 */
export function nyseEarlyCloseKeysForYear(year: number): ReadonlyArray<string> {
  const keys: string[] = [];
  const thanksgiving = nthWeekdayOfMonth(year, 11, 4, 4);
  const blackFriday = shiftDate(thanksgiving, 1);
  keys.push(nyseDateKey(blackFriday.year, blackFriday.month, blackFriday.day));
  const july4Weekday = dayOfWeek(year, 7, 4);
  if (july4Weekday >= 2 && july4Weekday <= 5) {
    keys.push(nyseDateKey(year, 7, 3));
  }
  const christmasWeekday = dayOfWeek(year, 12, 25);
  if (christmasWeekday >= 2 && christmasWeekday <= 5) {
    keys.push(nyseDateKey(year, 12, 24));
  }
  return keys.sort();
}

function isNyseDateIn(nowMs: number, kind: "holiday" | "early-close"): boolean {
  const clock = newYorkClock(nowMs);
  if (clock === null) return false;
  const keys =
    kind === "holiday" ? nyseHolidayKeysForYear(clock.year) : nyseEarlyCloseKeysForYear(clock.year);
  return keys.includes(nyseDateKey(clock.year, clock.month, clock.day));
}

/** True when the America/New_York calendar date is an NYSE full-day holiday. */
export function isNyseMarketHoliday(nowMs: number): boolean {
  return isNyseDateIn(nowMs, "holiday");
}

/** True when the America/New_York calendar date is an NYSE 13:00 ET early close. */
export function isNyseEarlyClose(nowMs: number): boolean {
  return isNyseDateIn(nowMs, "early-close");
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
  if (isNyseDateIn(nowMs, "holiday")) return false;
  const buffer =
    Number.isFinite(preCloseBufferMinutes) && preCloseBufferMinutes > 0 ? preCloseBufferMinutes : 0;
  const closeMinutes = isNyseDateIn(nowMs, "early-close")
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

function hasAnyRwaMint(rwaMints: Iterable<string> | undefined): boolean {
  if (rwaMints === undefined) return false;
  for (const mint of rwaMints) {
    if (mint.trim().length > 0) return true;
  }
  return false;
}

/**
 * Actionable startup/config warning for the inert configuration: the guard
 * switch is on but no RWA mint is curated, so `evaluateRwaMarketHoursGate`
 * treats every pool as non-RWA. Tokenized-equity classification is operator-
 * curated — this helper never invents default RWA mints — so the warning
 * names the empty list and the remediation instead of silently doing nothing.
 */
export function rwaMarketHoursGuardInertWarning(input: {
  readonly enabled?: boolean;
  readonly rwaMints?: Iterable<string>;
}): string | null {
  if (input.enabled !== true) return null;
  if (hasAnyRwaMint(input.rwaMints)) return null;
  return (
    "RWA_MARKET_HOURS_GUARD_ENABLED=true but RWA_MINTS is empty — the US-equity " +
    "market-hours guard is inert (no pool is classified as RWA). Set RWA_MINTS to " +
    "comma-separated tokenized-equity mint addresses to activate it; no default RWA " +
    "mints are assumed because tokenized-equity classification is operator-curated."
  );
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
