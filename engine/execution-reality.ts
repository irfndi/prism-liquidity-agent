/** @file Shared execution-reality model (W3-FIDELITY).
 *
 * Pure, dependency-light source of truth for the cost/settlement assumptions
 * shared by paper trading, the replay backtest, and `prism audit-replay`.
 *
 * Before this module paper trading and replay disagreed with live execution
 * in five places:
 *  - entry overhead (swap cost + tx gas + priority fee) was either omitted or
 *    moved to the close;
 *  - refundable rent (`position` + bin arrays + ATAs, ~0.045 SOL) was never
 *    locked out of deployable paper cash;
 *  - non-major exit settlement shortfall and the live ½/¼/⅛ dyadic chunking
 *    were ignored (or a single flat swap rate was applied to every pool);
 *  - fee conversion was charged even when fees were auto-compounded or already
 *    in a major asset;
 *  - PnL was a single realized number with no auditable decomposition.
 *
 * Every function here is fail-closed on non-finite inputs (0 cost / 0 shortfall
 * / explicit unknown) and never throws.
 */

import { SOL_MINT, USDC_MINT } from "./constants.js";

export const LAMPORTS_PER_SOL = 1_000_000_000;

/** Live settlement chunking divisors, matching engine/autonomous-runtime.ts. */
export const DYADIC_SETTLEMENT_DIVISORS = [2, 4, 8] as const;

export const DEFAULT_PAPER_SWAP_COST_PCT = 0.005;
export const DEFAULT_PAPER_EXIT_SHORTFALL_BPS = 50;
export const DEFAULT_PAPER_RENT_LOCK_LAMPORTS = 45_000_000;
export const DEFAULT_PAPER_PRIORITY_FEE_USD = 0.001;
export const DEFAULT_PAPER_TX_COST_USD = 0.001;
/** SETTLEMENT_MAX_IMPACT_PCT default: percent of spot (5 = 5%). */
export const DEFAULT_MAX_EXIT_IMPACT_PCT = 5;
/**
 * Paper/backtest fixture SOL price for callers that omit a price entirely.
 * This module models paper, replay and audit-replay only — it has no live
 * callers, and live money paths must never substitute this constant for a
 * dynamic price (they fail closed / NULL instead).
 */
export const DEFAULT_SOL_PRICE_USD = 150;
export const DEFAULT_FEE_CONVERSION_COST_PCT = 0.05;

const MAJOR_SYMBOLS: ReadonlySet<string> = new Set(["SOL", "WSOL", "USDC", "USDT", "PYUSD"]);

function finitePositive(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && value > 0;
}

function nonNegative(value: number | null | undefined, fallback = 0): number {
  return value != null && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/** A leg is "major" when it is native SOL, an allowlisted stablecoin, or a
 *  well-known stable symbol. Non-major legs pay the settlement swap route. */
export function isMajorLeg(
  mint: string | null | undefined,
  symbol: string | null | undefined,
  stablecoinMints?: ReadonlySet<string> | null,
): boolean {
  if (mint != null && mint.length > 0) {
    if (mint === SOL_MINT || mint === USDC_MINT) return true;
    if (stablecoinMints?.has(mint) === true) return true;
  }
  if (symbol != null && symbol.length > 0 && MAJOR_SYMBOLS.has(symbol.toUpperCase())) {
    return true;
  }
  return false;
}

/**
 * Share of the position's exit value that must be swapped through settlement
 * (non-major legs). Uses the entry leg USD split when known; falls back to
 * the token identity (100% conservative when one leg is non-major and the
 * split is unknown), 0 when every leg is major.
 */
// oxlint-disable-next-line complexity -- leg-majority + entry-split fallback chain.
export function resolveNonMajorLegValueUsd(input: {
  readonly positionValueUsd: number;
  readonly entryAmountXUsd?: number | null | undefined;
  readonly entryAmountYUsd?: number | null | undefined;
  readonly tokenX?: string | null | undefined;
  readonly tokenY?: string | null | undefined;
  readonly tokenXSymbol?: string | null | undefined;
  readonly tokenYSymbol?: string | null | undefined;
  readonly stablecoinMints?: ReadonlySet<string> | null | undefined;
}): number {
  const total = nonNegative(input.positionValueUsd);
  if (!(total > 0)) return 0;
  const xMajor = isMajorLeg(input.tokenX, input.tokenXSymbol, input.stablecoinMints);
  const yMajor = isMajorLeg(input.tokenY, input.tokenYSymbol, input.stablecoinMints);
  if (xMajor && yMajor) return 0;
  const xUsd = input.entryAmountXUsd;
  const yUsd = input.entryAmountYUsd;
  const xKnown = xUsd != null && Number.isFinite(xUsd) && xUsd >= 0;
  const yKnown = yUsd != null && Number.isFinite(yUsd) && yUsd >= 0;
  if (xKnown || yKnown) {
    const entryTotal = nonNegative(xUsd) + nonNegative(yUsd);
    if (entryTotal > 0) {
      const nonMajorEntry = (xMajor ? 0 : nonNegative(xUsd)) + (yMajor ? 0 : nonNegative(yUsd));
      return total * clamp01(nonMajorEntry / entryTotal);
    }
  }
  if (!xMajor && !yMajor) return total;
  // Exactly one non-major leg with no usable entry split: conservative 50%
  // split assumption (typical two-sided deposit).
  return total * 0.5;
}

// ─── Entry overhead + refundable rent lock ───────────────────────────────────

export interface EntryOverheadParams {
  readonly positionSizeUsd: number;
  /** Per-swap slippage/impact fraction (0.005 = 50 bps). */
  readonly swapCostPct?: number | null | undefined;
  /** Per-transaction base fee in USD. */
  readonly txCostUsd?: number | null | undefined;
  /** Priority fee for the entry transaction, USD. */
  readonly priorityFeeUsd?: number | null | undefined;
  /** Refundable rent locked by position/bin-array/ATA accounts. */
  readonly rentLockLamports?: number | null | undefined;
  /** SOL price used to value the lamport rent lock. */
  readonly solPriceUsd?: number | null | undefined;
  /** False when the entry needs no swap (both legs funded natively). */
  readonly swapRequired?: boolean | undefined;
  /** Fraction of position size swapped at entry; default 1 when swapRequired. */
  readonly swapFraction?: number | null | undefined;
}

export interface EntryOverhead {
  readonly swapCostUsd: number;
  readonly txGasUsd: number;
  readonly priorityFeeUsd: number;
  /** Non-refundable entry cost debited from PnL (swap + gas + priority). */
  readonly nonRefundableUsd: number;
  readonly rentLockLamports: number;
  /** Refundable rent lock in USD; reduces deployable cash while open. */
  readonly rentLockUsd: number;
  /** Cash committed beyond position size: nonRefundable + rent lock. */
  readonly totalCashOutUsd: number;
  /**
   * Provenance of the SOL price behind `rentLockUsd`: "provided" (the
   * caller's validated/event-time price) or "static-default" (the paper
   * fixture constant — the figure is an estimate, not a measurement).
   */
  readonly solPriceSource: "provided" | "static-default";
}

/**
 * Realistic entry overhead. The refundable rent lock is reported separately
 * from the PnL-debits (`nonRefundableUsd`): cash accounting locks it out of
 * deployable capital and refunds it exactly on close, so it nets to 0 PnL.
 */
export function modelEntryOverhead(params: EntryOverheadParams): EntryOverhead {
  const size = nonNegative(params.positionSizeUsd);
  const swapPct = nonNegative(params.swapCostPct, DEFAULT_PAPER_SWAP_COST_PCT);
  const swapFraction = clamp01(
    params.swapRequired === false ? 0 : nonNegative(params.swapFraction, 1),
  );
  const swapCostUsd = size * swapPct * swapFraction;
  const txGasUsd = nonNegative(params.txCostUsd, DEFAULT_PAPER_TX_COST_USD);
  const priorityFeeUsd = nonNegative(params.priorityFeeUsd, DEFAULT_PAPER_PRIORITY_FEE_USD);
  const rentLockLamports = Math.floor(
    nonNegative(params.rentLockLamports, DEFAULT_PAPER_RENT_LOCK_LAMPORTS),
  );
  const solPriceProvided = finitePositive(params.solPriceUsd);
  const solPrice = solPriceProvided ? params.solPriceUsd : DEFAULT_SOL_PRICE_USD;
  const rentLockUsd = (rentLockLamports / LAMPORTS_PER_SOL) * solPrice;
  const nonRefundableUsd = swapCostUsd + txGasUsd + priorityFeeUsd;
  return {
    swapCostUsd,
    txGasUsd,
    priorityFeeUsd,
    nonRefundableUsd,
    rentLockLamports,
    rentLockUsd,
    totalCashOutUsd: nonRefundableUsd + rentLockUsd,
    solPriceSource: solPriceProvided ? "provided" : "static-default",
  };
}

/** Convenience: non-refundable entry overhead in USD. */
export function entryOverheadUsd(params: EntryOverheadParams): number {
  return modelEntryOverhead(params).nonRefundableUsd;
}

// ─── Exit settlement shortfall + dyadic chunking ─────────────────────────────

export interface ExitShortfallParams {
  readonly positionValueUsd: number;
  /** Portion of the position held in non-major tokens that must be sold. */
  readonly nonMajorLegValueUsd?: number | null | undefined;
  readonly poolTvlUsd?: number | null | undefined;
  /** DLMM bin step in basis points. */
  readonly binStep?: number | null | undefined;
  /** Per-swap slippage fraction (0.005 = 50 bps). */
  readonly swapCostPct?: number | null | undefined;
  /** Base shortfall bps for a non-major leg (config/calibrated). */
  readonly baseShortfallBps?: number | null | undefined;
  /**
   * Settlement impact cap as a percent of spot (5 = 5%). When the full-size
   * shortfall exceeds it, the sale is chunked down ½, ¼, ⅛ (live guard).
   */
  readonly maxImpactPct?: number | null | undefined;
  /** Per-transaction fee (USD) charged for each extra chunk settlement. */
  readonly txCostUsd?: number | null | undefined;
}

export interface ExitSettlementModel {
  readonly nonMajorLegValueUsd: number;
  /** Weighted shortfall bps actually paid on the non-major leg. */
  readonly shortfallBps: number;
  readonly shortfallUsd: number;
  /** Flat swap/slippage leg on the non-major amount. */
  readonly slippageUsd: number;
  /** 1 when sold whole, 2/4/8 when the dyadic chunk guard split the sale. */
  readonly chunks: number;
  readonly chunkingApplied: boolean;
  /** Extra settlement transactions from chunking (chunks - 1). */
  readonly extraSettlementTxCount: number;
  readonly extraSettlementTxCostUsd: number;
  /** slippageUsd + shortfallUsd (slippageAndShortfallUsd component). */
  readonly totalSlippageAndShortfallUsd: number;
}

/**
 * Depth-aware shortfall bps for one sale ticket:
 *   base + (ticket / TVL) × 10,000 × 0.5 + binStep × 0.25
 * Coarser bins jump more per active-bin move; a larger ticket relative to pool
 * depth consumes more of the book. Fail-closed 0 when the base is 0 (idealized
 * profile) or the ticket is non-positive.
 */
export function exitShortfallBpsForTicket(input: {
  readonly ticketUsd: number;
  readonly poolTvlUsd?: number | null | undefined;
  readonly binStep?: number | null | undefined;
  readonly baseShortfallBps?: number | null | undefined;
}): number {
  const base = nonNegative(input.baseShortfallBps, DEFAULT_PAPER_EXIT_SHORTFALL_BPS);
  const ticket = nonNegative(input.ticketUsd);
  if (!(ticket > 0) || !(base > 0)) return 0;
  const tvl = finitePositive(input.poolTvlUsd) ? input.poolTvlUsd : 0;
  const sizeBps = tvl > 0 ? (ticket / tvl) * 10_000 * 0.5 : 0;
  const binBps = finitePositive(input.binStep) ? input.binStep * 0.25 : 0;
  const total = base + sizeBps + binBps;
  return Number.isFinite(total) && total > 0 ? Math.min(total, 10_000) : 0;
}

/**
 * Model the live settlement sale for a paper/replay close:
 *  - major-only exits skip the swap route entirely (0 shortfall, 0 slippage);
 *  - non-major legs pay a depth/binStep-aware shortfall bps + conservative
 *    swap slippage;
 *  - when the full-size shortfall exceeds `maxImpactPct`, the live guard probes
 *    dyadic prefixes (½, ¼, ⅛) and re-queues the remainder, so model the sale
 *    as repeated chunks at the reduced per-chunk bps plus extra tx fees.
 *      The ⅛ floor is used when even the smallest probe breaches (live dust
 *      floor: make progress rather than stranding tokens).
 */
// oxlint-disable-next-line complexity -- dyadic chunk probing + shortfall/slippage composition.
export function modelExitSettlementShortfall(params: ExitShortfallParams): ExitSettlementModel {
  const positionValue = nonNegative(params.positionValueUsd);
  const fallbackLeg = positionValue;
  const rawLeg =
    params.nonMajorLegValueUsd === undefined || params.nonMajorLegValueUsd === null
      ? fallbackLeg
      : nonNegative(params.nonMajorLegValueUsd);
  const nonMajor = Math.min(rawLeg, positionValue > 0 ? positionValue : rawLeg);
  if (!(nonMajor > 0) || !(positionValue > 0)) {
    return {
      nonMajorLegValueUsd: 0,
      shortfallBps: 0,
      shortfallUsd: 0,
      slippageUsd: 0,
      chunks: 1,
      chunkingApplied: false,
      extraSettlementTxCount: 0,
      extraSettlementTxCostUsd: 0,
      totalSlippageAndShortfallUsd: 0,
    };
  }
  const baseBps = nonNegative(params.baseShortfallBps, DEFAULT_PAPER_EXIT_SHORTFALL_BPS);
  const fullBps = exitShortfallBpsForTicket({
    ticketUsd: nonMajor,
    poolTvlUsd: params.poolTvlUsd,
    binStep: params.binStep,
    baseShortfallBps: baseBps,
  });
  const maxImpactPct = nonNegative(params.maxImpactPct, DEFAULT_MAX_EXIT_IMPACT_PCT);
  const capBps =
    maxImpactPct > 0 && maxImpactPct < 100 ? maxImpactPct * 100 : Number.POSITIVE_INFINITY;
  let chunks = 1;
  let paidBps = fullBps;
  let chunkingApplied = false;
  if (fullBps > capBps) {
    for (const divisor of DYADIC_SETTLEMENT_DIVISORS) {
      const chunkBps = exitShortfallBpsForTicket({
        ticketUsd: nonMajor / divisor,
        poolTvlUsd: params.poolTvlUsd,
        binStep: params.binStep,
        baseShortfallBps: baseBps,
      });
      chunks = divisor;
      paidBps = chunkBps;
      chunkingApplied = true;
      if (chunkBps <= capBps) break;
    }
  }
  const shortfallUsd = nonMajor * (paidBps / 10_000);
  const swapPct = nonNegative(params.swapCostPct, DEFAULT_PAPER_SWAP_COST_PCT);
  const slippageUsd = nonMajor * swapPct;
  const extraSettlementTxCount = chunkingApplied ? Math.max(0, chunks - 1) : 0;
  const txCost = nonNegative(params.txCostUsd, DEFAULT_PAPER_TX_COST_USD);
  const extraSettlementTxCostUsd = extraSettlementTxCount * txCost;
  return {
    nonMajorLegValueUsd: nonMajor,
    shortfallBps: paidBps,
    shortfallUsd,
    slippageUsd,
    chunks,
    chunkingApplied,
    extraSettlementTxCount,
    extraSettlementTxCostUsd,
    totalSlippageAndShortfallUsd: shortfallUsd + slippageUsd,
  };
}

// ─── Conditional fee-conversion cost ─────────────────────────────────────────

export interface FeeConversionParams {
  readonly grossFeesUsd: number;
  readonly conversionCostPct?: number | null | undefined;
  readonly feeDestination?: string | null | undefined;
  readonly autoCompounded?: boolean | undefined;
  /** True when every harvested fee is already in a major asset (SOL/stable). */
  readonly harvestedFeesMajorOnly?: boolean | undefined;
  /** Share of harvested fees that are non-major; default 1 unless major-only. */
  readonly nonMajorFeeSharePct?: number | null | undefined;
}

export interface FeeConversionCost {
  readonly conversionCostUsd: number;
  readonly applied: boolean;
  readonly reason:
    | "auto-compounded"
    | "major-only"
    | "no-fees"
    | "swapped-non-major"
    | "idealized-zero-rate";
}

/**
 * Fee conversion only costs money when harvested fees are actually swapped:
 * `FEE_DESTINATION=compound` (auto-compounded) and major-only fees (SOL or
 * stablecoins already quote-denominated) pay 0. Accumulated conversion pays
 * the rate on the non-major share of gross fees.
 */
export function modelFeeConversionCost(params: FeeConversionParams): FeeConversionCost {
  const gross = nonNegative(params.grossFeesUsd);
  if (!(gross > 0)) {
    return { conversionCostUsd: 0, applied: false, reason: "no-fees" };
  }
  const destination = params.feeDestination ?? "compound";
  if (params.autoCompounded === true || destination === "compound") {
    return { conversionCostUsd: 0, applied: false, reason: "auto-compounded" };
  }
  if (params.harvestedFeesMajorOnly === true) {
    return { conversionCostUsd: 0, applied: false, reason: "major-only" };
  }
  const rate = nonNegative(params.conversionCostPct, DEFAULT_FEE_CONVERSION_COST_PCT);
  if (!(rate > 0)) {
    return { conversionCostUsd: 0, applied: false, reason: "idealized-zero-rate" };
  }
  const share = clamp01(nonNegative(params.nonMajorFeeSharePct, 1));
  return {
    conversionCostUsd: gross * rate * share,
    applied: true,
    reason: "swapped-non-major",
  };
}

// ─── 4-part PnL decomposition (invariant-enforcing) ──────────────────────────

export interface PnlDecompositionInput {
  /** Gross income (swap fees + optional farm rewards). */
  readonly grossFeesUsd: number;
  /** Mark-to-market price + IL + LVR/rebalance drag (signed). */
  readonly ilAndLvrUsd: number;
  /** Entry swap + exit settlement shortfall/swap cost (positive cost). */
  readonly slippageAndShortfallUsd: number;
  /** Tx gas + priority + harvest/claim gas; rent lock is refunded (net 0). */
  readonly gasAndRentUsd: number;
  /** Optional split of grossFeesUsd for audit clarity. */
  readonly swapFeesUsd?: number | undefined;
  readonly farmRewardsUsd?: number | undefined;
}

export interface PnlDecomposition {
  readonly grossFeesUsd: number;
  readonly ilAndLvrUsd: number;
  readonly slippageAndShortfallUsd: number;
  readonly gasAndRentUsd: number;
  /** Exact invariant: grossFees + ilAndLvr - slippage - gas. */
  readonly netPnlUsd: number;
  readonly swapFeesUsd: number;
  readonly farmRewardsUsd: number;
}

/**
 * Explicit 4-part PnL decomposition. `netPnlUsd` is computed from the four
 * components so the identity holds identically:
 *   netPnlUsd === grossFeesUsd + ilAndLvrUsd - slippageAndShortfallUsd - gasAndRentUsd
 * Farm rewards stay separately visible in `farmRewardsUsd` and are included
 * in `grossFeesUsd` (total gross income) when the caller provides only the
 * breakdown fields.
 */
export function decomposePnl(input: PnlDecompositionInput): PnlDecomposition {
  // Preserve unmeasurable (non-finite) inputs as NaN rather than laundering
  // them into a finite PnL: an unpriced mark must stay unresolved.
  const cleanNonNeg = (value: number): number =>
    Number.isFinite(value) ? Math.max(value, 0) : Number.NaN;
  const grossFeesUsd = cleanNonNeg(input.grossFeesUsd);
  const swapFeesUsd = cleanNonNeg(input.swapFeesUsd ?? input.grossFeesUsd);
  const farmRewardsUsd = cleanNonNeg(input.farmRewardsUsd ?? 0);
  const ilAndLvrUsd = Number.isFinite(input.ilAndLvrUsd) ? input.ilAndLvrUsd : Number.NaN;
  const slippageAndShortfallUsd = cleanNonNeg(input.slippageAndShortfallUsd);
  const gasAndRentUsd = cleanNonNeg(input.gasAndRentUsd);
  const netPnlUsd = grossFeesUsd + ilAndLvrUsd - slippageAndShortfallUsd - gasAndRentUsd;
  return {
    grossFeesUsd,
    ilAndLvrUsd,
    slippageAndShortfallUsd,
    gasAndRentUsd,
    netPnlUsd,
    swapFeesUsd,
    farmRewardsUsd,
  };
}

/** True when the decomposition identity holds within floating-point epsilon. */
export function pnlDecompositionInvariantHolds(
  decomposition: PnlDecomposition,
  epsilon = 1e-6,
): boolean {
  const expected =
    decomposition.grossFeesUsd +
    decomposition.ilAndLvrUsd -
    decomposition.slippageAndShortfallUsd -
    decomposition.gasAndRentUsd;
  return Math.abs(decomposition.netPnlUsd - expected) <= epsilon;
}

/** Sum a list of decompositions component-wise (empty list → all zeros). */
export function sumPnlDecompositions(
  decompositions: ReadonlyArray<PnlDecomposition>,
): PnlDecomposition {
  let grossFeesUsd = 0;
  let ilAndLvrUsd = 0;
  let slippageAndShortfallUsd = 0;
  let gasAndRentUsd = 0;
  let swapFeesUsd = 0;
  let farmRewardsUsd = 0;
  for (const d of decompositions) {
    grossFeesUsd += d.grossFeesUsd;
    ilAndLvrUsd += d.ilAndLvrUsd;
    slippageAndShortfallUsd += d.slippageAndShortfallUsd;
    gasAndRentUsd += d.gasAndRentUsd;
    swapFeesUsd += d.swapFeesUsd;
    farmRewardsUsd += d.farmRewardsUsd;
  }
  return decomposePnl({
    grossFeesUsd,
    ilAndLvrUsd,
    slippageAndShortfallUsd,
    gasAndRentUsd,
    swapFeesUsd,
    farmRewardsUsd,
  });
}

// ─── Paper parity profile flag ───────────────────────────────────────────────

export interface PaperParityConfigLike {
  readonly paperTrading?: boolean | undefined;
  readonly runnerSwapCostPct?: number | undefined;
  readonly paperExitShortfallBps?: number | undefined;
  readonly paperRentLockLamports?: number | undefined;
  readonly paperPriorityFeeUsd?: number | undefined;
  readonly paperUseLiveSolPrice?: boolean | undefined;
  readonly solPriceUsd?: number | undefined;
  readonly harvestTxCostUsdEst?: number | undefined;
  readonly feeCaptureHarvestCostUsd?: number | undefined;
  readonly feeCaptureConversionCostPct?: number | undefined;
}

export interface PaperParityAssessment {
  readonly isParity: boolean;
  readonly mode: "live-parity" | "idealized-sandbox";
  readonly banner: string;
  readonly reasons: readonly string[];
  readonly checks: {
    readonly swapCostConfigured: boolean;
    readonly exitShortfallConfigured: boolean;
    readonly rentLockConfigured: boolean;
    readonly liveSolPriceConfigured: boolean;
    readonly realisticFeesConfigured: boolean;
  };
}

/**
 * Flag whether a paper profile matches realistic live constraints:
 * non-zero swap cost + exit shortfall, a refundable rent lock, a positive
 * SOL price (and live cycle-price use), and realistic tx/harvest fees.
 * Any missing piece downgrades to "idealized-sandbox" with the reasons.
 */
// oxlint-disable-next-line complexity -- explicit parity checklist with per-check reasons.
export function isPaperParityProfile(config: PaperParityConfigLike): PaperParityAssessment {
  const swapPct = config.runnerSwapCostPct ?? DEFAULT_PAPER_SWAP_COST_PCT;
  const exitBps = config.paperExitShortfallBps ?? DEFAULT_PAPER_EXIT_SHORTFALL_BPS;
  const rentLamports = config.paperRentLockLamports ?? DEFAULT_PAPER_RENT_LOCK_LAMPORTS;
  // An explicitly provided positive price is required: defaulting to the
  // static fixture constant would mark an unconfigured profile "live SOL
  // price configured" — provenance must be honest, not assumed.
  const solPrice = config.solPriceUsd;
  const txFee = config.harvestTxCostUsdEst ?? DEFAULT_PAPER_TX_COST_USD;
  const harvestFee = config.feeCaptureHarvestCostUsd ?? 0.01;
  const conversionPct = config.feeCaptureConversionCostPct ?? DEFAULT_FEE_CONVERSION_COST_PCT;
  const useLiveSol = config.paperUseLiveSolPrice !== false;
  const checks = {
    swapCostConfigured: Number.isFinite(swapPct) && swapPct > 0,
    exitShortfallConfigured: Number.isFinite(exitBps) && exitBps > 0,
    rentLockConfigured: Number.isFinite(rentLamports) && rentLamports > 0,
    liveSolPriceConfigured:
      useLiveSol && solPrice !== undefined && Number.isFinite(solPrice) && solPrice > 0,
    realisticFeesConfigured:
      (Number.isFinite(txFee) && txFee > 0) ||
      (Number.isFinite(harvestFee) && harvestFee > 0) ||
      (Number.isFinite(conversionPct) && conversionPct >= 0 && swapPct > 0),
  };
  const reasons: string[] = [];
  if (!checks.swapCostConfigured) reasons.push("runnerSwapCostPct=0 (no entry/exit swap slippage)");
  if (!checks.exitShortfallConfigured)
    reasons.push("paperExitShortfallBps=0 (no non-major settlement shortfall)");
  if (!checks.rentLockConfigured)
    reasons.push("paperRentLockLamports=0 (no refundable position rent lock)");
  if (!checks.liveSolPriceConfigured)
    reasons.push("live SOL price disabled, unset, or SOL_PRICE_USD<=0");
  if (!checks.realisticFeesConfigured) reasons.push("tx/harvest/conversion fees all zero");
  const isParity = reasons.length === 0;
  const mode = isParity ? "live-parity" : "idealized-sandbox";
  const banner = isParity
    ? `Paper fidelity: LIVE-PARITY (swap ${(swapPct * 100).toFixed(2)}%, exit shortfall ${exitBps}bps, rent lock ${(rentLamports / LAMPORTS_PER_SOL).toFixed(4)} SOL, live SOL price)`
    : `Paper fidelity: IDEALIZED SANDBOX — ${reasons.join("; ")}`;
  return {
    isParity,
    mode,
    banner,
    reasons,
    checks,
  };
}
