/**
 * Replay execution-cost model: entry overhead, exit settlement shortfall and
 * chunking, rent lock, conditional fee conversion. Pure functions of
 * `BacktestConfig` plus the position's entry timestamp.
 */
import {
  DEFAULT_FEE_CONVERSION_COST_PCT,
  DEFAULT_MAX_EXIT_IMPACT_PCT,
  DEFAULT_PAPER_EXIT_SHORTFALL_BPS,
  DEFAULT_PAPER_PRIORITY_FEE_USD,
  DEFAULT_PAPER_RENT_LOCK_LAMPORTS,
  DEFAULT_PAPER_SWAP_COST_PCT,
  DEFAULT_PAPER_TX_COST_USD,
  DEFAULT_SOL_PRICE_USD,
  isMajorLeg,
  modelEntryOverhead,
  modelExitSettlementShortfall,
  modelFeeConversionCost,
  resolveNonMajorLegValueUsd,
  type EntryOverhead,
} from "../../engine/execution-reality.js";
import type { BacktestConfig, HistoryTick } from "./types.js";

export function slippageMultiplier(cfg: BacktestConfig): number {
  const raw = cfg.slippageMultiplier;
  return raw !== undefined && Number.isFinite(raw) && raw > 0 ? raw : 1;
}

export function feeHaircutScale(cfg: BacktestConfig): number {
  const raw = cfg.feeHaircutPct;
  return raw !== undefined && Number.isFinite(raw) ? Math.min(Math.max(1 - raw, 0), 1) : 1;
}

export function paperSwapCostPct(cfg: BacktestConfig): number {
  return (cfg.paperSwapCostPct ?? DEFAULT_PAPER_SWAP_COST_PCT) * slippageMultiplier(cfg);
}

export interface CostSplit {
  readonly total: number;
  readonly slippage: number;
  readonly gasAndRent: number;
}

export function splitLegacyCost(
  cfg: BacktestConfig,
  notionalUsd: number,
  costBps: number | undefined,
  includeFixed: boolean,
): CostSplit {
  const rateBps = costBps !== undefined && Number.isFinite(costBps) && costBps >= 0 ? costBps : 0;
  const bpsCost = Math.max(0, notionalUsd) * (rateBps / 10_000);
  const fixedCost =
    includeFixed &&
    cfg.fixedActionCostUsd !== undefined &&
    Number.isFinite(cfg.fixedActionCostUsd) &&
    cfg.fixedActionCostUsd >= 0
      ? cfg.fixedActionCostUsd
      : 0;
  return { total: bpsCost + fixedCost, slippage: bpsCost, gasAndRent: fixedCost };
}

export function entryCostIsLegacy(cfg: BacktestConfig): boolean {
  return cfg.entryCostBps !== undefined || cfg.fixedActionCostUsd !== undefined;
}

export function exitCostIsLegacy(cfg: BacktestConfig): boolean {
  return cfg.exitCostBps !== undefined || cfg.fixedActionCostUsd !== undefined;
}

export interface EntryExecution {
  readonly nonRefundable: CostSplit;
  readonly rentLockUsd: number;
  readonly totalCashOutUsd: number;
  readonly model: EntryOverhead | null;
}

/** W3-FIDELITY entry overhead: shared model by default; legacy flags override. */
export function resolveEntryExecution(
  cfg: BacktestConfig,
  notionalUsd: number,
  singleSidedDeposit = false,
): EntryExecution {
  if (entryCostIsLegacy(cfg)) {
    const split = splitLegacyCost(cfg, notionalUsd, cfg.entryCostBps, true);
    return {
      nonRefundable: split,
      rentLockUsd: 0,
      totalCashOutUsd: split.total,
      model: null,
    };
  }
  const model = modelEntryOverhead({
    positionSizeUsd: notionalUsd,
    swapCostPct: paperSwapCostPct(cfg),
    txCostUsd: cfg.paperTxCostUsd ?? DEFAULT_PAPER_TX_COST_USD,
    priorityFeeUsd: cfg.paperPriorityFeeUsd ?? DEFAULT_PAPER_PRIORITY_FEE_USD,
    rentLockLamports: cfg.paperRentLockLamports ?? DEFAULT_PAPER_RENT_LOCK_LAMPORTS,
    solPriceUsd: cfg.solPriceUsd ?? DEFAULT_SOL_PRICE_USD,
    swapRequired: !singleSidedDeposit,
  });
  const split: CostSplit = {
    total: model.nonRefundableUsd,
    slippage: model.swapCostUsd,
    gasAndRent: model.txGasUsd + model.priorityFeeUsd,
  };
  return {
    nonRefundable: split,
    rentLockUsd: model.rentLockUsd,
    totalCashOutUsd: model.nonRefundableUsd + model.rentLockUsd,
    model,
  };
}

export interface ExitExecution {
  readonly total: number;
  readonly slippage: number;
  readonly gasAndRent: number;
  readonly shortfallBps: number;
  readonly shortfallUsd: number;
  readonly chunks: number;
}

/**
 * W3-FIDELITY exit costs. Default: shared execution-reality model —
 * non-major-leg settlement shortfall + dyadic chunking + exit tx +
 * harvest + conditional fee conversion; explicit bps/fixed flags keep the
 * legacy sweep override.
 */
// oxlint-disable-next-line complexity -- exit cost composition with optional held-leg override.
export function resolveExitExecution(
  cfg: BacktestConfig,
  args: {
    readonly exitNotionalUsd: number;
    readonly grossFeesUsd: number;
    readonly tickTimestampMs: number;
    readonly entryTimestampMs: number;
    readonly pool: HistoryTick["pool"];
    /** Actual held non-major leg USD when the caller models the exit shape. */
    readonly nonMajorLegValueUsd?: number | undefined;
  },
): ExitExecution {
  if (exitCostIsLegacy(cfg)) {
    const split = splitLegacyCost(cfg, args.exitNotionalUsd, cfg.exitCostBps, true);
    return {
      total: split.total,
      slippage: split.slippage,
      gasAndRent: split.gasAndRent,
      shortfallBps: 0,
      shortfallUsd: 0,
      chunks: 1,
    };
  }
  const ageDays =
    args.entryTimestampMs > 0
      ? Math.max(0, (args.tickTimestampMs - args.entryTimestampMs) / 86_400_000)
      : 0;
  const pool = args.pool;
  const nonMajorLegUsd =
    args.nonMajorLegValueUsd ??
    resolveNonMajorLegValueUsd({
      positionValueUsd: args.exitNotionalUsd,
      tokenXSymbol: pool.tokenXSymbol,
      tokenYSymbol: pool.tokenYSymbol,
    });
  const txCostUsd = cfg.paperTxCostUsd ?? DEFAULT_PAPER_TX_COST_USD;
  const exitModel = modelExitSettlementShortfall({
    positionValueUsd: args.exitNotionalUsd,
    nonMajorLegValueUsd: nonMajorLegUsd,
    poolTvlUsd: pool.tvlUsd,
    binStep: pool.binStep,
    swapCostPct: paperSwapCostPct(cfg),
    baseShortfallBps:
      (cfg.paperExitShortfallBps ?? DEFAULT_PAPER_EXIT_SHORTFALL_BPS) * slippageMultiplier(cfg),
    maxImpactPct: cfg.maxExitImpactPct ?? DEFAULT_MAX_EXIT_IMPACT_PCT,
    txCostUsd,
  });
  const harvestCostUsd = (cfg.paperHarvestCostUsd ?? 0.01) * ageDays;
  const bothLegsMajor =
    isMajorLeg(undefined, pool.tokenXSymbol) && isMajorLeg(undefined, pool.tokenYSymbol);
  const conversion = modelFeeConversionCost({
    grossFeesUsd: args.grossFeesUsd,
    conversionCostPct: cfg.paperConversionCostPct ?? DEFAULT_FEE_CONVERSION_COST_PCT,
    feeDestination: cfg.paperFeeDestination ?? "compound",
    harvestedFeesMajorOnly: bothLegsMajor,
  });
  const slippage = exitModel.totalSlippageAndShortfallUsd + conversion.conversionCostUsd;
  const gasAndRent = txCostUsd + exitModel.extraSettlementTxCostUsd + harvestCostUsd;
  return {
    total: slippage + gasAndRent,
    slippage,
    gasAndRent,
    shortfallBps: exitModel.shortfallBps,
    shortfallUsd: exitModel.shortfallUsd,
    chunks: exitModel.chunks,
  };
}

export function resolveCloseCostUsd(
  cfg: BacktestConfig,
  args: {
    readonly positionSizeUsd: number;
    readonly exitNotionalUsd: number;
    readonly grossFeesUsd: number;
    readonly tickTimestampMs: number;
    readonly entryTimestampMs: number;
    readonly pool: HistoryTick["pool"];
  },
): number {
  return resolveExitExecution(cfg, args).total;
}
