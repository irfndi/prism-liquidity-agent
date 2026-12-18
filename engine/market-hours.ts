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
export const DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES = 15;
const TRADING_WEEKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

const newYorkFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: NEW_YORK_TIME_ZONE,
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

interface NewYorkClock {
  readonly weekday: string;
  readonly minutesSinceMidnight: number;
}

function newYorkClock(nowMs: number): NewYorkClock | null {
  if (!Number.isFinite(nowMs)) return null;
  const date = new Date(nowMs);
  if (Number.isNaN(date.getTime())) return null;
  let weekday = "";
  let hour = Number.NaN;
  let minute = Number.NaN;
  for (const part of newYorkFormatter.formatToParts(date)) {
    if (part.type === "weekday") weekday = part.value;
    else if (part.type === "hour") hour = Number(part.value);
    else if (part.type === "minute") minute = Number(part.value);
  }
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  // Some ICU builds render midnight as 24 even under h23; normalize it.
  const normalizedHour = hour === 24 ? 0 : hour;
  return { weekday, minutesSinceMidnight: normalizedHour * 60 + minute };
}

/**
 * True when the US equity market is open for LP purposes: Mon-Fri,
 * 09:30 to (16:00 minus `preCloseBufferMinutes`) America/New_York time.
 * DST (EST/EDT) is handled by Intl. A 15-minute default pre-close buffer
 * stops new exposure before the closing auction/off-hours gap risk.
 */
export function isUsEquityMarketOpen(
  nowMs: number,
  preCloseBufferMinutes: number = DEFAULT_RWA_PRE_CLOSE_BUFFER_MINUTES,
): boolean {
  const clock = newYorkClock(nowMs);
  if (clock === null || !TRADING_WEEKDAYS.has(clock.weekday)) return false;
  const buffer =
    Number.isFinite(preCloseBufferMinutes) && preCloseBufferMinutes > 0 ? preCloseBufferMinutes : 0;
  const effectiveCloseMinutes = US_EQUITY_CLOSE_MINUTES - buffer;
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
