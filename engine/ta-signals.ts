/**
 * @file Bear-market TA signals (Megumi AMA playbook, 2026-12): Bollinger %B,
 * Supertrend direction, Fibonacci-retracement support, and window-ATH
 * proximity from a daily-bar / snapshot-close series. Pure and fail-open —
 * null on cold start or junk, never throws on market data.
 *
 * Two feeds share this assessment: GeckoTerminal daily OHLCV bars (proper
 * H/L/C, ~180d swing + ATH) and, as a fallback, measured-source snapshot
 * closes (H=L=C=close, so true-range degrades to |Δclose| and ATH stays
 * unknown unless the caller vouches for it).
 */

import { minDipOffsetBins } from "./entry-range-guard.js";
import { computeBollingerPercentB } from "./ta-exhaustion.js";

export const SUPER_TREND_PERIOD = 10;
export const SUPER_TREND_MULTIPLIER = 3;
/** Closes/bars needed before any signal votes (BB20 + Supertrend10 warmup + slack). */
export const TA_SIGNAL_MIN_POINTS = 25;
/** Price within this fraction above a Fib level counts as "at support". */
export const TA_SUPPORT_TOLERANCE_PCT = 0.02;
/** ATH proximity at/above which auto shape flips to bid-ask (ATH flipping). */
export const TA_ATH_BIDASK_PROXIMITY = 0.95;

export const FIB_RETRACEMENTS: ReadonlyArray<number> = [0.382, 0.5, 0.618, 0.786];

export type SupertrendDirection = "up" | "down";

export interface TaSignal {
  /** Bollinger %B of the last close (0=lower band, 1=upper band). */
  readonly percentB: number;
  readonly supertrendDirection: SupertrendDirection;
  /** Nearest Fib retracement level at/below current price; null when broken. */
  readonly supportPrice: number | null;
  /** Current price below the deepest (0.786) Fib level. */
  readonly brokenSupport: boolean;
  /** Price holding at support: within tolerance above a Fib level, or pinned at/below the lower Bollinger band without breaking support. */
  readonly atSupport: boolean;
  /** currentPrice / ATH capped at 1; null when ATH is unknown. */
  readonly athProximity: number | null;
  /** Exhaustion top: %B ≥ 1 with Supertrend flipped down. */
  readonly extendedTop: boolean;
}

function allFinite(values: ReadonlyArray<number>): boolean {
  return values.every((v) => Number.isFinite(v));
}

interface ResolvedBars {
  readonly highs: readonly number[];
  readonly lows: readonly number[];
}

/** Closes-only degrades to H=L=C; explicit H/L must match length and be finite. */
function resolveSupertrendBars(
  closes: readonly number[],
  highs?: readonly number[],
  lows?: readonly number[],
): ResolvedBars | null {
  if (closes.length < SUPER_TREND_PERIOD + 1) return null;
  if (!allFinite(closes)) return null;
  if (highs === undefined || lows === undefined) return { highs: closes, lows: closes };
  if (highs.length !== closes.length || lows.length !== closes.length) return null;
  if (!allFinite(highs) || !allFinite(lows)) return null;
  return { highs, lows };
}

function trueRanges(closes: readonly number[], bars: ResolvedBars): readonly number[] {
  return closes.map((_, i) => {
    const high = bars.highs[i]!;
    const low = bars.lows[i]!;
    if (i === 0) return high - low;
    const prevClose = closes[i - 1]!;
    return Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  });
}

/** Wilder ATR series; entry k aligns to bar `period - 1 + k`. */
function wilderAtrSeries(trs: readonly number[], period: number): readonly number[] {
  const out: number[] = [];
  let atr = 0;
  for (let i = 0; i < period; i++) atr += trs[i]!;
  atr /= period;
  out.push(atr);
  for (let i = period; i < trs.length; i++) {
    atr = (atr * (period - 1) + trs[i]!) / period;
    out.push(atr);
  }
  return out;
}

function ratchetSupertrendBands(
  prevUpper: number,
  prevLower: number,
  prevClose: number,
  basicUpper: number,
  basicLower: number,
) {
  return {
    finalUpper: basicUpper < prevUpper || prevClose > prevUpper ? basicUpper : prevUpper,
    finalLower: basicLower > prevLower || prevClose < prevLower ? basicLower : prevLower,
  };
}

export interface SupertrendState {
  readonly direction: SupertrendDirection;
  /** Active supertrend line: lower band when up (support), upper when down (resistance). */
  readonly value: number;
}

/**
 * Supertrend direction + active line at the last bar (Wilder ATR, ratcheting
 * bands). Highs/lows optional: with closes only, H=L=C and TR degrades to
 * |Δclose|. Null below warmup or on junk/mismatched lengths.
 */
export function computeSupertrendState(
  closes: readonly number[],
  highs?: readonly number[],
  lows?: readonly number[],
): SupertrendState | null {
  const bars = resolveSupertrendBars(closes, highs, lows);
  if (bars === null) return null;
  const period = SUPER_TREND_PERIOD;
  const atrs = wilderAtrSeries(trueRanges(closes, bars), period);
  let finalUpper = Number.POSITIVE_INFINITY;
  let finalLower = Number.NEGATIVE_INFINITY;
  let direction: SupertrendDirection =
    closes[period - 1]! >= (bars.highs[period - 1]! + bars.lows[period - 1]!) / 2 ? "up" : "down";
  for (let i = period; i < closes.length; i++) {
    const atr = atrs[i - (period - 1)]!;
    const mid = (bars.highs[i]! + bars.lows[i]!) / 2;
    const basicUpper = mid + SUPER_TREND_MULTIPLIER * atr;
    const basicLower = mid - SUPER_TREND_MULTIPLIER * atr;
    if (i === period) {
      finalUpper = basicUpper;
      finalLower = basicLower;
    } else {
      const ratcheted = ratchetSupertrendBands(
        finalUpper,
        finalLower,
        closes[i - 1]!,
        basicUpper,
        basicLower,
      );
      finalUpper = ratcheted.finalUpper;
      finalLower = ratcheted.finalLower;
    }
    const close = closes[i]!;
    if (close > finalUpper) direction = "up";
    else if (close < finalLower) direction = "down";
    // Inside the ratcheted bands: carry the prior direction.
  }
  const value = direction === "up" ? finalLower : finalUpper;
  if (!Number.isFinite(value)) return null;
  return { direction, value };
}

/**
 * Supertrend direction at the last bar (Wilder ATR, ratcheting bands).
 * Highs/lows optional: with closes only, H=L=C and TR degrades to |Δclose|.
 * Null below warmup or on junk/mismatched lengths.
 */
export function computeSupertrendDirection(
  closes: readonly number[],
  highs?: readonly number[],
  lows?: readonly number[],
): SupertrendDirection | null {
  return computeSupertrendState(closes, highs, lows)?.direction ?? null;
}

/**
 * Nearest Fibonacci retracement support at/below `current`: levels measured
 * down from the swing high (`high − (high−low)·r`). Null when price is below
 * the deepest level (0.786) or the swing is degenerate/junk.
 */
export function fibonacciSupportPrice(
  swingHigh: number,
  swingLow: number,
  current: number,
): number | null {
  if (!Number.isFinite(swingHigh) || !Number.isFinite(swingLow) || !Number.isFinite(current)) {
    return null;
  }
  if (!(swingHigh > swingLow) || swingLow <= 0) return null;
  let support: number | null = null;
  for (const r of FIB_RETRACEMENTS) {
    const level = swingHigh - (swingHigh - swingLow) * r;
    if (level <= current && (support === null || level > support)) support = level;
  }
  return support;
}

export interface TaSignalInput {
  readonly closes: readonly number[];
  readonly highs?: readonly number[] | undefined;
  readonly lows?: readonly number[] | undefined;
  /** All-time-high price source value; only trusted when `athKnown`. */
  readonly ath?: number | null | undefined;
  readonly athKnown?: boolean | undefined;
}

function swingExtremes(
  closes: readonly number[],
  highs?: readonly number[],
  lows?: readonly number[],
): { readonly high: number; readonly low: number } | null {
  const high = Math.max(...(highs ?? closes));
  const low = Math.min(...(lows ?? closes));
  if (!Number.isFinite(high) || !Number.isFinite(low) || !(high > low)) return null;
  return { high, low };
}

function isAtFibSupport(current: number, supportPrice: number | null): boolean {
  return (
    supportPrice !== null &&
    current >= supportPrice &&
    current / supportPrice - 1 <= TA_SUPPORT_TOLERANCE_PCT
  );
}

function athProximityOf(
  current: number,
  ath: number | null | undefined,
  athKnown: boolean | undefined,
): number | null {
  if (athKnown !== true || ath == null || !Number.isFinite(ath) || ath <= 0) return null;
  return Math.min(1, current / ath);
}

/** Full read; null below `TA_SIGNAL_MIN_POINTS` or on junk (fail-open). */
export function assessTaSignal(input: TaSignalInput): TaSignal | null {
  const { closes, highs, lows } = input;
  if (closes.length < TA_SIGNAL_MIN_POINTS) return null;
  if (!allFinite(closes)) return null;
  const percentB = computeBollingerPercentB(closes);
  const direction = computeSupertrendDirection(closes, highs, lows);
  const swing = swingExtremes(closes, highs, lows);
  if (percentB === null || direction === null || swing === null) return null;
  const current = closes[closes.length - 1]!;
  const deepest = swing.high - (swing.high - swing.low) * 0.786;
  const brokenSupport = current < deepest;
  const supportPrice = fibonacciSupportPrice(swing.high, swing.low, current);
  const atSupport = !brokenSupport && (isAtFibSupport(current, supportPrice) || percentB <= 0);
  return {
    percentB,
    supertrendDirection: direction,
    supportPrice,
    brokenSupport,
    atSupport,
    athProximity: athProximityOf(current, input.ath, input.athKnown),
    extendedTop: percentB >= 1 && direction === "down",
  };
}

/**
 * ENTER damper — Lean `ta_enter_blocked` twin. Blocks only a known
 * extended top or broken support; disabled/unknown/calm pass (fail-open).
 */
export function isTaEnterBlocked(enabled: boolean, signal: TaSignal | null): boolean {
  return enabled && signal !== null && (signal.extendedTop || signal.brokenSupport);
}

/**
 * Profit-lock: an extended top only closes a position that is in profit —
 * an underwater position stays with the loss-side rules (never a forced
 * loss close on TA alone).
 */
export function isTaProfitLock(signal: TaSignal | null, netPnlUsd: number): boolean {
  return signal !== null && signal.extendedTop && Number.isFinite(netPnlUsd) && netPnlUsd > 0;
}

export interface TaEntryDipConfig {
  readonly limitProxyEnabled: boolean;
  /** Dip below market for the low-volume limit proxy (fraction, e.g. 0.03). */
  readonly limitDipPct: number;
  /** Turnover (volume24h/tvl) below which the proxy replaces a two-sided entry. */
  readonly maxTurnover: number;
}

export interface TaEntryDip {
  readonly dipOffsetBins: number;
  /** Forced single-sided leg: the below-market limit proxy deposits quote Y. */
  readonly singleSided: "x" | "y" | null;
  readonly kind: "limit-proxy" | "support-spot";
}

/** Bins to move price down by fraction `f` (0<f<1); mirrors dipOffsetBinsForPct. */
function binsForPriceDrop(binStep: number, f: number): number {
  const step = 1 + binStep / 10_000;
  return Math.round(Math.log(1 - f) / Math.log(step));
}

function limitProxyDip(args: {
  readonly turnover: number | null;
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly config: TaEntryDipConfig;
}): TaEntryDip | null {
  const { turnover, binStep, halfWidthBins, config } = args;
  if (!config.limitProxyEnabled) return null;
  if (turnover === null || !Number.isFinite(turnover) || turnover < 0) return null;
  if (turnover >= config.maxTurnover) return null;
  if (!(config.limitDipPct > 0 && config.limitDipPct < 1)) return null;
  // Wholly below the active bin AND one empty bin clear of it: a below-market
  // band in DLMM needs the quote leg (Y); depositing X into bins below the
  // active bin allocates zero liquidity on-chain (2026-12-15 zero-fill field
  // incident), and a band flush against the active bin is refused by
  // `entry-range-guard` for want of an empty-bin margin.
  return {
    dipOffsetBins: Math.min(
      binsForPriceDrop(binStep, config.limitDipPct),
      minDipOffsetBins(halfWidthBins),
    ),
    singleSided: "y",
    kind: "limit-proxy",
  };
}

function supportSpotDip(
  supportPrice: number,
  currentPrice: number,
  binStep: number,
  halfWidthBins: number,
): TaEntryDip | null {
  const dropFrac = 1 - supportPrice / currentPrice;
  if (!(dropFrac > 0) || dropFrac >= 1) return null;
  const bound = Math.max(0, halfWidthBins - 2);
  const dip = -Math.min(Math.abs(Math.round(binsForPriceDrop(binStep, dropFrac) / 2)), bound);
  return dip === 0 ? null : { dipOffsetBins: dip, singleSided: null, kind: "support-spot" };
}

/**
 * Entry anchoring at support. Low turnover → limit proxy: range wholly below
 * market funded single-sided in Y (quote; fills on a dip, earns fees instead
 * of paying swap fees; NOT a W14 limit order). Normal turnover → two-sided
 * spot range shifted halfway toward support, still overlapping the active bin.
 */
export function resolveTaEntryDip(args: {
  readonly signal: TaSignal;
  readonly currentPrice: number;
  readonly turnover: number | null;
  readonly binStep: number;
  readonly halfWidthBins: number;
  readonly config: TaEntryDipConfig;
}): TaEntryDip | null {
  const { signal, currentPrice, binStep, halfWidthBins } = args;
  if (!signal.atSupport || signal.supportPrice === null) return null;
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return null;
  if (!Number.isFinite(binStep) || binStep <= 0) return null;
  if (!Number.isInteger(halfWidthBins) || halfWidthBins < 1) return null;
  return (
    limitProxyDip(args) ?? supportSpotDip(signal.supportPrice, currentPrice, binStep, halfWidthBins)
  );
}
