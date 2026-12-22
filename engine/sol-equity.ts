import { solPriceOrNull } from "./pnl.js";

// ─── SOL-denominated equity and drawdown (pure) ──────────────────────────────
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
