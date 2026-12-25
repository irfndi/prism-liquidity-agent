/**
 * Small-book unit economics helpers (issue #590): pure, additive, and
 * accounting-neutral.
 *
 * - SOL-aware idle capital: values USDC at par, priced SPL holdings, and free
 *   native SOL after the gas/fee reserve. Unknown prices contribute 0 (fail
 *   closed, never a fabricated USD figure). Paper mode keeps its cash ledger.
 * - Entry-overhead decomposition: separates fixed refundable rent from sunk
 *   costs when ENTER/EXIT event metadata carries the components; live adapter
 *   overhead that bundles rent + entry tx + wrap stays explicitly unallocated
 *   rather than guessed. Never feeds realized PnL or the audit identity.
 * - Fee-efficiency metrics: capital deployed %, gross fee yield on deployed
 *   capital, and net-after-cost PnL %.
 */

import { z } from "zod";
import { GAS_RESERVE_LAMPORTS, SOL_MINT, USDC_MINT } from "./constants.js";
import { freeEntrySolLamports } from "./entry-sol-budget.js";
import { hasMeasuredEntryOverhead } from "./pnl.js";
import type { JsonValue } from "./types.js";

// ─── SOL-aware idle capital ─────────────────────────────────────────────────

interface IdleHolding {
  readonly amountAtomic: bigint;
  readonly decimals: number;
}

interface IdleCapitalInput {
  readonly paperTrading: boolean;
  /** Paper cash ledger after entry debits and exit credits (paper mode). */
  readonly paperCashUsd?: number | null | undefined;
  /** Live SPL wallet holdings; USDC is always valued at par. */
  readonly holdings?: ReadonlyMap<string, IdleHolding> | undefined;
  /**
   * Live USD prices per mint (the caller's live cycle price map). A mint
   * missing from the map, or with a non-finite/non-positive price, contributes
   * 0 — unknown price fails closed.
   */
  readonly prices?: ReadonlyMap<string, number> | undefined;
  /** Native SOL lamports before the gas/fee reserve (plain live mode). */
  readonly nativeSolLamports?: bigint | null | undefined;
  /** Gas/fee reserve lamports; defaults to GAS_RESERVE_LAMPORTS. */
  readonly gasReserveLamports?: bigint | null | undefined;
  /** Pre-computed free SOL lamports (SOL-funded cycle budget); wins over balance. */
  readonly freeNativeSolLamports?: bigint | null | undefined;
}

interface IdleCapitalBreakdown {
  readonly paperTrading: boolean;
  readonly idleCapitalUsd: number;
  readonly paperCashUsd: number;
  readonly usdcUsd: number;
  readonly splUsd: number;
  readonly solUsd: number;
  readonly freeSolLamports: bigint;
  readonly solPriceKnown: boolean;
  readonly unpricedMints: ReadonlyArray<string>;
}

function usablePrice(price: number | undefined): number | null {
  if (price === undefined || !Number.isFinite(price) || price <= 0) return null;
  return price;
}

function nonNegative(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Atomic amount to decimal units without Number(bigint) precision loss. */
function atomicToUnits(amountAtomic: bigint, decimals: number): number {
  if (amountAtomic <= 0n) return 0;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) return 0;
  const base = 10n ** BigInt(decimals);
  const units = Number(amountAtomic / base) + Number(amountAtomic % base) / Number(base);
  return nonNegative(units);
}

function resolveFreeSolLamports(input: IdleCapitalInput): bigint {
  if (input.freeNativeSolLamports != null) {
    return input.freeNativeSolLamports > 0n ? input.freeNativeSolLamports : 0n;
  }
  const native = input.nativeSolLamports ?? 0n;
  if (native <= 0n) return 0n;
  const reserve =
    input.gasReserveLamports != null && input.gasReserveLamports >= 0n
      ? input.gasReserveLamports
      : GAS_RESERVE_LAMPORTS;
  return freeEntrySolLamports(native, reserve);
}

function paperIdleBreakdown(paperCashUsd: number | null | undefined): IdleCapitalBreakdown {
  const cash = nonNegative(paperCashUsd);
  return {
    paperTrading: true,
    idleCapitalUsd: cash,
    paperCashUsd: cash,
    usdcUsd: 0,
    splUsd: 0,
    solUsd: 0,
    freeSolLamports: 0n,
    solPriceKnown: false,
    unpricedMints: [],
  };
}

interface SplIdleTotals {
  readonly usdcUsd: number;
  readonly splUsd: number;
  readonly unpricedMints: ReadonlyArray<string>;
}

function collectSplIdle(
  holdings: ReadonlyMap<string, IdleHolding> | undefined,
  prices: ReadonlyMap<string, number> | undefined,
): SplIdleTotals {
  let usdcUsd = 0;
  let splUsd = 0;
  const unpricedMints: string[] = [];
  for (const [mint, holding] of holdings ?? []) {
    if (holding.amountAtomic <= 0n) continue;
    const units = atomicToUnits(holding.amountAtomic, holding.decimals);
    if (units <= 0) continue;
    if (mint === USDC_MINT) {
      usdcUsd += units;
      continue;
    }
    const price = usablePrice(prices?.get(mint));
    if (price === null) {
      unpricedMints.push(mint);
      continue;
    }
    splUsd += units * price;
  }
  return { usdcUsd: nonNegative(usdcUsd), splUsd: nonNegative(splUsd), unpricedMints };
}

interface SolIdleTotals {
  readonly freeSolLamports: bigint;
  readonly solUsd: number;
  readonly solPriceKnown: boolean;
}

function solIdleTotals(input: IdleCapitalInput): SolIdleTotals {
  const freeSolLamports = resolveFreeSolLamports(input);
  const solPrice = usablePrice(input.prices?.get(SOL_MINT));
  const solPriceKnown = solPrice !== null;
  const solUsd =
    freeSolLamports > 0n && solPrice !== null ? atomicToUnits(freeSolLamports, 9) * solPrice : 0;
  return { freeSolLamports, solUsd: nonNegative(solUsd), solPriceKnown };
}

/**
 * Decomposed idle-capital valuation. Live: USDC at par + priced SPL holdings
 * + free native SOL (balance minus gas/fee reserve, or the remaining SOL-funded
 * cycle budget) at the live SOL price. Unknown prices contribute 0. Paper:
 * the paper cash ledger (existing path, unchanged).
 */
export function computeIdleCapitalBreakdown(input: IdleCapitalInput): IdleCapitalBreakdown {
  if (input.paperTrading) return paperIdleBreakdown(input.paperCashUsd);
  const spl = collectSplIdle(input.holdings, input.prices);
  const sol = solIdleTotals(input);
  return {
    paperTrading: false,
    idleCapitalUsd: nonNegative(spl.usdcUsd + spl.splUsd + sol.solUsd),
    paperCashUsd: 0,
    usdcUsd: spl.usdcUsd,
    splUsd: spl.splUsd,
    solUsd: sol.solUsd,
    freeSolLamports: sol.freeSolLamports,
    solPriceKnown: sol.solPriceKnown,
    unpricedMints: spl.unpricedMints,
  };
}

// ─── Entry-overhead decomposition (refundable rent vs sunk costs) ────────────

const PrepReceiptSchema = z.object({
  inputUsd: z.number().finite().nullable().optional(),
  acquiredUsd: z.number().finite().nullable().optional(),
  feeUsd: z.number().finite().nullable().optional(),
});

const OverheadMetadataSchema = z.object({
  entryOverheadUsd: z.number().finite().nullable().optional(),
  adapterOverheadUsd: z.number().finite().nullable().optional(),
  prepCostUsd: z.number().finite().nullable().optional(),
  prepReceipts: z.array(PrepReceiptSchema).optional(),
  entrySwapCostUsd: z.number().finite().nullable().optional(),
  entryTxGasUsd: z.number().finite().nullable().optional(),
  entryPriorityFeeUsd: z.number().finite().nullable().optional(),
  rentLockLamports: z.number().finite().nullable().optional(),
  rentLockUsd: z.number().finite().nullable().optional(),
  rentLockRefundUsd: z.number().finite().nullable().optional(),
});

type ParsedOverheadMetadata = z.infer<typeof OverheadMetadataSchema>;

type OverheadDecompositionBasis =
  | "paper_metadata"
  | "live_metadata"
  | "generic_metadata"
  | "position_only"
  | "unmeasured";

interface OverheadComponents {
  /** Live entry-prep swap slippage + Jupiter fees (measured, sunk). */
  readonly prepCostUsd: number | null;
  /** Live adapter SOL delta: rent + entry tx fee + wSOL wrap (mixed). */
  readonly adapterOverheadUsd: number | null;
  readonly entrySwapCostUsd: number | null;
  readonly entryTxGasUsd: number | null;
  readonly entryPriorityFeeUsd: number | null;
  readonly rentLockUsd: number | null;
  readonly rentLockRefundUsd: number | null;
}

export interface OverheadDecomposition {
  readonly basis: OverheadDecompositionBasis;
  /** True when refundable rent + sunk cost + unallocated are all resolved. */
  readonly complete: boolean;
  /** Stored entry-overhead figure (paper: non-refundable; live: all-in cash out). */
  readonly storedOverheadUsd: number | null;
  /** Known sunk costs (entry prep slippage/fees + tx/priority where split). */
  readonly sunkCostUsd: number | null;
  /** Measured refundable rent lock / rent refund. */
  readonly refundableRentUsd: number | null;
  /** Overhead bundled in adapter metadata that could not be split. */
  readonly unallocatedOverheadUsd: number | null;
  /** Total cash out beyond the deposit (sunk + refundable rent). */
  readonly totalCashOutUsd: number | null;
  readonly components: OverheadComponents;
}

interface OverheadDecompositionInput {
  readonly entryOverheadUsd?: number | null | undefined;
  readonly enterMetadata?: string | null | undefined;
  readonly exitMetadata?: string | null | undefined;
}

function parseMetadataRecord(raw: string | null | undefined): ParsedOverheadMetadata | null {
  if (raw == null || raw.length === 0) return null;
  try {
    // SAFETY: JSON.parse returns JSON-shaped data; Zod validates the metadata contract below.
    const parsed = JSON.parse(raw) as JsonValue;
    const result = OverheadMetadataSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function validNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
}

function pickNumber(...values: ReadonlyArray<number | null | undefined>): number | null {
  for (const value of values) {
    const valid = validNumber(value);
    if (valid !== null) return valid;
  }
  return null;
}

function receiptCostUsd(receipt: z.infer<typeof PrepReceiptSchema>): number | null {
  if (receipt.inputUsd == null || receipt.acquiredUsd == null || receipt.feeUsd == null) {
    return null;
  }
  if (
    !Number.isFinite(receipt.inputUsd) ||
    !Number.isFinite(receipt.acquiredUsd) ||
    !Number.isFinite(receipt.feeUsd)
  ) {
    return null;
  }
  return Math.max(0, receipt.inputUsd - receipt.acquiredUsd) + receipt.feeUsd;
}

function prepCostFromReceipts(meta: ParsedOverheadMetadata | null): number | null {
  const receipts = meta?.prepReceipts;
  if (receipts === undefined) return null;
  let total = 0;
  for (const receipt of receipts) {
    const cost = receiptCostUsd(receipt);
    if (cost === null) return null;
    total += cost;
  }
  return Number.isFinite(total) && total >= 0 ? total : null;
}

const EMPTY_OVERHEAD_METADATA: ParsedOverheadMetadata = {};

function readComponents(
  enterInput: ParsedOverheadMetadata | null,
  exitInput: ParsedOverheadMetadata | null,
): OverheadComponents {
  const enter = enterInput ?? EMPTY_OVERHEAD_METADATA;
  const exit = exitInput ?? EMPTY_OVERHEAD_METADATA;
  const directPrep = pickNumber(enter.prepCostUsd, exit.prepCostUsd);
  const receiptPrep = prepCostFromReceipts(enterInput) ?? prepCostFromReceipts(exitInput);
  return {
    prepCostUsd: directPrep ?? receiptPrep,
    adapterOverheadUsd: pickNumber(enter.adapterOverheadUsd, exit.adapterOverheadUsd),
    entrySwapCostUsd: pickNumber(enter.entrySwapCostUsd, exit.entrySwapCostUsd),
    entryTxGasUsd: pickNumber(enter.entryTxGasUsd, exit.entryTxGasUsd),
    entryPriorityFeeUsd: pickNumber(enter.entryPriorityFeeUsd, exit.entryPriorityFeeUsd),
    rentLockUsd: pickNumber(enter.rentLockUsd, exit.rentLockUsd),
    rentLockRefundUsd: pickNumber(enter.rentLockRefundUsd, exit.rentLockRefundUsd),
  };
}

function isPaperMetadata(meta: ParsedOverheadMetadata | null): boolean {
  if (meta === null) return false;
  return (
    meta.entrySwapCostUsd !== undefined ||
    meta.entryTxGasUsd !== undefined ||
    meta.entryPriorityFeeUsd !== undefined ||
    meta.rentLockLamports !== undefined ||
    meta.rentLockUsd !== undefined ||
    meta.rentLockRefundUsd !== undefined
  );
}

function isLiveMetadata(meta: ParsedOverheadMetadata | null): boolean {
  if (meta === null) return false;
  return (
    meta.adapterOverheadUsd !== undefined ||
    meta.prepCostUsd !== undefined ||
    meta.prepReceipts !== undefined
  );
}

function metadataStoredOverhead(
  enter: ParsedOverheadMetadata | null,
  exit: ParsedOverheadMetadata | null,
): number | null {
  return pickNumber(enter?.entryOverheadUsd, exit?.entryOverheadUsd);
}

function isMeasuredOverhead(value: number | null | undefined): value is number {
  return hasMeasuredEntryOverhead(value);
}

function positionStoredOverhead(value: number | null | undefined): number | null {
  return isMeasuredOverhead(value) ? value : null;
}

function sumKnown(values: ReadonlyArray<number | null>): number | null {
  let total = 0;
  let known = 0;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    known += 1;
  }
  return known > 0 ? total : null;
}

function paperSunkCost(components: OverheadComponents): number | null {
  return sumKnown([
    components.entrySwapCostUsd,
    components.entryTxGasUsd,
    components.entryPriorityFeeUsd,
  ]);
}

function paperUnallocatedOverhead(
  metadataOverhead: number | null,
  storedOverheadUsd: number | null,
  sunkCostUsd: number | null,
): number {
  const base = metadataOverhead ?? storedOverheadUsd ?? 0;
  return Math.max(0, base - (sunkCostUsd ?? 0));
}

function isCompletePaperDecomposition(
  refundableRentUsd: number | null,
  sunkCostUsd: number | null,
  unallocatedOverheadUsd: number,
): boolean {
  return refundableRentUsd !== null && sunkCostUsd !== null && unallocatedOverheadUsd <= 1e-9;
}

function paperTotalCashOut(
  storedOverheadUsd: number | null,
  refundableRentUsd: number | null,
): number | null {
  if (storedOverheadUsd === null || refundableRentUsd === null) return null;
  return storedOverheadUsd + refundableRentUsd;
}

function decomposePaperOverhead(
  metadataOverhead: number | null,
  components: OverheadComponents,
): OverheadDecomposition {
  const sunkCostUsd = paperSunkCost(components) ?? metadataOverhead;
  const storedOverheadUsd = metadataOverhead ?? sunkCostUsd;
  const refundableRentUsd = components.rentLockRefundUsd ?? components.rentLockUsd;
  const unallocatedOverheadUsd = paperUnallocatedOverhead(
    metadataOverhead,
    storedOverheadUsd,
    sunkCostUsd,
  );
  return {
    basis: "paper_metadata",
    complete: isCompletePaperDecomposition(refundableRentUsd, sunkCostUsd, unallocatedOverheadUsd),
    storedOverheadUsd,
    sunkCostUsd,
    refundableRentUsd,
    unallocatedOverheadUsd,
    totalCashOutUsd: paperTotalCashOut(storedOverheadUsd, refundableRentUsd),
    components,
  };
}

function liveAdapterOverhead(
  metadataOverhead: number | null,
  components: OverheadComponents,
): number | null {
  if (components.adapterOverheadUsd !== null) return components.adapterOverheadUsd;
  if (metadataOverhead === null || components.prepCostUsd === null) return null;
  return Math.max(0, metadataOverhead - components.prepCostUsd);
}

function explicitRentLiveDecomposition(
  storedOverheadUsd: number | null,
  prepCostUsd: number,
  adapterOverheadUsd: number,
  explicitRentUsd: number,
  components: OverheadComponents,
): OverheadDecomposition | null {
  if (adapterOverheadUsd < explicitRentUsd) return null;
  return {
    basis: "live_metadata",
    complete: true,
    storedOverheadUsd,
    sunkCostUsd: prepCostUsd + (adapterOverheadUsd - explicitRentUsd),
    refundableRentUsd: explicitRentUsd,
    unallocatedOverheadUsd: 0,
    totalCashOutUsd: storedOverheadUsd,
    components,
  };
}

function liveStoredOverhead(
  metadataOverhead: number | null,
  adapter: number | null,
  prepCostUsd: number | null,
): number | null {
  if (metadataOverhead !== null) return metadataOverhead;
  if (adapter === null && prepCostUsd === null) return null;
  return (adapter ?? 0) + (prepCostUsd ?? 0);
}

function decomposeLiveOverhead(
  metadataOverhead: number | null,
  components: OverheadComponents,
): OverheadDecomposition {
  const prepCostUsd = components.prepCostUsd;
  const adapter = liveAdapterOverhead(metadataOverhead, components);
  const storedOverheadUsd = liveStoredOverhead(metadataOverhead, adapter, prepCostUsd);
  const explicitRent = components.rentLockRefundUsd ?? components.rentLockUsd;
  if (explicitRent !== null && adapter !== null && prepCostUsd !== null) {
    const complete = explicitRentLiveDecomposition(
      storedOverheadUsd,
      prepCostUsd,
      adapter,
      explicitRent,
      components,
    );
    if (complete !== null) return complete;
  }
  return {
    basis: "live_metadata",
    complete: false,
    storedOverheadUsd,
    sunkCostUsd: prepCostUsd,
    refundableRentUsd: null,
    unallocatedOverheadUsd: adapter,
    totalCashOutUsd: storedOverheadUsd,
    components,
  };
}

function decomposeGenericOverhead(
  metadataOverhead: number | null,
  stored: number | null,
  components: OverheadComponents,
): OverheadDecomposition {
  if (metadataOverhead !== null && metadataOverhead > 0) {
    return {
      basis: "generic_metadata",
      complete: false,
      storedOverheadUsd: metadataOverhead,
      sunkCostUsd: null,
      refundableRentUsd: null,
      unallocatedOverheadUsd: metadataOverhead,
      totalCashOutUsd: metadataOverhead,
      components,
    };
  }
  if (stored !== null) {
    return {
      basis: "position_only",
      complete: false,
      storedOverheadUsd: stored,
      sunkCostUsd: null,
      refundableRentUsd: null,
      unallocatedOverheadUsd: stored,
      totalCashOutUsd: stored,
      components,
    };
  }
  return {
    basis: "unmeasured",
    complete: false,
    storedOverheadUsd: null,
    sunkCostUsd: null,
    refundableRentUsd: null,
    unallocatedOverheadUsd: null,
    totalCashOutUsd: null,
    components,
  };
}

/**
 * Decompose entry overhead into fixed refundable rent vs sunk costs where the
 * metadata supports it. Paper ENTER/EXIT metadata carries the exact component
 * split (rent lock/refund, swap, tx, priority); live metadata separates prep
 * swap slippage (`prepCostUsd`) from adapter SOL delta (rent + entry tx + wrap)
 * but does not split the adapter portion, so it is reported as unallocated and
 * `complete: false`. Legacy rows fall back to the stored total as unallocated
 * or to `unmeasured`. Pure and additive: never changes realized PnL.
 */
function decomposeEntryOverhead(input: OverheadDecompositionInput): OverheadDecomposition {
  const enter = parseMetadataRecord(input.enterMetadata);
  const exit = parseMetadataRecord(input.exitMetadata);
  const components = readComponents(enter, exit);
  const metadataOverhead = metadataStoredOverhead(enter, exit);
  const stored = metadataOverhead ?? positionStoredOverhead(input.entryOverheadUsd);
  if (isLiveMetadata(enter) || isLiveMetadata(exit)) {
    return decomposeLiveOverhead(metadataOverhead ?? stored, components);
  }
  if (isPaperMetadata(enter) || isPaperMetadata(exit)) {
    return decomposePaperOverhead(metadataOverhead ?? stored, components);
  }
  return decomposeGenericOverhead(metadataOverhead, stored, components);
}

interface OverheadEventInput {
  readonly event: string;
  readonly metadata: string | null;
}

/** Pull the first ENTER/EXIT event metadata for one position and decompose it. */
export function decomposeEntryOverheadFromEvents(input: {
  readonly entryOverheadUsd?: number | null | undefined;
  readonly events?: ReadonlyArray<OverheadEventInput> | undefined;
}): OverheadDecomposition {
  let enterMetadata: string | null | undefined;
  let exitMetadata: string | null | undefined;
  for (const event of input.events ?? []) {
    if (event.event === "ENTER" && enterMetadata === undefined) enterMetadata = event.metadata;
    if (event.event === "EXIT" && exitMetadata === undefined) exitMetadata = event.metadata;
  }
  return decomposeEntryOverhead({
    entryOverheadUsd: input.entryOverheadUsd,
    enterMetadata,
    exitMetadata,
  });
}

interface OverheadDecompositionSummary {
  readonly rows: number;
  readonly completeRows: number;
  readonly partialRows: number;
  readonly unmeasuredRows: number;
  readonly totalRefundableRentUsd: number;
  readonly totalSunkCostUsd: number;
  readonly totalUnallocatedOverheadUsd: number;
  readonly avgRefundableRentUsd: number | null;
  readonly avgSunkCostUsd: number | null;
  readonly avgUnallocatedOverheadUsd: number | null;
}

interface DecompositionAccumulator {
  completeRows: number;
  unmeasuredRows: number;
  refundableTotal: number;
  refundableCount: number;
  sunkTotal: number;
  sunkCount: number;
  unallocatedTotal: number;
  unallocatedCount: number;
}

function accumulateDecomposition(
  acc: DecompositionAccumulator,
  row: OverheadDecomposition | null | undefined,
): void {
  if (row == null || row.basis === "unmeasured") {
    acc.unmeasuredRows += 1;
    return;
  }
  if (row.complete) acc.completeRows += 1;
  if (row.refundableRentUsd !== null) {
    acc.refundableTotal += row.refundableRentUsd;
    acc.refundableCount += 1;
  }
  if (row.sunkCostUsd !== null) {
    acc.sunkTotal += row.sunkCostUsd;
    acc.sunkCount += 1;
  }
  if (row.unallocatedOverheadUsd !== null) {
    acc.unallocatedTotal += row.unallocatedOverheadUsd;
    acc.unallocatedCount += 1;
  }
}

function averageOf(total: number, count: number): number | null {
  return count > 0 ? total / count : null;
}

/** Aggregate decomposition counts and averages over rows (null when unmeasured). */
export function summarizeOverheadDecomposition(
  rows: ReadonlyArray<OverheadDecomposition | null | undefined>,
): OverheadDecompositionSummary {
  const acc: DecompositionAccumulator = {
    completeRows: 0,
    unmeasuredRows: 0,
    refundableTotal: 0,
    refundableCount: 0,
    sunkTotal: 0,
    sunkCount: 0,
    unallocatedTotal: 0,
    unallocatedCount: 0,
  };
  for (const row of rows) accumulateDecomposition(acc, row);
  const presentRows = rows.length - acc.unmeasuredRows;
  return {
    rows: rows.length,
    completeRows: acc.completeRows,
    partialRows: presentRows - acc.completeRows,
    unmeasuredRows: acc.unmeasuredRows,
    totalRefundableRentUsd: acc.refundableTotal,
    totalSunkCostUsd: acc.sunkTotal,
    totalUnallocatedOverheadUsd: acc.unallocatedTotal,
    avgRefundableRentUsd: averageOf(acc.refundableTotal, acc.refundableCount),
    avgSunkCostUsd: averageOf(acc.sunkTotal, acc.sunkCount),
    avgUnallocatedOverheadUsd: averageOf(acc.unallocatedTotal, acc.unallocatedCount),
  };
}

// ─── Fee efficiency metrics ─────────────────────────────────────────────────

interface FeeEfficiencyInput {
  /** Capital actually deployed for the cohort (closed deposits or live deployed). */
  readonly deployedCapitalUsd: number | null | undefined;
  /** Book equity, when known, for capital-deployed %. */
  readonly totalEquityUsd?: number | null | undefined;
  readonly claimedFeesUsd: number | null | undefined;
  readonly netAfterCostPnlUsd: number | null | undefined;
}

interface FeeEfficiencyMetrics {
  /** deployed / equity × 100; null when either side is unknown/non-positive. */
  readonly capitalDeployedPct: number | null;
  /** gross claimed fees / deployed capital × 100; null when unknown. */
  readonly grossFeeYieldOnDeployedPct: number | null;
  readonly netAfterCostPnlUsd: number | null;
  /** net-after-cost PnL / deployed capital × 100; null when unknown. */
  readonly netAfterCostPnlPct: number | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function positiveOrNull(value: number | null | undefined): number | null {
  const finite = finiteOrNull(value);
  return finite !== null && finite > 0 ? finite : null;
}

function ratioPct(numerator: number | null, denominator: number | null): number | null {
  return numerator !== null && denominator !== null ? (numerator / denominator) * 100 : null;
}

export function computeFeeEfficiency(input: FeeEfficiencyInput): FeeEfficiencyMetrics {
  const deployed = positiveOrNull(input.deployedCapitalUsd);
  const equity = positiveOrNull(input.totalEquityUsd);
  const fees = finiteOrNull(input.claimedFeesUsd);
  const net = finiteOrNull(input.netAfterCostPnlUsd);
  return {
    capitalDeployedPct: ratioPct(deployed, equity),
    grossFeeYieldOnDeployedPct: ratioPct(fees, deployed),
    netAfterCostPnlUsd: net,
    netAfterCostPnlPct: ratioPct(net, deployed),
  };
}
