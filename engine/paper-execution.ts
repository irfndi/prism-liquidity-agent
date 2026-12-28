import * as Effect from "effect/Effect";
import { randomUUID } from "node:crypto";
import type { PositionRecord } from "./db-service.js";
import {
  DEFAULT_FEE_CONVERSION_COST_PCT,
  DEFAULT_MAX_EXIT_IMPACT_PCT,
  DEFAULT_PAPER_EXIT_SHORTFALL_BPS,
  DEFAULT_PAPER_SWAP_COST_PCT,
  DEFAULT_PAPER_TX_COST_USD,
  decomposePnl,
  isMajorLeg,
  modelExitSettlementShortfall,
  modelFeeConversionCost,
  resolveNonMajorLegValueUsd,
} from "./execution-reality.js";
import {
  finiteNonNegativeNumber,
  isExitRotationBlocked,
  persistExitRugBlocks,
  persist,
  persistMetadataIfSupported,
  recordSignalOutcomeIfKnown,
  resolveTargetPosition,
  type DecisionExecutionResult,
} from "./execution-helpers.js";
import {
  closeShadowHedge,
  computeHedgedNetPnl,
  hedgeShadowMetaKey,
  isHedgeableMint,
  parseHedgeShadowState,
  resolveHedgeMarkPriceUsd,
  type HedgeShadowState,
} from "./hedge-model.js";
import { isLaunchRunnerPosition, isScaleInRebalance } from "./launch-position.js";
import { scaleInBandKernel, scaleInTopUpLegUsdKernel } from "./blood-entry-kernels.js";
import {
  applyCompoundToCostBasis,
  computeRealizedPnlSol,
  paperClmmMarkDetailsUsd,
  solPriceOrNull,
} from "./pnl.js";
import { solFlowValue } from "./sol-flows.js";
import {
  paperLiquidFeesUsd,
  paperRebalanceCostsUsd,
  parsePaperEnterRealityMeta,
  resolvePaperEntryReality,
  resolvePaperRebalanceCostUsd,
  type PaperCloseCostDeps,
  type PaperExecDeps,
  type PaperExecPool,
  type PaperExitSettlement,
  type PaperPositionEvent,
  type ShadowHedgeExecConfig,
} from "./paper-ledger.js";
import { emitPositionClosedEvent, emitPositionRebalancedEvent } from "./companion-events.js";
import { positionRangeStatsMetadataKey, resetPositionRangeStats } from "./range-stats.js";
import type { DbApi } from "./services.js";
import { clearSolBidFillMarkerIfResearch } from "./paper-ledger.js";
import {
  poolQuotePriceUsd,
  positivePriceOrNull,
  type AgentDecision,
  type JsonValue,
  type RebalanceParams,
} from "./types.js";
import { createLogger } from "./logger.js";
const log = createLogger("paper-execution");

/**
 * Paper decision execution: EXIT settlement, catastrophic-loss rug blocks, and
 * atomic rebalance. Extracted from `program.ts` (Phase 1 pure leaf extraction);
 * `executePaper` stays in the scan-loop module and dispatches here.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

// oxlint-disable-next-line complexity -- settlement composes entry reality, exit shortfall/chunking, conditional conversion, and decomposition.
function resolvePaperExitSettlement(
  pos: PositionRecord,
  deps: PaperCloseCostDeps,
  rebalanceCostsUsd = 0,
  solBidXLegValueUsd = 0,
  context?: {
    readonly positionEvents: ReadonlyArray<PaperPositionEvent>;
    readonly pool: Pick<
      PaperExecPool,
      "binStep" | "currentPrice" | "tokenX" | "tokenY" | "tokenXSymbol" | "tokenYSymbol" | "tvlUsd"
    >;
  },
): PaperExitSettlement {
  const ageDays = Math.max(Date.now() - pos.timestamp, 0) / DAY_MS;
  const storedEntry =
    context === undefined
      ? null
      : parsePaperEnterRealityMeta(context.positionEvents, pos.positionId);
  const fallbackEntry = resolvePaperEntryReality(
    deps,
    pos.depositedUsd,
    // A stored zero entry leg proves the entry was single-sided: legacy rows
    // without ENTER metadata must not be charged a phantom entry swap either.
    (pos.entryAmountXUsd === 0 && (pos.entryAmountYUsd ?? 0) > 0) ||
      (pos.entryAmountYUsd === 0 && (pos.entryAmountXUsd ?? 0) > 0),
  );
  // New entries recorded the exact non-refundable overhead + rent lock on the
  // ENTER event (and debited paper cash). Legacy rows have no ENTER metadata:
  // model the overhead at close (still deducted from the cash credit).
  const entrySwapCostUsd = storedEntry?.swapCostUsd ?? fallbackEntry.swapCostUsd;
  const entryTxGasUsd = storedEntry?.txGasUsd ?? fallbackEntry.txGasUsd;
  const entryPriorityFeeUsd = storedEntry?.priorityFeeUsd ?? fallbackEntry.priorityFeeUsd;
  const entryOverheadUsd = entrySwapCostUsd + entryTxGasUsd + entryPriorityFeeUsd;
  const rentLockRefundUsd = storedEntry?.rentLockUsd ?? 0;

  const pool = context?.pool;
  const solBid = deps.solBidResearchExitSwapCostPct !== undefined;
  const nonMajorLegValueUsd = resolveNonMajorLegValueUsd({
    positionValueUsd: pos.currentValueUsd,
    entryAmountXUsd: pos.entryAmountXUsd,
    entryAmountYUsd: pos.entryAmountYUsd,
    tokenX: pool?.tokenX ?? pos.tokenXMint,
    tokenY: pool?.tokenY ?? pos.tokenYMint,
    tokenXSymbol: pool?.tokenXSymbol ?? pos.tokenXSymbol,
    tokenYSymbol: pool?.tokenYSymbol ?? pos.tokenYSymbol,
    stablecoinMints: deps.stablecoinMints,
  });
  const txCostUsd = deps.harvestTxCostUsdEst ?? DEFAULT_PAPER_TX_COST_USD;
  const exitModel = modelExitSettlementShortfall({
    positionValueUsd: pos.currentValueUsd,
    nonMajorLegValueUsd: solBid ? solBidXLegValueUsd : nonMajorLegValueUsd,
    poolTvlUsd: pool?.tvlUsd ?? null,
    binStep: pool?.binStep ?? null,
    swapCostPct: solBid
      ? deps.solBidResearchExitSwapCostPct
      : (deps.runnerSwapCostPct ?? DEFAULT_PAPER_SWAP_COST_PCT),
    baseShortfallBps: solBid ? 0 : (deps.paperExitShortfallBps ?? DEFAULT_PAPER_EXIT_SHORTFALL_BPS),
    maxImpactPct: solBid ? 100 : (deps.settlementMaxImpactPct ?? DEFAULT_MAX_EXIT_IMPACT_PCT),
    txCostUsd,
  });
  const harvestCostUsd = (deps.feeCaptureHarvestCostUsd ?? 0.01) * ageDays;
  const bothLegsMajor =
    isMajorLeg(
      pool?.tokenX ?? pos.tokenXMint,
      pool?.tokenXSymbol ?? pos.tokenXSymbol,
      deps.stablecoinMints,
    ) &&
    isMajorLeg(
      pool?.tokenY ?? pos.tokenYMint,
      pool?.tokenYSymbol ?? pos.tokenYSymbol,
      deps.stablecoinMints,
    );
  const conversion = modelFeeConversionCost({
    grossFeesUsd: pos.cumulativeFeesClaimedUsd,
    conversionCostPct: deps.feeCaptureConversionCostPct ?? DEFAULT_FEE_CONVERSION_COST_PCT,
    feeDestination: deps.feeDestination ?? "compound",
    harvestedFeesMajorOnly: bothLegsMajor,
  });
  const exitTxCostUsd = txCostUsd;
  const exitSlippageUsd = exitModel.slippageUsd;
  const exitCostsUsd =
    exitModel.totalSlippageAndShortfallUsd +
    exitModel.extraSettlementTxCostUsd +
    exitTxCostUsd +
    harvestCostUsd +
    conversion.conversionCostUsd;
  const rebalanceUsd = finiteNonNegativeNumber(rebalanceCostsUsd) ? rebalanceCostsUsd : 0;
  const modeledCostsUsd = entryOverheadUsd + exitCostsUsd + rebalanceUsd;
  const rewardsUsd = finiteNonNegativeNumber(pos.cumulativeRewardsClaimedUsd)
    ? pos.cumulativeRewardsClaimedUsd
    : 0;
  const hasExactFeeSol =
    pos.cumulativeFeesClaimedSol != null &&
    Number.isFinite(pos.cumulativeFeesClaimedSol) &&
    pos.cumulativeFeesClaimedSol >= 0;
  const hasExactRewardSol =
    pos.cumulativeRewardsClaimedSol != null &&
    Number.isFinite(pos.cumulativeRewardsClaimedSol) &&
    pos.cumulativeRewardsClaimedSol >= 0;
  const paperHasExactSolFlows = hasExactFeeSol && hasExactRewardSol;
  const decomposition = decomposePnl({
    grossFeesUsd: pos.cumulativeFeesClaimedUsd + rewardsUsd,
    swapFeesUsd: pos.cumulativeFeesClaimedUsd,
    farmRewardsUsd: rewardsUsd,
    ilAndLvrUsd: pos.currentValueUsd - pos.depositedUsd,
    slippageAndShortfallUsd:
      entrySwapCostUsd + exitModel.totalSlippageAndShortfallUsd + conversion.conversionCostUsd,
    gasAndRentUsd:
      entryTxGasUsd +
      entryPriorityFeeUsd +
      exitTxCostUsd +
      exitModel.extraSettlementTxCostUsd +
      harvestCostUsd +
      rebalanceUsd,
  });
  const realizedPnlUsd = decomposition.netPnlUsd;
  // SOL twin of the paper identity above: proceeds = currentValue + fees +
  // rewards − modeled costs (the exact USD numerator), basis = depositedUsd
  // (paper rows carry no entry overhead). With validated event-time per-flow
  // SOL fields (entry/claims observed the dynamic cycle price), exact legs
  // replace the exit-price conversion; legacy/no-dynamic rows keep the
  // explicit paper fallback at the supplied paper SOL price.
  const realizedPnlSol = computeRealizedPnlSol(
    paperHasExactSolFlows
      ? {
          proceedsUsd: realizedPnlUsd + pos.depositedUsd,
          basisUsd: pos.depositedUsd,
          entrySolPriceUsd: pos.entrySolPriceUsd,
          exitSolPriceUsd: deps.cycleSolPriceUsd ?? null,
          priorFeesUsd: pos.cumulativeFeesClaimedUsd,
          priorRewardsUsd: rewardsUsd,
          priorFeesSol: pos.cumulativeFeesClaimedSol,
          priorRewardsSol: pos.cumulativeRewardsClaimedSol,
        }
      : {
          proceedsUsd: realizedPnlUsd + pos.depositedUsd,
          basisUsd: pos.depositedUsd,
          entrySolPriceUsd: pos.entrySolPriceUsd,
          exitSolPriceUsd: deps.solPriceUsd ?? null,
        },
  );
  // Legacy rows never debited entry overhead at ENTER: subtract it from the
  // close cash credit too so cash and realized stay like-measured.
  const closeCostsUsd = exitCostsUsd + (storedEntry === null ? entryOverheadUsd : 0);
  return {
    realizedPnlUsd,
    realizedPnlSol,
    modeledCostsUsd,
    closeCostsUsd,
    rentLockRefundUsd,
    entryOverheadUsd,
    entrySwapCostUsd,
    entryTxGasUsd,
    entryPriorityFeeUsd,
    exitSlippageUsd,
    exitShortfallUsd: exitModel.shortfallUsd,
    exitShortfallBps: exitModel.shortfallBps,
    exitChunks: exitModel.chunks,
    extraSettlementTxCostUsd: exitModel.extraSettlementTxCostUsd,
    feeConversionCostUsd: conversion.conversionCostUsd,
    harvestCostUsd,
    pnlDecomposition: decomposition,
  };
}

/**
 * TA-exhaustion paper projection must price the same exit the settlement
 * path will book (W3-FIDELITY shared execution-reality): entry overhead paid
 * at ENTER (or legacy modeled) + exit settlement shortfall/chunking +
 * conditional fee conversion + tx/harvest. Returns the non-rebalance portion
 * because the TA projection subtracts prior rebalance costs separately.
 */
export function resolvePaperTaProjectionCloseCostsUsd(
  pos: PositionRecord,
  deps: PaperCloseCostDeps,
  rebalanceCostsUsd: number,
  positionEvents: ReadonlyArray<PaperPositionEvent>,
  pool: PaperExecPool,
): number {
  const settlement = resolvePaperExitSettlement(pos, deps, rebalanceCostsUsd, 0, {
    positionEvents,
    pool,
  });
  const rebalance = finiteNonNegativeNumber(rebalanceCostsUsd) ? rebalanceCostsUsd : 0;
  return Math.max(0, settlement.modeledCostsUsd - rebalance);
}

export function resolveSolBidCurrentXLegValueUsd(
  pos: PositionRecord,
  pool: Pick<PaperExecPool, "binStep" | "currentPrice" | "tokenYPriceUsd">,
): number {
  const markDetails = paperClmmMarkDetailsUsd({
    depositedUsd: pos.depositedUsd,
    entryPriceUsd: pos.entryPriceUsd,
    anchorBinId: pos.activeBinId,
    currentPrice: pool.currentPrice,
    lowerBinId: pos.lowerBinId,
    upperBinId: pos.upperBinId,
    binStep: pool.binStep,
    entryAmountXUsd: pos.entryAmountXUsd,
    entryAmountYUsd: pos.entryAmountYUsd,
    valuationAnchorPriceUsd: pos.valuationAnchorPriceUsd,
    valuationAnchorBinId: pos.valuationAnchorBinId,
    valuationAnchorValueUsd: pos.valuationAnchorValueUsd,
    valuationAnchorQuotePriceUsd: pos.valuationAnchorQuotePriceUsd,
    currentQuotePriceUsd: pool.tokenYPriceUsd ?? null,
    allowSingleSidedOutsideAnchor: true,
  });
  // Conservative fallback when the mark cannot split legs: treat the whole
  // withdrawal as token-X (never undercharge the Jupiter exit shortfall).
  return markDetails !== null ? markDetails.xLegUsd : Math.max(pos.currentValueUsd, 0);
}

function resolveSolBidExitXLegValueUsd(
  pos: PositionRecord,
  pool: PaperExecPool,
  deps: PaperExecDeps,
): number {
  if (deps.solBidResearchExitSwapCostPct === undefined) return 0;
  return resolveSolBidCurrentXLegValueUsd(pos, pool);
}

/** Paper EXIT event price. A finite positive scan mark is recorded as-is. */
interface PaperExitEventPrice {
  readonly price: number | null;
  readonly markInvalid: boolean;
}

/**
 * Paper EXIT settlement-price policy for an invalid scan mark:
 * - invalidation already skips non-positive/non-finite marks (mark-dependent),
 *   while the age-based timebox still fires;
 * - `refreshPositionValue` falls back to `estimatePositionValue` → cost basis
 *   (`depositedUsd`) when the mark is invalid, so the close books no guessed
 *   market move;
 * - the EXIT event records `price: null` plus `markInvalid` and
 *   `settlementMarkSource: "cost-basis"` metadata instead of writing 0/NaN.
 */
function resolvePaperExitEventPrice(poolPrice: number): PaperExitEventPrice {
  const validPrice = positivePriceOrNull(poolPrice);
  return validPrice === null
    ? { price: null, markInvalid: true }
    : { price: validPrice, markInvalid: false };
}

export function paperMarkTotalUsd(details: { readonly totalUsd: number } | null): number | null {
  return details === null ? null : details.totalUsd;
}

function clearPaperShadowHedgeState(db: DbApi, key: string | null): Effect.Effect<void, never> {
  if (key === null) return Effect.void;
  return persistMetadataIfSupported(db, key, "");
}

/** Paper EXIT shadow-hedge attribution fields + metadata key cleanup target. */
interface PaperShadowHedgeExit {
  readonly fields: Record<string, JsonValue>;
  readonly stateKeyToClear: string | null;
}

function buildPaperShadowHedgeExit(input: {
  readonly state: HedgeShadowState;
  readonly key: string;
  readonly mint: string;
  readonly pool: {
    readonly tokenXPriceUsd?: number | null | undefined;
    readonly tokenYPriceUsd?: number | null | undefined;
    readonly currentPrice: number;
  };
  readonly realizedPnlUsd: number;
  readonly shadowHedge: ShadowHedgeExecConfig;
}): PaperShadowHedgeExit {
  if (!isHedgeableMint(input.mint, input.shadowHedge.allowlistMints)) {
    return {
      fields: {
        lpPnlUsd: input.realizedPnlUsd,
        hedgedNetPnlUsd: null,
        hedgeAttributionSkipped: "unhedgeable-mint",
      },
      stateKeyToClear: input.key,
    };
  }
  const markPriceUsd = resolveHedgeMarkPriceUsd({
    tokenXPriceUsd: input.pool.tokenXPriceUsd,
    currentPrice: input.pool.currentPrice,
    tokenYPriceUsd: input.pool.tokenYPriceUsd,
  });
  const summary =
    markPriceUsd === null
      ? null
      : closeShadowHedge(input.state, markPriceUsd, input.shadowHedge.config);
  if (summary === null) {
    return {
      fields: {
        lpPnlUsd: input.realizedPnlUsd,
        hedgePnlUsd: null,
        fundingNetUsd: input.state.fundingNetUsd,
        hedgeCostsUsd: input.state.hedgeCostsUsd,
        hedgedNetPnlUsd: null,
        hedgeOrderCount: input.state.orderCount,
        hedgeAttributionUnpriced: true,
      },
      stateKeyToClear: input.key,
    };
  }
  const hedgedNetPnlUsd = computeHedgedNetPnl({
    lpPnlUsd: input.realizedPnlUsd,
    hedgeRealizedPnlUsd: summary.hedgePnlUsd,
    hedgeUnrealizedPnlUsd: 0,
    fundingNetUsd: summary.fundingNetUsd,
    hedgeCostsUsd: summary.hedgeCostsUsd,
  });
  return {
    fields: {
      lpPnlUsd: input.realizedPnlUsd,
      hedgePnlUsd: summary.hedgePnlUsd,
      fundingNetUsd: summary.fundingNetUsd,
      hedgeCostsUsd: summary.hedgeCostsUsd,
      hedgedNetPnlUsd,
      hedgeOrderCount: summary.orderCount,
      hedgeTradedNotionalUsd: summary.tradedNotionalUsd,
      hedgeMaxShortNotionalUsd: summary.maxShortNotionalUsd,
      ...(hedgedNetPnlUsd === null ? { hedgeAttributionUnpriced: true } : undefined),
    },
    stateKeyToClear: input.key,
  };
}

/**
 * Close the paper shadow short (if any) at position exit and derive the
 * net-after-hedge attribution fields for the EXIT event metadata. The unhedged
 * realized_pnl_usd baseline is passed in untouched as `lpPnlUsd`. Fail-closed:
 * an unpriceable open short stamps null attribution rather than guessing; an
 * unhedgeable mint is skipped without closing anything. Never touches live
 * execution or signing — pure paper simulation only.
 */
function resolvePaperShadowHedgeExit(input: {
  readonly db: DbApi;
  readonly pos: PositionRecord;
  readonly pool: {
    readonly tokenX?: string | undefined;
    readonly tokenXPriceUsd?: number | null | undefined;
    readonly tokenYPriceUsd?: number | null | undefined;
    readonly currentPrice: number;
  };
  readonly realizedPnlUsd: number;
  readonly shadowHedge: ShadowHedgeExecConfig | undefined;
}): Effect.Effect<PaperShadowHedgeExit, never> {
  const empty: PaperShadowHedgeExit = { fields: {}, stateKeyToClear: null };
  const shadowHedge = input.shadowHedge;
  if (shadowHedge === undefined) return Effect.succeed(empty);
  const key = hedgeShadowMetaKey(input.pos.positionId);
  const read =
    input.db.getMetadata != null
      ? input.db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)))
      : Effect.succeed(null);
  return read.pipe(
    Effect.map((raw) => {
      const state = parseHedgeShadowState(raw);
      if (state === null) return empty;
      const mint = input.pool.tokenX ?? state.mint;
      return buildPaperShadowHedgeExit({
        state,
        key,
        mint,
        pool: input.pool,
        realizedPnlUsd: input.realizedPnlUsd,
        shadowHedge,
      });
    }),
  );
}

/** Paper EXIT: rotation-arm gate, live-position guard, ledger close + rug arm. */
export function executePaperExit(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
): Effect.Effect<DecisionExecutionResult, never> {
  // oxlint-disable-next-line complexity -- close settlement, event metadata, rug arm, and cash ledger in one ordered effect.
  return Effect.gen(function* () {
    const pos = resolveTargetPosition(deps.trackedPositions, decision);
    if (!pos) {
      log.warn(`[PAPER] Skipping EXIT for ${decision.poolAddress} — no tracked target position`);
      return {
        executed: false,
        error: `Skipping EXIT with no tracked position for ${decision.poolAddress}`,
      };
    }
    const rotationBlocked = yield* isExitRotationBlocked(deps, decision);
    if (rotationBlocked) {
      return { executed: false, error: "rotation canceled — incumbent preserved" };
    }
    if (pos.positionPubKey) {
      // Live position — paper trading must not "exit" it without an on-chain tx.
      // Skip and warn so the user can switch to live mode to actually close it.
      log.warn(
        `[PAPER] Skipping EXIT for ${pos.positionId} on ${decision.poolAddress} — this is a live position ` +
          `(pubKey: ${pos.positionPubKey}). Switch to live mode to close it on-chain.`,
      );
      return {
        executed: false,
        error: `Skipping EXIT for live position in paper mode: ${pos.positionId}`,
      };
    }
    const positionEvents = deps.db.getPositionEventsByPosition
      ? yield* deps.db
          .getPositionEventsByPosition(pos.positionId)
          .pipe(Effect.catch(() => Effect.succeed([])))
      : [];
    const rebalanceCostsUsd = paperRebalanceCostsUsd(positionEvents, pos.positionId);
    const solBidXLegValueUsd = resolveSolBidExitXLegValueUsd(pos, pool, deps);
    // A paper mark priced from a cached/snapshot pool is not a current
    // valuation. Mark-independent exits (support-range timebox) still close
    // the position, but at cost basis: no guessed market move, no cached
    // price recorded as the settlement price.
    const markFresh = deps.poolStateFresh !== false;
    const settlementPos = markFresh ? pos : { ...pos, currentValueUsd: pos.depositedUsd };
    const settlement = resolvePaperExitSettlement(
      settlementPos,
      deps,
      rebalanceCostsUsd,
      solBidXLegValueUsd,
      { positionEvents, pool },
    );
    const { realizedPnlUsd, realizedPnlSol, modeledCostsUsd, pnlDecomposition } = settlement;
    const liquidFeesUsd = paperLiquidFeesUsd(pos, positionEvents);
    const cashCostsUsd =
      settlement.closeCostsUsd + (deps.debitPaperCash === undefined ? rebalanceCostsUsd : 0);
    const exitPrice = markFresh
      ? resolvePaperExitEventPrice(pool.currentPrice)
      : { price: null, markInvalid: true };
    const paperExitSolPrice = solPriceOrNull(deps.cycleSolPriceUsd);
    const shadowHedgeExit = yield* resolvePaperShadowHedgeExit({
      db: deps.db,
      pos,
      pool: markFresh
        ? pool
        : { ...pool, currentPrice: 0, tokenXPriceUsd: null, tokenYPriceUsd: null },
      realizedPnlUsd,
      shadowHedge: deps.hedgeShadow,
    });
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "EXIT",
        valueUsd: settlementPos.currentValueUsd,
        feesUsd: pos.cumulativeFeesClaimedUsd,
        valueSol: solFlowValue(settlementPos.currentValueUsd, paperExitSolPrice).sol,
        feesSol: pos.cumulativeFeesClaimedSol ?? null,
        solPriceUsd: paperExitSolPrice,
        price: exitPrice.price,
        metadata: {
          realizedPnlUsd,
          realizedPnlSol,
          exitSolPriceUsd: paperExitSolPrice,
          modeledCostsUsd,
          exitReason: decision.reasoning,
          entryOverheadUsd: settlement.entryOverheadUsd,
          entrySwapCostUsd: settlement.entrySwapCostUsd,
          entryTxGasUsd: settlement.entryTxGasUsd,
          entryPriorityFeeUsd: settlement.entryPriorityFeeUsd,
          rentLockRefundUsd: settlement.rentLockRefundUsd,
          exitShortfallBps: settlement.exitShortfallBps,
          exitShortfallUsd: settlement.exitShortfallUsd,
          exitSlippageUsd: settlement.exitSlippageUsd,
          exitChunks: settlement.exitChunks,
          extraSettlementTxCostUsd: settlement.extraSettlementTxCostUsd,
          feeConversionCostUsd: settlement.feeConversionCostUsd,
          harvestCostUsd: settlement.harvestCostUsd,
          pnlDecomposition: {
            grossFeesUsd: pnlDecomposition.grossFeesUsd,
            swapFeesUsd: pnlDecomposition.swapFeesUsd,
            farmRewardsUsd: pnlDecomposition.farmRewardsUsd,
            ilAndLvrUsd: pnlDecomposition.ilAndLvrUsd,
            slippageAndShortfallUsd: pnlDecomposition.slippageAndShortfallUsd,
            gasAndRentUsd: pnlDecomposition.gasAndRentUsd,
            netPnlUsd: pnlDecomposition.netPnlUsd,
          },
          ...shadowHedgeExit.fields,
          ...(exitPrice.markInvalid
            ? { markInvalid: true, settlementMarkSource: "cost-basis" }
            : undefined),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* persist(
      `closePosition ${pos.positionId}`,
      deps.db.closePosition(
        pos.positionId,
        realizedPnlUsd,
        realizedPnlSol,
        // The refresh already persisted the cached mark. A stale-input close
        // settles at cost basis, so persist that same value atomically with
        // the close instead of leaving history on the cached print.
        markFresh ? undefined : settlementPos.currentValueUsd,
      ),
    );
    yield* clearPaperShadowHedgeState(deps.db, shadowHedgeExit.stateKeyToClear);
    // Rug detection: a paper position closed at a catastrophic loss arms
    // `token_rug_block` for its non-stable legs so the engine never
    // re-enters a drained token (mirrors the live executor's gate).
    yield* persistExitRugBlocks(deps.db, decision.poolAddress, {
      realizedPnlUsd,
      depositedUsd: pos.depositedUsd,
      rugExitLossPct: deps.rugExitLossPct,
      rugTokenBlockMs: deps.rugTokenBlockMs,
      stablecoinMints: deps.stablecoinMints,
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
    });
    // Same guard as the live path (finite non-null only): an unpriceable
    // paper close must never write a training label.
    yield* recordSignalOutcomeIfKnown(deps.db, pos.entrySignalSnapshotId, realizedPnlUsd);
    yield* persist(`markPaperExited ${pos.positionId}`, deps.db.markPaperExited(pos.positionId));
    // Runtime stamp for the post-close win-aware cooldown: the verified
    // realized net PnL computed above (never persisted from here — closePosition
    // already booked it).
    pos.realizedPnlUsd = realizedPnlUsd;
    deps.trackedPositions.delete(pos.positionId);
    emitPositionClosedEvent(pos, { mode: "paper", realizedPnlUsd, realizedPnlSol });
    deps.releasePaperRent?.(settlement.rentLockRefundUsd);
    deps.creditPaperCash?.(
      settlementPos.currentValueUsd +
        liquidFeesUsd +
        (finiteNonNegativeNumber(pos.cumulativeRewardsClaimedUsd)
          ? pos.cumulativeRewardsClaimedUsd
          : 0) -
        cashCostsUsd +
        settlement.rentLockRefundUsd,
    );
    return { executed: true, error: undefined };
  });
}

function isPaperRunnerScaleIn(
  position: PositionRecord,
  params: RebalanceParams,
  topUpUsd: number,
): boolean {
  return isLaunchRunnerPosition(position) && params.topUp !== undefined && topUpUsd > 0;
}

async function buildPaperRebalancedPosition(
  current: PositionRecord,
  scaled: {
    readonly depositedUsd: number;
    readonly currentValueUsd: number;
    readonly highestValueUsd: number;
  },
  params: RebalanceParams,
  pool: PaperExecPool,
  topUpUsd: number,
): Promise<PositionRecord> {
  const runnerScaleIn = isLaunchRunnerPosition(current) && isScaleInRebalance(params);
  const legUsd = runnerScaleIn
    ? await scaleInTopUpLegUsdKernel(
        await scaleInBandKernel({
          activeBinId: pool.activeBinId,
          newLowerBinId: params.newLowerBinId,
          newUpperBinId: params.newUpperBinId,
        }),
        topUpUsd,
      )
    : { xUsd: 0, yUsd: 0 };
  // A band-only scale-in (the capital policy dropped the top-up) moves no
  // capital, so the entry legs stay EXACTLY as they were: a reconciled runner
  // can carry null legs (deposits never observed), and `?? 0` here would rewrite
  // "unknown" as a measured zero basis.
  const addsCapital = runnerScaleIn && params.topUp !== undefined;
  return {
    ...current,
    ...scaled,
    entryAmountXUsd: addsCapital
      ? (current.entryAmountXUsd ?? 0) + legUsd.xUsd
      : current.entryAmountXUsd,
    entryAmountYUsd: addsCapital
      ? (current.entryAmountYUsd ?? 0) + legUsd.yUsd
      : current.entryAmountYUsd,
    lowerBinId: params.newLowerBinId,
    upperBinId: params.newUpperBinId,
    ...(runnerScaleIn
      ? {
          launchRunnerAnchorPrice: pool.currentPrice,
          launchRunnerSteps: (current.launchRunnerSteps ?? 0) + 1,
        }
      : undefined),
    // Re-stamp the CLMM valuation anchor at the live print: the range
    // moved, so the mark re-bases to the current (post-top-up) value
    // instead of re-pricing the original deposit across new bins (which
    // fabricates P&L). Entry fields stay untouched — cost basis and HODL
    // survive. Exception — flagged relist ABOVE market: the active bin is
    // outside the new range, so paperClmmMarkUsd would return null and fall
    // back to HODL on the ORIGINAL (pre-flip) legs, valuing the wrong asset.
    // Anchor at the range's lower edge instead (price derived by bin offset,
    // value = current holdings value); entry legs stay untouched for cost
    // basis/HODL reporting. Chase-up bands (below market) keep the active
    // anchor: unfilled X-only holdings are exactly what the HODL fallback
    // prices, and the anchor bin doubles as the chase drift origin.
    ...(() => {
      const relistAbove =
        params.allowOutsideActiveBin === true && pool.activeBinId < params.newLowerBinId;
      if (!relistAbove || !(pool.binStep > 0) || !(pool.currentPrice > 0)) {
        return {
          valuationAnchorPriceUsd: pool.currentPrice,
          valuationAnchorBinId: pool.activeBinId,
          valuationAnchorValueUsd: scaled.currentValueUsd,
          valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
        };
      }
      const edgePrice =
        pool.currentPrice *
        Math.pow(1 + pool.binStep / 1e4, params.newLowerBinId - pool.activeBinId);
      if (!Number.isFinite(edgePrice) || edgePrice <= 0) {
        return {
          valuationAnchorPriceUsd: pool.currentPrice,
          valuationAnchorBinId: pool.activeBinId,
          valuationAnchorValueUsd: scaled.currentValueUsd,
          valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
        };
      }
      return {
        valuationAnchorPriceUsd: edgePrice,
        valuationAnchorBinId: params.newLowerBinId,
        valuationAnchorValueUsd: scaled.currentValueUsd,
        valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
      };
    })(),
    lastRebalanceAt: Date.now(),
    redistributionAnchorBinId: pool.activeBinId,
  };
}

/** Paper REBALANCE: reshape the tracked row (runner scale-in grows the basis). */
export function executePaperRebalance(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
): Effect.Effect<DecisionExecutionResult, never> {
  const params = decision.rebalanceParams;
  if (!params) {
    return Effect.succeed({
      executed: false,
      error: `Skipping REBALANCE without rebalance params for ${decision.poolAddress}`,
    });
  }
  return Effect.gen(function* () {
    const current = resolveTargetPosition(deps.trackedPositions, decision);
    if (!current) {
      return {
        executed: false,
        error: `Skipping REBALANCE with no tracked position for ${decision.poolAddress}`,
      };
    }
    // Runner scale-in: the top-up is FRESH capital — grow the cost basis
    // and the mark in lockstep (same invariant the live executor applies)
    // and advance the band anchor + step count.
    const topUpUsd = params.topUpUsd ?? 0;
    const scaled = applyCompoundToCostBasis({
      depositedUsd: current.depositedUsd,
      currentValueUsd: current.currentValueUsd,
      highestValueUsd: current.highestValueUsd,
      compoundedFeesUsd: topUpUsd,
    });
    const updated = yield* Effect.tryPromise({
      try: () => buildPaperRebalancedPosition(current, scaled, params, pool, topUpUsd),
      catch: (cause) => new Error(cause instanceof Error ? cause.message : String(cause)),
    }).pipe(Effect.orDie);
    deps.trackedPositions.set(updated.positionId, updated);
    yield* persist(`savePosition ${updated.positionId}`, deps.db.savePosition(updated));
    // Range-establishing rebalance resets realized lifetime in-range counters.
    yield* persistMetadataIfSupported(
      deps.db,
      positionRangeStatsMetadataKey(updated.positionId),
      JSON.stringify(resetPositionRangeStats(Date.now())),
    );
    if (current.positionId !== updated.positionId) {
      yield* persistMetadataIfSupported(
        deps.db,
        positionRangeStatsMetadataKey(current.positionId),
        JSON.stringify(resetPositionRangeStats(Date.now())),
      );
    }
    // Authorized re-anchor creates a fresh unfilled bid; drop any fill marker
    // from the prior anchor (marker values are also anchor-scoped).
    yield* clearSolBidFillMarkerIfResearch(deps, updated.positionId);
    if (isPaperRunnerScaleIn(current, params, topUpUsd)) {
      deps.debitPaperCash?.(topUpUsd);
    }
    const modeledCostUsd = resolvePaperRebalanceCostUsd(deps.rebalanceCostUsd);
    if (modeledCostUsd > 0) {
      // Rebalance gas/rent is paid now in paper cash; realized PnL still
      // records it from the persisted event history at EXIT.
      deps.debitPaperCash?.(modeledCostUsd);
    }
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: updated.positionPubKey,
        positionId: updated.positionId,
        event: "REBALANCE",
        valueUsd: updated.currentValueUsd,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          modeledCostUsd,
          newLowerBinId: params.newLowerBinId,
          newUpperBinId: params.newUpperBinId,
          ...(params.topUp !== undefined
            ? isPaperRunnerScaleIn(current, params, topUpUsd)
              ? { scaleIn: true, topUpUsd }
              : { compounded: true, topUpUsd }
            : undefined),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    emitPositionRebalancedEvent(updated, "paper", pool.activeBinId);
    return { executed: true, error: undefined };
  });
}
