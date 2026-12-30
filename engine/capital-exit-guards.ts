// Integer-exact capital-protection exit guard projections: the position
// stop-loss (F2, docs/money-float-audit.md) and the equity trailing drawdown
// (F3). The Blood `capital` kernel is the primary computation
// (`capitalExitRequest` in `engine/blood-entry-kernels.ts`); the decision
// predicates moved to the frozen synchronous replay oracle
// (`scripts/blood/oracle-replay-capital-exit.ts`).
//
// Each reading is quantized once at the guard boundary into integer USD in
// 1e-12-USD units and the threshold into integer basis points for the kernel.

/** Fixed-point USD scale: 1e-12 USD units (same scale as the settlement guard). */
const USD_FIXED_SCALE = 1_000_000_000_000n;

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
 * Quantized operands of the equity trailing-drawdown guard
 * (`computeTrailingDrawdown` + trailing-stop EXIT in
 * engine/cycle/live-exit-evaluation.ts and replay in
 * ops/backtest/replay/evaluate-pool.ts). An absent peak falls back to the deposit,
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
