/**
 * Event-time SOL valuation for per-flow ledger bookkeeping.
 *
 * Every fee claim, reward claim and exit withdrawal flow is valued in SOL at
 * the validated SOL price observed when that flow landed (the full live cycle
 * SOL price, never the config `SOL_PRICE_USD` fallback). The helpers are pure
 * and fail closed: a non-zero USD flow with an unavailable price (or an
 * unknown running cumulative) yields NULL rather than a fabricated SOL amount.
 * Zero USD is exactly zero SOL even without a price.
 */
import { solPriceOrNull } from "./pnl.js";

export interface SolFlowValuation {
  /** Validated positive SOL price used for this flow, or null when unavailable. */
  readonly solPriceUsd: number | null;
  /** USD flow / SOL price, or null when the flow value is unknown. */
  readonly sol: number | null;
}

/** Value one USD flow in SOL at the event-time price (fail-closed NULL). */
export function solFlowValue(
  usd: number | null | undefined,
  solPriceUsd: number | null | undefined,
): SolFlowValuation {
  const price = solPriceOrNull(solPriceUsd);
  if (usd == null || !Number.isFinite(usd)) return { solPriceUsd: price, sol: null };
  if (usd === 0) return { solPriceUsd: price, sol: 0 };
  if (price === null) return { solPriceUsd: null, sol: null };
  const sol = usd / price;
  return { solPriceUsd: price, sol: Number.isFinite(sol) ? sol : null };
}

/**
 * Accumulate one event-time SOL flow into a position cumulative. NULL/unknown
 * running totals stay NULL forever (legacy rows or an earlier unpriceable
 * flow can never be silently reconstructed as a partial sum).
 */
export function accumulateSolFlow(
  current: number | null | undefined,
  flowSol: number | null | undefined,
): number | null {
  if (current == null || !Number.isFinite(current)) return null;
  if (flowSol == null || !Number.isFinite(flowSol)) return null;
  const next = current + flowSol;
  return Number.isFinite(next) ? next : null;
}

/**
 * Debit a USD cost (fee-conversion shortfall) from an event-time SOL
 * cumulative. Mirrors the USD clamp at zero; unknown stays NULL.
 */
export function debitSolFlow(
  current: number | null | undefined,
  costUsd: number | null | undefined,
  solPriceUsd: number | null | undefined,
): number | null {
  if (current == null || !Number.isFinite(current)) return null;
  if (costUsd == null || !Number.isFinite(costUsd)) return null;
  if (costUsd <= 0) return current;
  const cost = solFlowValue(costUsd, solPriceUsd).sol;
  if (cost === null) return null;
  const next = Math.max(0, current - cost);
  return Number.isFinite(next) ? next : null;
}
