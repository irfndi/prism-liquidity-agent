/**
 * TA-exhaustion EXIT (thirteenth-wave spec): automate the profitable manual
 * rule — RSI(2) > 90 with Bollinger-upper / MACD-green confluence — instead
 * of a fixed 15% TP.
 *
 * Data source: `pool_snapshots.currentPrice` history as chronological closes
 * (oldest-first). Call-site order (NOT wired here): evaluate AFTER the
 * TP-ladder branch (`evaluateTpTargetExit`, program.ts:10326) and BEFORE
 * loss-side exits, so exhaustion locks profits before capital protection.
 *
 * The confluence is price-only (#237): it never reads the position's cost
 * basis by itself, and on live paper runs it fired on positions that were
 * already net-negative. The exit is therefore profit-only: the caller supplies
 * the projected realized P&L (mark value + claimed fees − cost basis − modeled
 * close costs), and the TA path votes only when that projection is KNOWN and
 * non-negative. Losses and unknown projections are suppressed — loss-side
 * capital protection (stops, loss caps, drawdowns) owns losing positions.
 * Pool fee/IL is not an alternative permission to crystallize a loss.
 *
 * Cold start: every entry point returns null below
 * `TA_EXHAUSTION_MIN_POINTS` (fail-open no-vote, like drift). Parameters are
 * textbook defaults — BB(20, 2), MACD(12, 26, 9); the 35-point floor is the
 * MACD binding constraint (26 slow + 9 signal values yield current +
 * previous histogram). Strict comparisons throughout: RSI == 90 holds,
 * close == upper holds, histogram == 0 is not green.
 */

import { liveCloseCostsUsd, paperCloseCostsUsd } from "./fee-capture.js";

/** Minimum closes for a vote: MACD(12,26,9) current + previous histogram. */
export const TA_EXHAUSTION_MIN_POINTS = 35;
/** Wilder RSI period. */
const TA_RSI_PERIOD = 2;
/** Overbought trip line (strict >). */
const TA_RSI_OVERBOUGHT = 90;
/** Bollinger SMA window. */
const TA_BB_PERIOD = 20;
/** Bollinger band width in population stddevs. */
const TA_BB_MULT = 2;
/** MACD fast / slow / signal periods. */
const TA_MACD_FAST_PERIOD = 12;
const TA_MACD_SLOW_PERIOD = 26;
const TA_MACD_SIGNAL_PERIOD = 9;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TaExhaustionPolicy {
  /** Master switch. Default true (the pre-#237 always-on behavior). */
  readonly enabled: boolean;
  /** RSI(2) strict-overbought trip line. Default 90. */
  readonly rsiThreshold: number;
  /** Minimum position age before the exit may fire. 0 disables. Default 0. */
  readonly minHoldMs: number;
  /** Required projected net P&L buffer above modeled close costs, USD.
   *  Default 0 (non-negative). Set positive to require a profit cushion. */
  readonly minNetUsd: number;
  /** Relative minimum projected net P&L floor as a fraction of depositedUsd
   *  (default 0.01 = 1%; 0 disables). The effective floor is
   *  `max(minNetUsd, depositedUsd * minNetPct)` when both are positive. */
  readonly minNetPct: number;
}

/** Defaults: on, RSI > 90, no static hold floor, non-negative net P&L,
 *  and a 1% relative floor so young small positions never harvest micro-wins. */
export const TA_EXHAUSTION_DEFAULT_POLICY: TaExhaustionPolicy = {
  enabled: true,
  rsiThreshold: TA_RSI_OVERBOUGHT,
  minHoldMs: 0,
  minNetUsd: 0,
  minNetPct: 0.01,
};

/**
 * Merge partial (config-derived) overrides into the defaults. Non-finite or
 * absent numbers fall back to the documented default; booleans fall back too.
 */
export function resolveTaExhaustionPolicy(overrides: {
  readonly enabled?: boolean | undefined;
  readonly rsiThreshold?: number | undefined;
  readonly minHoldMs?: number | undefined;
  readonly minNetUsd?: number | undefined;
  readonly minNetPct?: number | undefined;
}): TaExhaustionPolicy {
  const defaults = TA_EXHAUSTION_DEFAULT_POLICY;
  return {
    enabled: overrides.enabled ?? defaults.enabled,
    rsiThreshold: finiteOr(overrides.rsiThreshold, defaults.rsiThreshold),
    minHoldMs: Math.max(finiteOr(overrides.minHoldMs, defaults.minHoldMs), 0),
    minNetUsd: Math.max(finiteOr(overrides.minNetUsd, defaults.minNetUsd), 0),
    minNetPct: Math.min(Math.max(finiteOr(overrides.minNetPct, defaults.minNetPct), 0), 0.5),
  };
}

function finiteOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function allFinite(values: readonly number[]): boolean {
  return values.every((v) => Number.isFinite(v));
}

/** Wilder RSI over the full series. Null below period + 1 closes or on junk. */
export function computeRsi2(closes: readonly number[]): number | null {
  const period = TA_RSI_PERIOD;
  if (closes.length < period + 1 || !allFinite(closes)) return null;
  const seed = seedAverages(closes, period);
  const { avgGain, avgLoss } = smoothAverages(closes, period, seed.avgGain, seed.avgLoss);
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  if (avgGain === 0) return 0;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

interface RsiAverages {
  readonly avgGain: number;
  readonly avgLoss: number;
}
function seedAverages(closes: readonly number[], period: number): RsiAverages {
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    if (diff > 0) gainSum += diff;
    else lossSum -= diff;
  }
  return { avgGain: gainSum / period, avgLoss: lossSum / period };
}

function smoothAverages(
  closes: readonly number[],
  period: number,
  avgGain: number,
  avgLoss: number,
): RsiAverages {
  let g = avgGain;
  let l = avgLoss;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    g = (g * (period - 1) + (diff > 0 ? diff : 0)) / period;
    l = (l * (period - 1) + (diff < 0 ? -diff : 0)) / period;
  }
  return { avgGain: g, avgLoss: l };
}

interface BollingerBands {
  readonly middle: number;
  readonly upper: number;
  readonly lower: number;
}

function bollingerBands(closes: readonly number[]): BollingerBands | null {
  const n = TA_BB_PERIOD;
  if (closes.length < n) return null;
  const window = closes.slice(-n);
  if (!allFinite(window)) return null;
  let sum = 0;
  for (const v of window) sum += v;
  const middle = sum / n;
  let sq = 0;
  for (const v of window) sq += (v - middle) * (v - middle);
  const sd = Math.sqrt(sq / n);
  return { middle, upper: middle + TA_BB_MULT * sd, lower: middle - TA_BB_MULT * sd };
}

/** Upper band over the trailing BB window. Null below 20 closes or on junk. */
export function computeBollingerUpper(closes: readonly number[]): number | null {
  return bollingerBands(closes)?.upper ?? null;
}

/**
 * Bollinger %B of the last close: (close − lower) / (upper − lower).
 * 0.5 on a zero-width (flat) band. Null below 20 closes or on junk.
 */
export function computeBollingerPercentB(closes: readonly number[]): number | null {
  const bands = bollingerBands(closes);
  const close = closes[closes.length - 1];
  if (bands === null || close === undefined || !Number.isFinite(close)) return null;
  const width = bands.upper - bands.lower;
  if (width === 0) return 0.5;
  return (close - bands.lower) / width;
}

/** EMA series seeded with the SMA of the first `period` values. */
function emaSeries(values: readonly number[], period: number): number[] {
  let ema = 0;
  for (let i = 0; i < period; i++) ema += values[i]!;
  ema /= period;
  const out = [ema];
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    ema += k * (values[i]! - ema);
    out.push(ema);
  }
  return out;
}

/**
 * MACD histogram (macd − signal) current + previous. "First green" is
 * current > 0 with previous <= 0. Null below 35 closes or on junk.
 */
export function computeMacdHistogram(closes: readonly number[]): {
  readonly current: number;
  readonly previous: number;
} | null {
  if (closes.length < TA_MACD_SLOW_PERIOD + TA_MACD_SIGNAL_PERIOD || !allFinite(closes)) {
    return null;
  }
  const fast = emaSeries(closes, TA_MACD_FAST_PERIOD);
  const slow = emaSeries(closes, TA_MACD_SLOW_PERIOD);
  const offset = TA_MACD_SLOW_PERIOD - TA_MACD_FAST_PERIOD;
  const macd: number[] = slow.map((s, i) => fast[i + offset]! - s);
  const signal = emaSeries(macd, TA_MACD_SIGNAL_PERIOD);
  const hist: number[] = signal.map((s, i) => macd[i + TA_MACD_SIGNAL_PERIOD - 1]! - s);
  // The length guard above guarantees >= 2 histogram points (n >= 35).
  return { current: hist[hist.length - 1]!, previous: hist[hist.length - 2]! };
}

/** Indicator snapshot behind one EXIT vote. */
export interface TaExhaustionSignals {
  readonly rsi2: number;
  readonly rsiThreshold: number;
  readonly rsiOverbought: boolean;
  readonly percentB: number;
  readonly aboveBbUpper: boolean;
  readonly histogram: number;
  readonly previousHistogram: number;
  readonly macdFirstGreen: boolean;
}

/**
 * Full indicator read. Null below `TA_EXHAUSTION_MIN_POINTS` (fail-open
 * no-vote) or on junk — never throws on market data. `rsiThreshold` defaults
 * to the textbook 90; a non-finite override falls back to it.
 */
export function taExhaustionSignals(
  closes: readonly number[],
  rsiThreshold: number = TA_RSI_OVERBOUGHT,
): TaExhaustionSignals | null {
  if (closes.length < TA_EXHAUSTION_MIN_POINTS) return null;
  const threshold = resolveRsiThreshold(rsiThreshold);
  const rsi2 = computeRsi2(closes);
  const percentB = computeBollingerPercentB(closes);
  const upper = computeBollingerUpper(closes);
  const macd = computeMacdHistogram(closes);
  // The minimum-points guard guarantees a defined close, and the %B guard
  // above already rejects a non-finite last close.
  const close = closes[closes.length - 1]!;
  if (rsi2 === null || percentB === null || upper === null || macd === null) return null;
  return {
    rsi2,
    rsiThreshold: threshold,
    rsiOverbought: rsi2 > threshold,
    percentB,
    aboveBbUpper: close > upper,
    histogram: macd.current,
    previousHistogram: macd.previous,
    macdFirstGreen: macd.current > 0 && macd.previous <= 0,
  };
}

function resolveRsiThreshold(value: number): number {
  return Number.isFinite(value) ? value : TA_RSI_OVERBOUGHT;
}

/** TA reasoning label: 0 unknown, 1 losing, 2 profit-exhaustion. */
export type TaExhaustionLabel = 0 | 1 | 2;

export interface TaExhaustionNetPnlInput {
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  /** Live pending swap fees (feeX/feeY) the close withdrawal will sweep.
   *  NaN when unreadable — the whole projection becomes unknown. */
  readonly pendingFeesUsd?: number | undefined;
  /** Live pending LM farm rewards the close sweeps. NaN when unreadable. */
  readonly pendingRewardsUsd?: number | undefined;
  /** Prior paper rebalance costs the settlement debits from realized P&L. */
  readonly rebalanceCostsUsd?: number | undefined;
  /** False when the caller's mark is a fallback (live HODL/deposit) rather
   *  than a valuation of what a close would withdraw. Defaults true. */
  readonly markKnown?: boolean | undefined;
  /** False when a live row's entry overhead was never measured: the ledger
   *  books its realized P&L as NULL, so the projection must be unknown too. */
  readonly entryOverheadKnown?: boolean | undefined;
  /** False when a live pool leg charges a Token-2022 transfer fee (or its mint
   *  data is unreadable): the mark/pending readers price GROSS amounts while
   *  the close withdraws the exclude-transfer-fee amounts. Unknown, not a sign. */
  readonly transferFeeKnown?: boolean | undefined;
  readonly ageMs: number;
  /** Paper and live close models debit different real costs. */
  readonly paperTrading: boolean;
  readonly swapCostPct?: number | undefined;
  readonly harvestCostUsd?: number | undefined;
  readonly conversionCostPct?: number | undefined;
  readonly txCostUsd?: number | undefined;
  /**
   * Optional pre-resolved close cost from the same selected model the
   * settlement path will debit (e.g. the paper SOL deep-bid single-exit-leg
   * X-only model). When provided it replaces the generic paper/live close-cost
   * calculation for this projection; undefined preserves generic behavior.
   */
  readonly closeCostsUsd?: number | undefined;
}

/**
 * Host projection of the TA close cash-flow operands: the mark/income/outgo
 * legs plus the provenance flags. The integer accounting (`ta_known`,
 * `ta_income`, `ta_outgo`, `ta_pnl`) is the Blood `exit-ta-guards` family;
 * only the float close-cost model stays host-side.
 */
export interface TaExhaustionProjection {
  readonly markKnown: boolean;
  readonly pendingKnown: boolean;
  readonly overheadKnown: boolean;
  readonly netKnown: boolean;
  readonly markUsd: number;
  readonly feesUsd: number;
  readonly rewardsUsd: number;
  readonly pendingFeesUsd: number;
  readonly pendingRewardsUsd: number;
  readonly depositUsd: number;
  readonly rebalanceUsd: number;
  readonly closeCostsUsd: number;
}

export function taExhaustionProjectionOperands(
  input: TaExhaustionNetPnlInput,
): TaExhaustionProjection {
  const pendingFeesUsd = input.pendingFeesUsd ?? 0;
  const pendingRewardsUsd = input.pendingRewardsUsd ?? 0;
  const ageDays = taAgeDays(input.ageMs);
  const closeCostsUsd =
    input.closeCostsUsd === undefined ? taCloseCostsUsd(input, ageDays) : input.closeCostsUsd;
  return {
    markKnown: input.markKnown !== false,
    pendingKnown: Number.isFinite(pendingFeesUsd) && Number.isFinite(pendingRewardsUsd),
    overheadKnown: input.entryOverheadKnown !== false,
    netKnown: input.transferFeeKnown !== false,
    markUsd: input.currentValueUsd,
    feesUsd: input.cumulativeFeesClaimedUsd,
    rewardsUsd: input.cumulativeRewardsClaimedUsd,
    pendingFeesUsd,
    pendingRewardsUsd,
    depositUsd: input.depositedUsd,
    rebalanceUsd: input.rebalanceCostsUsd ?? 0,
    closeCostsUsd,
  };
}

function taAgeDays(ageMs: number): number {
  const bounded = Number.isFinite(ageMs) ? ageMs : 0;
  return Math.max(bounded, 0) / DAY_MS;
}

function taCloseCostsUsd(input: TaExhaustionNetPnlInput, ageDays: number): number {
  if (input.paperTrading) {
    return paperCloseCostsUsd({
      positionSizeUsd: input.depositedUsd,
      ageDays,
      cumulativeGrossFeesUsd: input.cumulativeFeesClaimedUsd,
      swapCostPct: input.swapCostPct ?? 0.005,
      harvestCostUsd: input.harvestCostUsd ?? 0.01,
      conversionCostPct: input.conversionCostPct ?? 0.05,
      txCostUsd: input.txCostUsd ?? 0.001,
    });
  }
  return liveCloseCostsUsd({
    positionSizeUsd: input.depositedUsd,
    ageDays,
    swapCostPct: input.swapCostPct ?? 0,
    harvestCostUsd: input.harvestCostUsd ?? 0,
    txCostUsd: input.txCostUsd ?? 0,
  });
}

/**
 * Bracket-tagged EXIT reasoning for ledger slicing. The label (0 unknown, 1
 * losing, 2 profit-exhaustion) is the Blood `ta_label` verdict; this function
 * is a host formatting projection only.
 */
export function taExhaustionReasoning(
  signals: TaExhaustionSignals,
  netPnlUsd: number,
  label: TaExhaustionLabel,
): string {
  const leg = signals.aboveBbUpper ? "close above BB-upper" : "first-green MACD histogram";
  const base = `[ta-exhaustion] RSI(2) ${signals.rsi2.toFixed(1)} > ${signals.rsiThreshold} with ${leg} (%B ${signals.percentB.toFixed(2)}, hist ${signals.histogram.toFixed(4)})`;
  if (label === 0 || !Number.isFinite(netPnlUsd)) {
    return `${base} — exhaustion exit (projected P&L unknown), before loss-side gates`;
  }
  if (label === 2) {
    return `${base} — profit-exhaustion (projected +$${netPnlUsd.toFixed(2)} net of modeled close costs), exiting before loss-side gates`;
  }
  return `${base} — exhaustion exit on a losing position (projected -$${Math.abs(netPnlUsd).toFixed(2)} net of modeled close costs), exiting before loss-side gates`;
}

export interface TaExhaustionExitInput {
  readonly poolAddress: string;
  readonly positionId: string;
  readonly closes: readonly number[];
  /** Position age in ms (drives the optional minimum-hold floor). */
  readonly ageMs: number;
  /** Projected realized P&L at close, net of modeled close costs. */
  readonly netPnlUsd: number;
  /** Position cost basis (USD); when present, enables the relative
   *  `minNetPct` profit floor on top of `minNetUsd`. */
  readonly depositedUsd?: number | undefined;
  readonly policy?: TaExhaustionPolicy | undefined;
}
