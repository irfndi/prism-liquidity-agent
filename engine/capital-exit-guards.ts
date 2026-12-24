// Integer-exact capital-protection exit guards: the position stop-loss (F2,
// docs/money-float-audit.md) and the equity trailing drawdown (F3).
//
// Both decisions compare a ratio of two USD readings against a configured
// fraction. Each reading is quantized once at the guard boundary into integer
// USD in 1e-12-USD units and the threshold into integer basis points, so the
// comparison itself is exact BigInt cross-multiplication with no division.
// The float form is kept at the call sites for display only.

/** Fixed-point USD scale: 1e-12 USD units (same scale as the settlement guard). */
const USD_FIXED_SCALE = 1_000_000_000_000n;
const BPS_SCALE = 10_000n;

/** Integer USD in 1e-12-USD units; null when the reading is not finite. */
export function usdFixed(usd: number): bigint | null {
  if (!Number.isFinite(usd)) return null;
  const negative = usd < 0;
  const abs = Math.abs(usd);
  const whole = Math.floor(abs);
  const fraction = abs - whole;
  const fixed = BigInt(whole) * USD_FIXED_SCALE + BigInt(Math.round(fraction * 1e12));
  return negative ? -fixed : fixed;
}

/** Configured fraction (0.15 = 15%) as integer basis points, rounded at the boundary. */
export function pctToBps(pct: number): bigint | null {
  if (!Number.isFinite(pct)) return null;
  return BigInt(Math.round(pct * 10_000));
}

/**
 * Quantized operands of the stop-loss guard (`checkStopLossGate` in
 * engine/risk-service.ts). Every leg is null when the guard is blind: a
 * missing/non-positive deposit short-circuits before the comparison.
 */
export interface StopLossFixedLegs {
  readonly depositedFixed: bigint | null;
  readonly currentFixed: bigint | null;
  readonly stopBps: bigint | null;
}

export function stopLossFixedLegs(input: {
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
  readonly stopLossPct: number;
}): StopLossFixedLegs {
  if (!(input.depositedUsd > 0) || !Number.isFinite(input.depositedUsd)) {
    return { depositedFixed: null, currentFixed: null, stopBps: null };
  }
  return {
    depositedFixed: usdFixed(input.depositedUsd),
    currentFixed: usdFixed(input.currentValueUsd),
    stopBps: pctToBps(input.stopLossPct),
  };
}

/**
 * Position stop-loss: loss `(deposited − current) / deposited` strictly
 * exceeds `stopLossPct`. The integer inequality is
 * `(deposited − current) × 10000 > stopBps × deposited` in 1e-12-USD units.
 * A missing/non-positive deposit, a non-finite reading, or a deposit below
 * half a fixed unit never fires (the guard is blind there).
 */
export function stopLossBreached(input: {
  readonly currentValueUsd: number;
  readonly depositedUsd: number;
  readonly stopLossPct: number;
}): boolean {
  const { depositedFixed, currentFixed, stopBps } = stopLossFixedLegs(input);
  if (depositedFixed === null || depositedFixed <= 0n) return false;
  if (currentFixed === null || stopBps === null) return false;
  return (depositedFixed - currentFixed) * BPS_SCALE > stopBps * depositedFixed;
}

/**
 * Quantized operands of the equity trailing-drawdown guard
 * (`computeTrailingDrawdown` + trailing-stop EXIT in
 * engine/cycle/live-exit-evaluation.ts and replay in
 * engine/cycle/evaluate-pool.ts). An absent peak falls back to the deposit,
 * matching `computeTrailingDrawdown`; a non-positive peak quantizes to zero and
 * the guard is blind.
 */
export interface TrailingDrawdownFixedLegs {
  readonly highestFixed: bigint | null;
  readonly valueFixed: bigint | null;
  readonly thresholdBps: bigint | null;
}

export function trailingDrawdownFixedLegs(input: {
  readonly currentValueUsd: number;
  readonly highestValueUsd: number | null | undefined;
  readonly depositedUsd: number;
  readonly trailingStopPct: number;
}): TrailingDrawdownFixedLegs {
  const highest = input.highestValueUsd ?? input.depositedUsd;
  const thresholdBps = pctToBps(input.trailingStopPct);
  if (thresholdBps === null || !Number.isFinite(highest)) {
    return { highestFixed: null, valueFixed: null, thresholdBps: null };
  }
  const highestFixed = usdFixed(highest);
  if (highestFixed === null || highestFixed <= 0n) {
    return { highestFixed: 0n, valueFixed: 0n, thresholdBps };
  }
  return {
    highestFixed,
    valueFixed: usdFixed(input.currentValueUsd),
    thresholdBps,
  };
}

/**
 * Equity trailing stop: drawdown `(highest − value) / highest` strictly
 * exceeds `trailingStopPct`. The integer inequality is
 * `(highest − value) × 10000 > thresholdBps × highest` in 1e-12-USD units.
 * A non-positive peak reads drawdown 0 (matching `computeTrailingDrawdown`),
 * and a non-finite reading never fires.
 */
export function trailingDrawdownBreached(input: {
  readonly currentValueUsd: number;
  readonly highestValueUsd: number | null | undefined;
  readonly depositedUsd: number;
  readonly trailingStopPct: number;
}): boolean {
  const { highestFixed, valueFixed, thresholdBps } = trailingDrawdownFixedLegs(input);
  if (highestFixed === null || thresholdBps === null) return false;
  if (highestFixed === 0n) return 0 > input.trailingStopPct;
  if (valueFixed === null) return false;
  return (highestFixed - valueFixed) * BPS_SCALE > thresholdBps * highestFixed;
}
