import { solPriceOrNull } from "./pnl.js";

// ─── SOL-denominated equity and drawdown (pure) ──────────────────────────────
//
// Design: docs/plan/2026-12-15-sol-denominated-drawdown-and-pnl.md
//
// SOL equity is the SAME measured USD equity stock divided by a LIVE SOL
// price. Unknown prices (missing, zero, negative, non-finite, or a price so
// small the converted value overflows) make every SOL figure null — never a
// fabricated conversion. The static SOL_PRICE_USD config fallback is
// deliberately NOT accepted here: a constant denominator makes SOL drawdown
// identically equal to USD drawdown, i.e. a duplicate gate, not a SOL gate.
//
// Every helper is deterministic and takes prices as injectable arguments so
// replay/parity tests can drive identical math with fixture prices.

/**
 * Convert a USD amount to SOL at a live SOL price (USD/SOL).
 * Null when the amount or price is not finite/usable, or the result is not
 * finite (e.g. a subnormal SOL price overflowing the quotient to Infinity).
 */
export function usdToSol(
  valueUsd: number | null | undefined,
  solPriceUsd: number | null | undefined,
): number | null {
  if (valueUsd == null || !Number.isFinite(valueUsd)) return null;
  const price = solPriceOrNull(solPriceUsd);
  if (price === null) return null;
  const sol = valueUsd / price;
  return Number.isFinite(sol) ? sol : null;
}

/**
 * USD→SOL conversion with an explicit price-age bound. The adapter's price
 * cache already bounds how old a fetched price can be for the program path;
 * this form exists for callers that carry their own observation timestamp
 * (and for tests of the stale-price fail-closed rule): a price observed in
 * the future (clock skew), older than `maxAgeMs`, or with any non-finite
 * input converts to null.
 */
export function usdToSolAtPrice(input: {
  readonly valueUsd: number | null | undefined;
  readonly solPriceUsd: number | null | undefined;
  readonly priceObservedAtMs: number | null | undefined;
  readonly nowMs: number;
  readonly maxAgeMs: number;
}): number | null {
  const { nowMs, maxAgeMs } = input;
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs < 0) return null;
  const observedAt = input.priceObservedAtMs;
  if (observedAt == null || !Number.isFinite(observedAt)) return null;
  if (observedAt > nowMs) return null;
  if (nowMs - observedAt > maxAgeMs) return null;
  return usdToSol(input.valueUsd, input.solPriceUsd);
}

/**
 * Drawdown percent from a baseline to a current value, denominated in
 * whatever unit both sides share. Null when the baseline is unknown
 * (missing/non-finite/non-positive) or the current value is missing or
 * non-finite — unknown is never reported as 0% (that would read as "no
 * drawdown" during a pricing outage). A current value at/above the baseline
 * is exactly 0.
 */
export function drawdownPct(
  baseline: number | null | undefined,
  current: number | null | undefined,
): number | null {
  if (baseline == null || current == null) return null;
  if (!Number.isFinite(baseline) || !Number.isFinite(current)) return null;
  if (baseline <= 0) return null;
  if (current >= baseline) return 0;
  const pct = ((baseline - current) / baseline) * 100;
  return Number.isFinite(pct) ? pct : null;
}

export interface DualDailyDrawdown {
  /** USD daily drawdown pct, or null when the USD side is unknown. */
  readonly usdPct: number | null;
  /** SOL daily drawdown pct, or null when the SOL side is unknown. */
  readonly solPct: number | null;
}

/** Daily drawdown in both denominations from dual baselines. */
export function dualDailyDrawdown(input: {
  readonly baselineUsd: number | null | undefined;
  readonly equityUsd: number | null | undefined;
  readonly baselineSol: number | null | undefined;
  readonly equitySol: number | null | undefined;
}): DualDailyDrawdown {
  return {
    usdPct: drawdownPct(input.baselineUsd, input.equityUsd),
    solPct: drawdownPct(input.baselineSol, input.equitySol),
  };
}

/**
 * SOL daily-drawdown gate predicate. Breached only when the gate is enabled,
 * the threshold is a positive finite percent, and the SOL drawdown is KNOWN
 * and at/above the threshold. Disabled gate, unknown drawdown, or a zero
 * threshold never breach — the SOL side fails closed (quiet), and the USD
 * gate is unaffected either way.
 *
 * Lean twin: `solDailyDrawdownBreached` in
 * native/lean/PrismFormal/Kernels.lean (bps quantization).
 */
export function solDailyDrawdownBreached(input: {
  readonly enabled: boolean | undefined;
  readonly drawdownPctSol: number | null | undefined;
  readonly maxDrawdownPctSol: number | null | undefined;
}): boolean {
  if (input.enabled !== true) return false;
  const threshold = input.maxDrawdownPctSol;
  if (threshold == null || !Number.isFinite(threshold) || threshold <= 0) return false;
  const drawdown = input.drawdownPctSol;
  if (drawdown == null || !Number.isFinite(drawdown)) return false;
  return drawdown >= threshold;
}

export interface UnrealizedPnlSolInput {
  /** Latest position mark (USD). */
  readonly currentValueUsd: number;
  /** Total fees claimed over the lifecycle (USD). */
  readonly cumulativeFeesClaimedUsd: number;
  /** Total farm rewards claimed, USD-priced portion (USD). */
  readonly cumulativeRewardsClaimedUsd?: number | undefined;
  /** Cost basis (USD). */
  readonly depositedUsd: number;
  /** SOL price (USD/SOL) captured at ENTER; null/non-positive = unknown. */
  readonly entrySolPriceUsd: number | null | undefined;
  /** Current live SOL price (USD/SOL); null/non-positive = unknown. */
  readonly currentSolPriceUsd: number | null | undefined;
}

/**
 * Unrealized PnL denominated in SOL: proceeds (mark + claimed fees/rewards)
 * at the CURRENT SOL price minus basis at the ENTRY SOL price. Mirrors the
 * approximation documented on `computeRealizedPnlSol` (prior claims are
 * converted at the current price, not their claim-time prices). Null when
 * any component is unavailable — never fabricates a SOL figure.
 */
export function computeUnrealizedPnlSol(input: UnrealizedPnlSolInput): number | null {
  const proceedsUsd =
    input.currentValueUsd +
    input.cumulativeFeesClaimedUsd +
    (input.cumulativeRewardsClaimedUsd ?? 0);
  return computeRealizedPnlSolLike(proceedsUsd, input.depositedUsd, input);
}

function computeRealizedPnlSolLike(
  proceedsUsd: number,
  basisUsd: number,
  prices: {
    readonly entrySolPriceUsd: number | null | undefined;
    readonly currentSolPriceUsd: number | null | undefined;
  },
): number | null {
  if (!Number.isFinite(proceedsUsd) || !Number.isFinite(basisUsd)) return null;
  const entryPrice = solPriceOrNull(prices.entrySolPriceUsd);
  const currentPrice = solPriceOrNull(prices.currentSolPriceUsd);
  if (entryPrice === null || currentPrice === null) return null;
  const sol = proceedsUsd / currentPrice - basisUsd / entryPrice;
  return Number.isFinite(sol) ? sol : null;
}

/**
 * Claimed fees (+ rewards) converted to SOL at the given price. This is a
 * point-in-time conversion of USD-priced claims, NOT a reconstruction of the
 * SOL amounts that landed at claim time (those are not retained) — display
 * and yield-observability only.
 */
export function feesClaimedSol(input: {
  readonly feesUsd: number | null | undefined;
  readonly rewardsUsd?: number | null | undefined;
  readonly solPriceUsd: number | null | undefined;
}): number | null {
  const fees = input.feesUsd;
  if (fees == null || !Number.isFinite(fees)) return null;
  const rewards = input.rewardsUsd ?? 0;
  if (!Number.isFinite(rewards)) return null;
  return usdToSol(fees + rewards, input.solPriceUsd);
}
