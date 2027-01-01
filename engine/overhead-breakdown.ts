/**
 * Pure per-trade entry-overhead cost stack (PRIS-234).
 *
 * The live 30d book (2026-12-30, n=156 small tickets at ~$80) measured
 * `entry_overhead_usd` ≈ $1.29/trade against ≈ $0.715/trade gross fees. The
 * wallet-delta measurement that produced that number is ALL cash spent beyond
 * the deposit, so it is dominated by REFUNDABLE DLMM account rent rather than
 * by sunk trading costs. This module makes that split explicit from the
 * on-chain rent schedule and the measured transaction/swap parameters, and
 * prices the opt-in reduction levers (single-hop routes, tighter prep buffer,
 * priority-fee clamp) so a benchmark can quote a per-trade saving without
 * changing any live default.
 *
 * Constants:
 * - DLMM position rent mirrors `@meteora-ag/dlmm`'s simulation constant
 *   `POSITION_FEE`; the position covers the first 70 bins and every extra bin
 *   adds `POSITION_BIN_DATA_SIZE` (112) bytes of rent-exempt data. Position /
 *   ATA / wSOL rent is refundable. Bin-array and bitmap-extension accounts are
 *   shared pool-level accounts that are not returned to the position owner on
 *   close, so they are priced as non-refundable locks here.
 * - ATA rent is the Solana rent-exempt minimum for a 165-byte token account
 *   (0.00203928 SOL), already used by `engine/wallet-dust.ts`.
 * - Base transaction fee is Solana's 5,000 lamports per signature.
 * - Priority fee uses the same `floor(computeUnitLimit × price / 1e6)` clamp
 *   formula as `engine/tx-priority.ts` (`tx_priority_kernels.blood`).
 *
 * Every input is explicit and fail-closed: non-finite or negative inputs
 * contribute 0 rather than a fabricated number.
 */

const LAMPORTS_PER_SOL = 1_000_000_000;
/** Solana base fee per signature, lamports. */
export const BASE_TX_FEE_LAMPORTS = 5_000;
/** Rent-exempt reserve for one 165-byte SPL/Token-2022 token account. */
export const ATA_RENT_LAMPORTS = 2_039_280;
/** `@meteora-ag/dlmm` POSITION_FEE (SOL) — base position account rent. */
export const DLMM_POSITION_RENT_SOL = 0.04189984;
/** Rent-exempt reserve for one new DLMM bin-array account (repo SDK-rent fixture). */
export const DLMM_BIN_ARRAY_RENT_SOL = 0.07143744;
/** Rent-exempt reserve for one new DLMM bin-array bitmap-extension account. */
export const DLMM_BITMAP_EXTENSION_RENT_SOL = 0.01180416;
/** DLMM position rent-included bin count; wider positions add per-bin rent. */
export const DLMM_INCLUDED_BINS = 70;
/** `(112 + 0) * 6960` lamports rent-exempt per extra 112-byte bin entry. */
export const DLMM_EXTRA_BIN_RENT_SOL = (112 * 6_960) / LAMPORTS_PER_SOL;
/** Default Solana transaction compute-unit ceiling (pricing basis when no limit is set). */
export const DEFAULT_COMPUTE_UNIT_LIMIT = 1_400_000;
/** Default per-tx priority-fee cap (`MAX_PRIORITY_FEE_LAMPORTS`). */
export const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 100_000;
/** Typical concentrated-LP pool swap fee (25 bps) used as a model default. */
export const DEFAULT_POOL_FEE_BPS = 25;

export interface OverheadModelInput {
  /** Entry ticket size, USD (> 0 for shares). */
  readonly ticketSizeUsd: number;
  /** SOL price, USD. */
  readonly solPriceUsd: number;
  /** Entry bin range width; bins beyond `DLMM_INCLUDED_BINS` add position rent. */
  readonly binRangeWidthBins?: number | undefined;
  /** True when the entry initializes a new DLMM bin-array account. */
  readonly createsBinArray?: boolean | undefined;
  /** Explicit count of newly initialized DLMM bin-array accounts (overrides createsBinArray). */
  readonly binArrayCount?: number | undefined;
  /** True when the entry initializes the DLMM bin-array bitmap extension. */
  readonly createsBitmapExtension?: boolean | undefined;
  /** True when the entry creates a new pool-token ATA. */
  readonly createsAta?: boolean | undefined;
  /** True when a temporary wSOL account is wrapped for the entry. */
  readonly wsolWrap?: boolean | undefined;
  /** Total entry-side transactions; defaults to `1 + prepSwapCount`. */
  readonly entryTxCount?: number | undefined;
  /** Number of entry prep swaps (0 = no prep swap ran). */
  readonly prepSwapCount?: number | undefined;
  /** Total notional swapped during entry prep, USD. */
  readonly prepSwapNotionalUsd?: number | undefined;
  /** Route hops of the prep swap (1 = direct route). */
  readonly prepRouteHops?: number | undefined;
  /** Pool swap fee per hop, bps. */
  readonly poolFeeBps?: number | undefined;
  /** Entry prep swap price impact, bps. */
  readonly prepPriceImpactBps?: number | undefined;
  /** Configured priority-fee price, micro-lamports per CU (0 = disabled). */
  readonly priorityFeeMicroLamports?: number | undefined;
  /** Compute-unit limit the priority-fee clamp is priced against. */
  readonly computeUnitLimit?: number | undefined;
  /** Per-transaction priority-fee cap, lamports. */
  readonly maxPriorityFeeLamports?: number | undefined;
  /** Jito tip (the built-in dontfront marker is read-only and carries no tip). */
  readonly jitoTipLamports?: number | undefined;
  /** Claimed-fee notional converted after entry, USD (exit-side, separate). */
  readonly feeConversionNotionalUsd?: number | undefined;
  /** Route hops of the fee-conversion swap. */
  readonly feeConversionHops?: number | undefined;
  /** Price impact of the fee-conversion swap, bps. */
  readonly feeConversionImpactBps?: number | undefined;
  /** Prep-swap input buffer, bps (default 100 = the shipped 1% buffer). */
  readonly prepBufferBps?: number | undefined;
}

export type OverheadComponentId =
  | "positionRent"
  | "extraBinRent"
  | "binArrayRent"
  | "bitmapExtensionRent"
  | "ataRent"
  | "wsolWrapRent"
  | "baseTxFee"
  | "priorityFee"
  | "prepSwapFee"
  | "prepRouteHopFee"
  | "prepPriceImpact"
  | "jitoTip";

export interface OverheadComponent {
  readonly id: OverheadComponentId;
  readonly label: string;
  readonly usd: number;
  readonly sol: number;
  readonly refundable: boolean;
}

export interface PerTradeOverheadBreakdown {
  readonly ticketSizeUsd: number;
  readonly solPriceUsd: number;
  readonly components: ReadonlyArray<OverheadComponent>;
  /** Sum of all entry components (matches `entry_overhead_usd` semantics). */
  readonly entryOverheadUsd: number;
  /** Refundable account rent inside `entryOverheadUsd`. */
  readonly refundableUsd: number;
  /** Non-refundable entry costs inside `entryOverheadUsd`. */
  readonly sunkUsd: number;
  /** Largest component id, or null when every component is zero. */
  readonly dominantComponent: OverheadComponentId | null;
  /** Largest component's share of the entry overhead, %. */
  readonly dominantSharePct: number | null;
  /** `entryOverheadUsd / ticketSizeUsd`, %. */
  readonly overheadShareOfTicketPct: number | null;
  /** `sunkUsd / ticketSizeUsd`, %. */
  readonly sunkShareOfTicketPct: number | null;
  /** Exit-side claimed-fee conversion cost (not part of entry overhead). */
  readonly feeConversionUsd: number;
  /** `entryOverheadUsd + feeConversionUsd`. */
  readonly roundTripOverheadUsd: number;
}

function nonNegative(value: number | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

function positive(value: number | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function finiteIntegerAtLeast(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 1 ? floored : fallback;
}

function positiveBps(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function nonNegativeWithDefault(value: number | undefined, fallback: number): number {
  if (value == null || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * Priority-fee lamports for one transaction under the Blood/TS clamp:
 * `price = min(requested, cap × 1e6 / cuLimit)`, charged on `cuLimit`.
 * A zero requested price or a zero cap yields 0.
 */
export function clampedPriorityFeeLamports(input: {
  readonly microLamports: number | undefined;
  readonly computeUnitLimit?: number | undefined;
  readonly maxFeeLamports?: number | undefined;
}): number {
  const requested = positive(input.microLamports);
  const cuLimit = positive(input.computeUnitLimit) ?? DEFAULT_COMPUTE_UNIT_LIMIT;
  const cap = nonNegativeWithDefault(input.maxFeeLamports, DEFAULT_MAX_PRIORITY_FEE_LAMPORTS);
  if (requested === null || cap === 0) return 0;
  const maxMicro = Math.floor((cap * 1_000_000) / cuLimit);
  const micro = Math.min(Math.floor(requested), maxMicro);
  return Math.min(cap, Math.floor((cuLimit * micro) / 1_000_000));
}

function component(
  id: OverheadComponentId,
  label: string,
  usd: number,
  solPriceUsd: number,
  refundable: boolean,
): OverheadComponent {
  const safeUsd = Number.isFinite(usd) && usd > 0 ? usd : 0;
  return {
    id,
    label,
    usd: safeUsd,
    sol: solPriceUsd > 0 ? safeUsd / solPriceUsd : 0,
    refundable,
  };
}

function swapCostUsd(
  notionalUsd: number,
  poolFeeBps: number,
  hops: number | undefined,
  impactBps: number,
) {
  const safeNotional = nonNegative(notionalUsd);
  const safeHops = finiteIntegerAtLeast(hops, 1);
  const firstHopFee = (safeNotional * poolFeeBps) / 10_000;
  const extraHopFee = ((safeHops - 1) * safeNotional * poolFeeBps) / 10_000;
  const impact = (safeNotional * impactBps) / 10_000;
  return { feeUsd: firstHopFee, hopUsd: extraHopFee, impactUsd: impact };
}

/**
 * Decompose one entry's measured overhead into refundable rent and sunk
 * costs. The total mirrors what `entry_overhead_usd` measures (cash spent
 * beyond the deposit), so `entryOverheadUsd` should line up with the live
 * average when the inputs describe the live configuration.
 */
// oxlint-disable-next-line complexity -- explicit cost-stack assembly across the optional overhead components.
export function breakdownPerTradeOverhead(input: OverheadModelInput): PerTradeOverheadBreakdown {
  const ticketSizeUsd = nonNegative(input.ticketSizeUsd);
  const solPriceUsd = nonNegative(input.solPriceUsd);
  const poolFeeBps = positiveBps(input.poolFeeBps, DEFAULT_POOL_FEE_BPS);
  const prepSwapCount = finiteIntegerAtLeast(input.prepSwapCount, 0);
  const txCount = finiteIntegerAtLeast(input.entryTxCount, 1 + prepSwapCount);
  const binRangeWidthBins = nonNegative(input.binRangeWidthBins);
  const extraBins = Math.max(0, Math.floor(binRangeWidthBins) - DLMM_INCLUDED_BINS);
  const binArrayCount =
    input.binArrayCount != null && Number.isFinite(input.binArrayCount)
      ? Math.max(0, Math.floor(input.binArrayCount))
      : input.createsBinArray === true
        ? 1
        : 0;
  const prep = swapCostUsd(
    nonNegative(input.prepSwapNotionalUsd),
    poolFeeBps,
    input.prepRouteHops,
    positiveBps(input.prepPriceImpactBps, 0),
  );
  const priorityPerTx = clampedPriorityFeeLamports({
    microLamports: input.priorityFeeMicroLamports,
    computeUnitLimit: input.computeUnitLimit,
    maxFeeLamports: input.maxPriorityFeeLamports,
  });
  const feeConversion = swapCostUsd(
    nonNegative(input.feeConversionNotionalUsd),
    poolFeeBps,
    input.feeConversionHops,
    positiveBps(input.feeConversionImpactBps, 0),
  );

  const components: OverheadComponent[] = [
    component(
      "positionRent",
      "DLMM position rent (refunded on close)",
      DLMM_POSITION_RENT_SOL * solPriceUsd,
      solPriceUsd,
      true,
    ),
    component(
      "extraBinRent",
      "Position extra-bin rent (refunded on close)",
      extraBins * DLMM_EXTRA_BIN_RENT_SOL * solPriceUsd,
      solPriceUsd,
      true,
    ),
    component(
      "binArrayRent",
      "New bin-array rent (shared pool account, not refunded on close)",
      binArrayCount * DLMM_BIN_ARRAY_RENT_SOL * solPriceUsd,
      solPriceUsd,
      false,
    ),
    component(
      "bitmapExtensionRent",
      "New bitmap-extension rent (shared pool account, not refunded on close)",
      input.createsBitmapExtension === true ? DLMM_BITMAP_EXTENSION_RENT_SOL * solPriceUsd : 0,
      solPriceUsd,
      false,
    ),
    component(
      "ataRent",
      "Token ATA rent (refunded on reclaim)",
      input.createsAta === true ? (ATA_RENT_LAMPORTS / LAMPORTS_PER_SOL) * solPriceUsd : 0,
      solPriceUsd,
      true,
    ),
    component(
      "wsolWrapRent",
      "Temporary wSOL account rent (refunded on unwrap)",
      input.wsolWrap === true ? (ATA_RENT_LAMPORTS / LAMPORTS_PER_SOL) * solPriceUsd : 0,
      solPriceUsd,
      true,
    ),
    component(
      "baseTxFee",
      "Base transaction fee",
      (txCount * BASE_TX_FEE_LAMPORTS * solPriceUsd) / LAMPORTS_PER_SOL,
      solPriceUsd,
      false,
    ),
    component(
      "priorityFee",
      "Priority fee (capped)",
      (priorityPerTx * txCount * solPriceUsd) / LAMPORTS_PER_SOL,
      solPriceUsd,
      false,
    ),
    component("prepSwapFee", "Entry prep swap fee (first hop)", prep.feeUsd, solPriceUsd, false),
    component("prepRouteHopFee", "Entry prep route-hop fee", prep.hopUsd, solPriceUsd, false),
    component(
      "prepPriceImpact",
      "Entry prep swap slippage/impact",
      prep.impactUsd,
      solPriceUsd,
      false,
    ),
    component(
      "jitoTip",
      "Jito tip (dontfront marker carries none)",
      (nonNegative(input.jitoTipLamports) * solPriceUsd) / LAMPORTS_PER_SOL,
      solPriceUsd,
      false,
    ),
  ];

  const entryOverheadUsd = components.reduce((total, item) => total + item.usd, 0);
  const refundableUsd = components
    .filter((item) => item.refundable)
    .reduce((total, item) => total + item.usd, 0);
  const sunkUsd = entryOverheadUsd - refundableUsd;
  let dominant: OverheadComponent | null = null;
  for (const item of components) {
    if (item.usd > 0 && (dominant === null || item.usd > dominant.usd)) dominant = item;
  }
  const feeConversionUsd =
    nonNegative(input.feeConversionNotionalUsd) > 0
      ? feeConversion.feeUsd + feeConversion.hopUsd + feeConversion.impactUsd
      : 0;

  return {
    ticketSizeUsd,
    solPriceUsd,
    components,
    entryOverheadUsd,
    refundableUsd,
    sunkUsd,
    dominantComponent: dominant?.id ?? null,
    dominantSharePct:
      dominant !== null && entryOverheadUsd > 0 ? (dominant.usd / entryOverheadUsd) * 100 : null,
    overheadShareOfTicketPct: ticketSizeUsd > 0 ? (entryOverheadUsd / ticketSizeUsd) * 100 : null,
    sunkShareOfTicketPct: ticketSizeUsd > 0 ? (sunkUsd / ticketSizeUsd) * 100 : null,
    feeConversionUsd,
    roundTripOverheadUsd: entryOverheadUsd + feeConversionUsd,
  };
}

export interface OverheadReductionScenario {
  readonly id: string;
  readonly label: string;
  /** Estimated USD saved per trade relative to the baseline input. */
  readonly savingUsdPerTrade: number;
  readonly detail: string;
}

export interface OverheadReductionOptions {
  /** Prep-swap input buffer in the baseline, bps (default 100). */
  readonly prepBufferBps?: number | undefined;
  /** Target prep-swap buffer when the buffer-trim scenario is applied, bps. */
  readonly targetPrepBufferBps?: number | undefined;
  /** Tighter per-tx priority-fee cap considered by the clamp scenario. */
  readonly tighterPriorityFeeCapLamports?: number | undefined;
}

function prepBufferSavingUsd(
  input: OverheadModelInput,
  baselineBufferBps: number,
  targetBufferBps: number,
): number {
  const notional = nonNegative(input.prepSwapNotionalUsd);
  if (notional <= 0) return 0;
  const deltaBps = Math.max(0, baselineBufferBps - targetBufferBps);
  if (deltaBps <= 0) return 0;
  const poolFeeBps = positiveBps(input.poolFeeBps, DEFAULT_POOL_FEE_BPS);
  const hops = finiteIntegerAtLeast(input.prepRouteHops, 1);
  const impactBps = positiveBps(input.prepPriceImpactBps, 0);
  const extraNotional = (notional * deltaBps) / 10_000;
  return (extraNotional * (poolFeeBps * hops + impactBps)) / 10_000;
}

/**
 * Per-trade saving estimates for the opt-in levers. Each scenario is priced
 * against the same baseline input (nothing is mutated, no default changes).
 */
export function overheadReductionScenarios(
  input: OverheadModelInput,
  options: OverheadReductionOptions = {},
): ReadonlyArray<OverheadReductionScenario> {
  const poolFeeBps = positiveBps(input.poolFeeBps, DEFAULT_POOL_FEE_BPS);
  const prepNotional = nonNegative(input.prepSwapNotionalUsd);
  const prepHops = finiteIntegerAtLeast(input.prepRouteHops, 1);
  const baselineBuffer = positiveBps(options.prepBufferBps ?? input.prepBufferBps, 100);
  const targetBuffer = positiveBps(options.targetPrepBufferBps, 25);

  const directRouteSaving = ((prepHops - 1) * prepNotional * poolFeeBps) / 10_000;
  const bufferSaving = prepBufferSavingUsd(input, baselineBuffer, targetBuffer);

  const priorityPerTx = clampedPriorityFeeLamports({
    microLamports: input.priorityFeeMicroLamports,
    computeUnitLimit: input.computeUnitLimit,
    maxFeeLamports: input.maxPriorityFeeLamports,
  });
  const txCount = finiteIntegerAtLeast(
    input.entryTxCount,
    1 + finiteIntegerAtLeast(input.prepSwapCount, 0),
  );
  const tighterCap =
    options.tighterPriorityFeeCapLamports != null &&
    Number.isFinite(options.tighterPriorityFeeCapLamports) &&
    options.tighterPriorityFeeCapLamports >= 0
      ? options.tighterPriorityFeeCapLamports
      : 20_000;
  const tightPerTx = clampedPriorityFeeLamports({
    microLamports: input.priorityFeeMicroLamports,
    computeUnitLimit: input.computeUnitLimit,
    maxFeeLamports: tighterCap,
  });
  const solPriceUsd = nonNegative(input.solPriceUsd);
  const prioritySaving =
    (((priorityPerTx - tightPerTx) * txCount) / LAMPORTS_PER_SOL) * solPriceUsd;

  return [
    {
      id: "single-hop-routes",
      label: "Single-hop (direct) prep-swap routes",
      savingUsdPerTrade: directRouteSaving,
      detail:
        `Avoids ${Math.max(0, prepHops - 1)} extra entry-prep hop(s) at ${poolFeeBps} bps each. ` +
        "Fee-conversion swaps are not covered by the entry-prep routing option.",
    },
    {
      id: "trim-prep-buffer",
      label: "Trim the 1% prep-swap input buffer",
      savingUsdPerTrade: bufferSaving,
      detail: `Reduces the over-swap buffer from ${baselineBuffer} to ${targetBuffer} bps.`,
    },
    {
      id: "priority-fee-clamp",
      label: "Priority-fee clamp",
      savingUsdPerTrade: prioritySaving,
      detail:
        `Caps the per-tx priority fee at ${tighterCap} lamports (baseline ${priorityPerTx} lamports/tx). ` +
        "Zero when priority fees are disabled (the shipped default).",
    },
  ];
}

/** Overhead as a share of the ticket, or null when the ticket is not positive. */
export function overheadShareOfTicketPct(
  overheadUsd: number,
  ticketSizeUsd: number,
): number | null {
  if (!(ticketSizeUsd > 0) || !Number.isFinite(ticketSizeUsd)) return null;
  if (!Number.isFinite(overheadUsd) || overheadUsd < 0) return null;
  return (overheadUsd / ticketSizeUsd) * 100;
}

/** Smallest ticket that keeps `overheadUsd` at or below `maxSharePct` of it. */
export function requiredTicketUsdForOverheadShare(
  overheadUsd: number,
  maxSharePct: number,
): number | null {
  if (!(overheadUsd > 0) || !Number.isFinite(overheadUsd)) return null;
  if (!(maxSharePct > 0) || !Number.isFinite(maxSharePct)) return null;
  return overheadUsd / (maxSharePct / 100);
}
