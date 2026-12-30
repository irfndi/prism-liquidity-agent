import * as Effect from "effect/Effect";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "./config-service.js";
import {
  entryDepositModeForSingleSidedSide,
  resolveFundedBinBoundsSync,
} from "./entry-range-guard.js";
import { splitTwoSidedEntryLegsUsd } from "./entry-sizing.js";
import {
  DEFAULT_PAPER_PRIORITY_FEE_USD,
  DEFAULT_PAPER_RENT_LOCK_LAMPORTS,
  DEFAULT_SOL_PRICE_USD,
  modelEntryOverhead,
  type EntryOverhead,
} from "./execution-reality.js";
import {
  finiteNonNegativeNumber,
  persist,
  persistMetadataIfSupported,
  positionsForPool,
} from "./execution-helpers.js";
import { effectiveMaxPositionsPerPool } from "./config/derived-policy.js";
import { paperCloseCostsUsd } from "./fee-capture.js";
import {
  HEDGE_SHADOW_DEFAULTS,
  accrueHedgeFunding,
  computeTargetShortTokenQty,
  createHedgeShadowState,
  evaluateHedgeRebalance,
  hedgeShadowActive,
  hedgeShadowMetaKey,
  isHedgeableMint,
  parseHedgeShadowState,
  resolveHedgeMarkPriceUsd,
  serializeHedgeShadowState,
  type HedgeShadowConfig,
  type HedgeShadowState,
} from "./hedge-model.js";
import { isLaunchRunnerPosition } from "./launch-position.js";
import { emitPositionOpenedEvent } from "./companion-events.js";
import { createLogger } from "./logger.js";
import type { MarketStage } from "./market-stage.js";
import { solPriceOrNull } from "./pnl.js";
import type { PnlDecomposition } from "./execution-reality.js";
import type { AdapterApi, DbApi, MemoryApi, StrategyApi } from "./services.js";
import type { PositionRecord } from "./db-service.js";
import {
  SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
  solBidFillMetadataKey,
  solBidPaperCloseCostsUsd,
  solBidResearchActive,
} from "./sol-bid-research.js";
import {
  buildSupportRangeEntryMeta,
  serializeSupportRangeEntryMeta,
  supportRangeMetaKey,
} from "./support-range.js";
import type { TaEntryDip } from "./ta-signals.js";
import { planTpRearm } from "./tp-rearm.js";
import {
  poolQuotePriceUsd,
  type AgentDecision,
  type EntryDepositMode,
  type EntrySingleSidedSide,
  type EntryStrategySpec,
  type JsonValue,
  type PoolState,
  type SupportRangePlan,
} from "./types.js";

/**
 * Paper-execution ledger + accounting helpers: the shared dependency/pool
 * contracts, position-record construction, ladder geometry, fee/close-cost
 * models, metadata codecs, and shadow-hedge attribution. Extracted from
 * `program.ts` (Phase 1 pure leaf extraction). Decision execution itself lives
 * in `paper-execution.ts`; the scan loop only dispatches through it.
 */

const logger = createLogger("program");

/** Spread-safe ENTER event metadata field for the recorded market stage. */
export function marketStageEventField(marketStage: MarketStage | undefined): {
  readonly marketStage?: MarketStage;
} {
  return marketStage === undefined ? {} : { marketStage };
}

/** Paper-execution dependency contract (what `executePaper` accepts). */
export interface PaperExecDeps {
  db: DbApi;
  trackedPositions: Map<string, PositionRecord>;
  strategy: StrategyApi;
  entryStrategySpec: EntryStrategySpec;
  entryRangeHalfWidth?: number;
  /** Explicit asymmetric bin bounds (support-range lane); overrides symmetric resolution. */
  entryRangeBounds?: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
  /** SOL price (USD/SOL) stamped at ENTER and used at paper close for
   *  SOL-denominated realized PnL. Absent/0 → entry stamp null, SOL close null. */
  solPriceUsd?: number;
  /** Validated dynamic cycle SOL price (live read, never the config fallback)
   *  for per-flow event-time SOL valuation (v52). Absent/0 → per-flow SOL
   *  fields stay NULL and legacy fallback behavior applies. */
  cycleSolPriceUsd?: number;
  /** Measured non-major-leg market cap (USD) stamped at paper ENTER for the
   *  market-cap thesis-break stop. Absent/null = unknown (the stop fails open). */
  entryMcapUsd?: number | null | undefined;
  /** Laddering: tight+wide split (OFF by default, paper-first). */
  ladderEnabled?: boolean;
  ladderTightMult?: number;
  ladderWideMult?: number;
  /** AX-CAP: per-leg minimum; the split is refused when a leg would fall below it. */
  paperLadderMinLegUsd?: number | undefined;
  maxOpenPositions?: number;
  maxPositionsPerPool?: number;
  entryDipOffsetBins?: number;
  /** Forced single-sided leg for a below-market dip band (quote Y). */
  entrySingleSidedSide?: EntrySingleSidedSide | undefined;
  /** Runner-lane provenance resolved by the dispatcher (launch/runner lane
   *  only — never derived from the dip offset). */
  launchRunner?: boolean;
  /** Market-stage classification recorded on the ENTER event metadata. */
  marketStage?: MarketStage | undefined;
  /** G2 rotation-arm + yield-baseline wiring (market-runner lane). */
  rotationArmMs?: number;
  runnerMinFeeApr?: number;
  entryAprPct?: number;
  poolAprByAddress?: ReadonlyMap<string, { feeAprPct: number; tvlUsd: number }>;
  /** G4 economic harvest gate values (executors have no AppConfig). */
  harvestMinNetUsd?: number;
  harvestMaxCostPct?: number;
  harvestTxCostUsdEst: number;
  /** Paper close-time cost model (paperCloseCostsUsd): round-trip swaps,
   *  harvest rate, conversion haircut and tx cost, resolved once by the
   *  config parser (required: the paper ledger prices a close from the
   *  operator's knobs, never from its own opinion of them). */
  runnerSwapCostPct: number;
  feeCaptureHarvestCostUsd: number;
  feeCaptureConversionCostPct: number;
  /** W3-FIDELITY: exit settlement shortfall base bps for non-major legs. */
  paperExitShortfallBps?: number | undefined;
  /** W3-FIDELITY: refundable position rent lock in lamports. */
  paperRentLockLamports?: number | undefined;
  /** W3-FIDELITY: per-transaction priority fee USD. */
  paperPriorityFeeUsd?: number | undefined;
  /** Settlement sale-impact cap percent (SETTLEMENT_MAX_IMPACT_PCT). */
  settlementMaxImpactPct?: number | undefined;
  /** FEE_DESTINATION: conditional fee-conversion cost (compound = 0). */
  feeDestination?: string | undefined;
  /** Paper-mode modeled gas/rent cost per successful rebalance. */
  rebalanceCostUsd?: number;
  /**
   * Paper-cash ledger hooks (program scope owns the balance; executors
   * report flows). Absent → tests and legacy callers run without a ledger.
   */
  debitPaperCash?: ((sizeUsd: number) => void) | undefined;
  creditPaperCash?: ((netCreditUsd: number) => void) | undefined;
  /** W3-FIDELITY rent-lock ledger hooks (locked asset, not PnL cost). */
  lockPaperRent?: ((rentLockUsd: number) => void) | undefined;
  releasePaperRent?: ((rentLockUsd: number) => void) | undefined;
  /** Rug-exit breaker config (required: resolved from AppConfig, never
   *  re-defaulted inside paper execution). */
  rugExitLossPct: number;
  rugTokenBlockMs: number;
  stablecoinMints: ReadonlySet<string>;
  /** Paper-only SOL deep-bid research: single-exit-leg swap cost knob
   *  (present only when the research lane is active for this process). */
  solBidResearchExitSwapCostPct?: number | undefined;
  /** Paper-only SOL deep-bid research lane active (disables ladder splitting
   *  and clears anchor-scoped fill markers on re-anchor). */
  solBidResearch?: boolean | undefined;
  /** Paper-only shadow hedge attribution overlay (active only when config
   *  enabled + paper trading; never present for live execution). */
  hedgeShadow?: ShadowHedgeExecConfig | undefined;
  /** False when the cycle's pool inputs came from a cached/snapshot
   *  fallback. A stale paper close settles at cost basis — never at a
   *  cached-price mark. Absent/true = fresh. */
  poolStateFresh?: boolean | undefined;
}

/** Pool snapshot projection paper execution + dispatch share. */
export interface PaperExecPool {
  activeBinId: number;
  binStep: number;
  tokenXSymbol: string;
  tokenYSymbol: string;
  tokenX?: string;
  tokenY?: string;
  /** Token-X USD price when known (paper-only shadow hedge marks). */
  tokenXPriceUsd?: number | null | undefined;
  /** Quote-token (token Y) USD price (#325); absent/null = unknown. */
  tokenYPriceUsd?: number | null | undefined;
  /** Pool TVL USD when known (exit settlement shortfall depth model). */
  tvlUsd?: number | null | undefined;
  currentPrice: number;
}

/** Minimal pool snapshot execution/bookkeeping needs (paper + live share the shape). */
export type DecisionExecPool = PaperExecPool;

export function clearSolBidFillMarkerIfResearch(
  deps: PaperExecDeps,
  positionId: string,
): Effect.Effect<void, never> {
  return deps.solBidResearch === true
    ? persistMetadataIfSupported(deps.db, solBidFillMetadataKey(positionId), "")
    : Effect.void;
}

/**
 * Execution pool for a decision. Cross-pool rotation EXITs are emitted while
 * evaluating the candidate pool, so they must resolve the incumbent pool's
 * snapshot — never the candidate's mints/price — or settlement attribution and
 * rug blocks target the wrong tokens. Same-pool decisions reuse the current
 * pool; cross-pool EXIT fetches the incumbent snapshot and falls back to the
 * tracked position's identity (no wrong-pool mints) on fetch failure.
 */
export function resolveDecisionExecPool(
  adapter: AdapterApi,
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  currentPool: DecisionExecPool,
  currentPoolAddress: string,
): Effect.Effect<DecisionExecPool, never> {
  if (decision.action !== "EXIT" || decision.poolAddress === currentPoolAddress) {
    return Effect.succeed(currentPool);
  }
  return adapter.getPoolState(decision.poolAddress, { skipStats: true }).pipe(
    Effect.map((targetPool) => ({
      activeBinId: targetPool.activeBinId,
      binStep: targetPool.binStep,
      tokenXSymbol: targetPool.tokenXSymbol,
      tokenYSymbol: targetPool.tokenYSymbol,
      tokenX: targetPool.tokenX,
      tokenY: targetPool.tokenY,
      tokenXPriceUsd: targetPool.tokenXPriceUsd,
      tokenYPriceUsd: targetPool.tokenYPriceUsd,
      tvlUsd: targetPool.tvlUsd,
      currentPrice: targetPool.currentPrice,
    })),
    Effect.catch(() =>
      Effect.succeed(
        pos !== undefined
          ? {
              activeBinId: pos.activeBinId,
              binStep: 0,
              tokenXSymbol: pos.tokenXSymbol,
              tokenYSymbol: pos.tokenYSymbol,
              ...(pos.tokenXMint != null ? { tokenX: pos.tokenXMint } : undefined),
              ...(pos.tokenYMint != null ? { tokenY: pos.tokenYMint } : undefined),
              currentPrice: pos.entryPriceUsd ?? 0,
            }
          : currentPool,
      ),
    ),
  );
}

/** Owner contract for the shared paper position-record builder. */
interface PaperPositionInput {
  readonly decision: AgentDecision;
  readonly pool: PaperExecPool;
  readonly positionId: string;
  readonly positionPubKey: string | null;
  readonly depositedUsd: number;
  readonly fullSizeUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly entryStrategySpec: EntryStrategySpec;
  /** Runner-lane provenance from the dispatcher. A dip offset alone (TA
   *  limit-proxy / TP-rearm normal entries) is NOT runner provenance. */
  readonly launchRunner?: boolean | undefined;
  /** Forced single-sided leg for a below-market dip band (quote Y). */
  readonly entrySingleSidedSide?: EntrySingleSidedSide | undefined;
  readonly signalTimestamp?: number | undefined;
  readonly signalSnapshotId?: number | undefined;
  readonly paperExitedAt?: number | null | undefined;
  /** SOL price at entry for SOL-denominated realized PnL — a validated cycle
   *  price only, never the static config fallback (#620): a config price
   *  paired with a live exit price turns a denomination ratio into a phantom
   *  SOL move. Unknown stamps NULL, which disables SOL-denominated figures. */
  readonly entrySolPriceUsd?: number | null | undefined;
  /** True when entrySolPriceUsd came from a validated dynamic cycle price. */
  readonly cumulativeFlowsSolTracked?: boolean | undefined;
  /** Measured non-major-leg market cap (USD) stamped at ENTER for the
   *  market-cap thesis-break stop. Unknown → NULL (fail open). */
  readonly entryMcapUsd?: number | null | undefined;
}

/** Nullable-field normalizer: six lockstep `?? null` call sites below. */
function orNull<T>(value: T | null | undefined): T | null {
  return value ?? null;
}

/** Entry-leg split USD: a forced dip band goes single-sided in its leg (Y), otherwise 50/50. */
interface PaperEntryLegUsd {
  readonly xUsd: number;
  readonly yUsd: number;
}
function paperEntryLegSplit(
  fullSizeUsd: number,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
): PaperEntryLegUsd {
  if (entrySingleSidedSide === "y") return { xUsd: 0, yUsd: fullSizeUsd };
  if (entrySingleSidedSide === "x") return { xUsd: fullSizeUsd, yUsd: 0 };
  return splitTwoSidedEntryLegsUsd(fullSizeUsd);
}

interface PaperEntryFundingGeometry {
  readonly depositMode: EntryDepositMode;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly xUsd: number;
  readonly yUsd: number;
}

export type PaperEntryFundingResult =
  | { readonly ok: true; readonly geometry: PaperEntryFundingGeometry }
  | { readonly ok: false; readonly reason: string };

/**
 * Paper entry geometry with live-mode parity: the same funded-bounds rule
 * (single-sided-Y stops at the active bin, single-sided-X starts at it, and a
 * balance-driven straddling single-sided request keeps its requested total
 * width on the funded side) and the same single-sided leg split the live
 * adapter resolves, so paper rows never book a 50/50 two-sided shape or an
 * unfunded band the live entry would clamp or reject.
 */
export function resolvePaperEntryFundingGeometry(input: {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly fullSizeUsd: number;
  readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
}): PaperEntryFundingResult {
  const depositMode = entryDepositModeForSingleSidedSide(input.entrySingleSidedSide);
  const funded = resolveFundedBinBoundsSync(
    input.lowerBinId,
    input.upperBinId,
    input.activeBinId,
    depositMode,
    input.entrySingleSidedSide,
  );
  if (!funded.ok) return { ok: false, reason: funded.reason };
  const legs = paperEntryLegSplit(input.fullSizeUsd, input.entrySingleSidedSide);
  return {
    ok: true,
    geometry: {
      depositMode,
      lowerBinId: funded.lowerBinId,
      upperBinId: funded.upperBinId,
      xUsd: legs.xUsd,
      yUsd: legs.yUsd,
    },
  };
}

/** Launch-runner seed fields: set together only for launch/runner-lane
 *  entries (dispatcher-resolved provenance), null otherwise. */
interface PaperLaunchRunnerSeed {
  readonly runner: true | null;
  readonly steps: number | null;
  readonly anchorPrice: number | null;
}
function paperLaunchRunnerSeed(runner: boolean, anchorPrice: number): PaperLaunchRunnerSeed {
  if (!runner) return { runner: null, steps: null, anchorPrice: null };
  return { runner: true, steps: 0, anchorPrice };
}

function supportRangePlanMetadata(plan: SupportRangePlan): JsonValue {
  return {
    lowerBinId: plan.lowerBinId,
    upperBinId: plan.upperBinId,
    reason: plan.reason,
    targetLowerPct: plan.targetLowerPct,
    actualLowerDropPct: plan.actualLowerDropPct,
    actualUpperRisePct: plan.actualUpperRisePct,
    supportLevel: plan.supportLevel,
    supportSource: plan.supportSource,
    widened: plan.widened,
    extendedPeak: plan.extendedPeak,
    widthClamped: plan.widthClamped,
    widthBins: plan.widthBins,
    allocation: {
      basePct: plan.allocation.basePct,
      quotePct: plan.allocation.quotePct,
    },
  };
}

interface SupportRangeEventFields {
  readonly supportRange?: JsonValue;
}

export function supportRangeEventFields(decision: AgentDecision): SupportRangeEventFields {
  if (decision.entrySupportRange === undefined) return {};
  return { supportRange: supportRangePlanMetadata(decision.entrySupportRange) };
}

export interface SupportRangeMetadataWriteOutcome {
  readonly ok: boolean;
  readonly error: string | undefined;
}

/**
 * Strict metadata-first write for a paper support-range ENTER: durable before
 * the position row/cash mutation, and any write failure ABORTS the entry
 * (never leave a position without its lifecycle metadata). Metadata has no FK
 * and startup restores only position rows, so metadata-first is safe on crash.
 */
export function persistSupportRangeEntryMetadataStrict(
  db: DbApi,
  decision: AgentDecision,
  positionId: string,
  entryPriceUsd: number,
): Effect.Effect<SupportRangeMetadataWriteOutcome, never> {
  if (decision.entrySupportRange === undefined) {
    return Effect.succeed({ ok: true, error: undefined });
  }
  if (db.setMetadata == null) {
    return Effect.succeed({
      ok: false,
      error: "[support-range] metadata writer unavailable — paper ENTER aborted",
    });
  }
  const key = supportRangeMetaKey(positionId);
  const value = serializeSupportRangeEntryMeta(
    buildSupportRangeEntryMeta(decision.entrySupportRange, entryPriceUsd),
  );
  return db.setMetadata(key, value).pipe(
    Effect.as({ ok: true, error: undefined } as const),
    Effect.catch((err) =>
      Effect.succeed({
        ok: false,
        error: `[support-range] metadata persist failed for ${positionId}: ${err instanceof Error ? err.message : String(err)} — paper ENTER aborted`,
      }),
    ),
  );
}

export function persistSupportRangeEntryMetadata(
  db: DbApi,
  decision: AgentDecision,
  positionId: string,
  entryPriceUsd: number,
): Effect.Effect<void, never> {
  if (decision.entrySupportRange === undefined) return Effect.void;
  return persistMetadataIfSupported(
    db,
    supportRangeMetaKey(positionId),
    serializeSupportRangeEntryMeta(
      buildSupportRangeEntryMeta(decision.entrySupportRange, entryPriceUsd),
    ),
  );
}

export function expectedProfitRangeHalfWidth(
  supportRangePlan: SupportRangePlan | null,
  symmetricHalfWidth: number,
): number {
  if (supportRangePlan === null) return symmetricHalfWidth;
  return (supportRangePlan.upperBinId - supportRangePlan.lowerBinId) / 2;
}

function supportRangeReasonSuffix(plan: SupportRangePlan): string {
  const support =
    plan.supportLevel === null
      ? ""
      : ` support=${plan.supportSource ?? "support"}:${plan.supportLevel.toFixed(6)}`;
  const peak = plan.extendedPeak ? " extended-peak" : "";
  const clamped = plan.widthClamped ? " width-capped" : "";
  return ` [support-range:${plan.reason} lower=-${(plan.actualLowerDropPct * 100).toFixed(1)}% upper=+${(plan.actualUpperRisePct * 100).toFixed(1)}%${support}${peak}${clamped}]`;
}

export function normalEntryRangeReasonSuffix(
  supportRangePlan: SupportRangePlan | null,
  poolTaDip: TaEntryDip | null,
  tpRearmPlan: ReturnType<typeof planTpRearm> | null,
): string {
  if (supportRangePlan !== null) return supportRangeReasonSuffix(supportRangePlan);
  const taSuffix = poolTaDip !== null ? ` [ta-${poolTaDip.kind}]` : "";
  const tpSuffix = poolTaDip === null && tpRearmPlan !== null ? " [tp-rearm]" : "";
  return taSuffix + tpSuffix;
}

/**
 * The single-sided leg a normal-lane ENTER will actually force, from the SAME
 * precedence the decision fields use: a support-range band is two-sided, and
 * a present TA dip owns the shape outright — a `support-spot` dip with
 * `singleSided: null` is a two-sided entry, so it never falls through to the
 * TP-rearm side. The TP-rearm dip applies only when no TA dip exists. The
 * below-spot BidAsk plan is resolved by the lane and wins over all three.
 */
export function resolveNormalEntrySingleSidedSide(
  supportRangePlan: SupportRangePlan | null,
  poolTaDip: TaEntryDip | null,
  tpRearmPlan: ReturnType<typeof planTpRearm> | null,
): EntrySingleSidedSide | undefined {
  if (supportRangePlan !== null) return undefined;
  if (poolTaDip != null) return poolTaDip.singleSided ?? undefined;
  return tpRearmPlan?.singleSidedSide;
}

export function applyNormalEntryRangeFields(
  decision: AgentDecision,
  supportRangePlan: SupportRangePlan | null,
  poolTaDip: TaEntryDip | null,
  tpRearmPlan: ReturnType<typeof planTpRearm> | null,
): void {
  if (supportRangePlan !== null) {
    decision.entrySupportRange = supportRangePlan;
    return;
  }
  const singleSidedSide = resolveNormalEntrySingleSidedSide(
    supportRangePlan,
    poolTaDip,
    tpRearmPlan,
  );
  if (poolTaDip !== null) {
    decision.entryDipOffsetBins = poolTaDip.dipOffsetBins;
    decision.entrySingleSidedSide = singleSidedSide;
    return;
  }
  if (tpRearmPlan !== null) {
    decision.entryDipOffsetBins = tpRearmPlan.dipOffsetBins;
    decision.entrySingleSidedSide = singleSidedSide;
  }
}

/** Build a paper PositionRecord (single + ladder legs share every dip/shape rule). */
export function buildPaperPositionRecord(input: PaperPositionInput): PositionRecord {
  const { decision, pool } = input;
  const singleSidedSide = input.entrySingleSidedSide ?? decision.entrySingleSidedSide;
  const funding = resolvePaperEntryFundingGeometry({
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    activeBinId: input.activeBinId,
    fullSizeUsd: input.fullSizeUsd,
    entrySingleSidedSide: singleSidedSide,
  });
  const bounds = funding.ok
    ? { lowerBinId: funding.geometry.lowerBinId, upperBinId: funding.geometry.upperBinId }
    : { lowerBinId: input.lowerBinId, upperBinId: input.upperBinId };
  const legs = funding.ok
    ? { xUsd: funding.geometry.xUsd, yUsd: funding.geometry.yUsd }
    : paperEntryLegSplit(input.fullSizeUsd, singleSidedSide);
  const runnerSeed = paperLaunchRunnerSeed(input.launchRunner === true, pool.currentPrice);
  return {
    positionId: input.positionId,
    poolAddress: decision.poolAddress,
    positionPubKey: input.positionPubKey,
    depositedUsd: input.depositedUsd,
    currentValueUsd: input.depositedUsd,
    tokenXSymbol: pool.tokenXSymbol,
    tokenYSymbol: pool.tokenYSymbol,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    activeBinId: input.activeBinId,
    lowerBinId: bounds.lowerBinId,
    upperBinId: bounds.upperBinId,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: orNull(input.paperExitedAt),
    entrySignalTimestamp: orNull(input.signalTimestamp),
    entrySignalSnapshotId: orNull(input.signalSnapshotId),
    entryPriceUsd: pool.currentPrice,
    entryAmountXUsd: legs.xUsd,
    entryAmountYUsd: legs.yUsd,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    // Per-flow SOL cumulatives are exact only when the paper entry observed a
    // validated dynamic cycle SOL price (new positions start at 0); without
    // one they stay NULL (unknown/legacy) so legacy fallback applies.
    cumulativeFeesClaimedSol: input.cumulativeFlowsSolTracked === true ? 0 : null,
    cumulativeRewardsClaimedSol: input.cumulativeFlowsSolTracked === true ? 0 : null,
    closedAt: null,
    realizedPnlUsd: null,
    entrySolPriceUsd: solPriceOrNull(input.entrySolPriceUsd),
    entryMcapUsd: orNull(input.entryMcapUsd),
    realizedPnlSol: null,
    positionMode: orNull(decision.positionMode),
    tpLadderJson: orNull(decision.tpLadderJson),
    invalidationStopPrice: orNull(decision.invalidationStopPrice),
    launchRunner: runnerSeed.runner,
    launchRunnerSteps: runnerSeed.steps,
    launchRunnerAnchorPrice: runnerSeed.anchorPrice,
    // CLMM valuation anchor starts at the entry print: price, bin and value.
    // REBALANCE re-stamps it (executePaperRebalance) so re-centering a range
    // never re-prices the original deposit across new bins.
    valuationAnchorPriceUsd: pool.currentPrice,
    valuationAnchorBinId: input.activeBinId,
    valuationAnchorValueUsd: input.depositedUsd,
    valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
    entryDistribution: input.entryStrategySpec,
    redistributionAnchorBinId: input.activeBinId,
  };
}

/** Paper rebalance cost knob: non-negative finite or 0. */
export function resolvePaperRebalanceCostUsd(value: number | undefined): number {
  const costUsd = value ?? 0;
  return finiteNonNegativeNumber(costUsd) ? costUsd : 0;
}

/** Derived ladder halves (null = fall back to a single position). */
export interface PaperLadderPlan {
  readonly halfSize: number;
  readonly tightHalf: number;
  readonly wideHalf: number;
}

/** Ladder range halves from operator widths (5-bin tight floor). */
interface LadderRangeHalves {
  readonly tightHalf: number;
  readonly wideHalf: number;
}
function ladderRangeHalves(
  halfWidth: number | undefined,
  tightMult: number | undefined,
  wideMult: number | undefined,
): LadderRangeHalves {
  return {
    tightHalf: Math.max(5, Math.round((halfWidth ?? 20) * (tightMult ?? 0.6))),
    wideHalf: Math.round((halfWidth ?? 20) * (wideMult ?? 1.6)),
  };
}

/** Ladder capacity: headroom for the tight+wide pair portfolio- and pool-wide. */
function ladderCapacityOk(deps: PaperExecDeps, poolCount: number): boolean {
  return (
    deps.trackedPositions.size + 2 <= (deps.maxOpenPositions ?? 3) &&
    poolCount + 2 <=
      effectiveMaxPositionsPerPool(deps.maxPositionsPerPool, deps.ladderEnabled === true)
  );
}

/** Ladder eligibility + derived halves: tight harvests fees, wide survives chop. */
function paperLadderEligible(deps: PaperExecDeps): boolean {
  if (deps.ladderEnabled !== true) return false;
  // Research entries (and support-range entries with explicit asym bounds)
  // have validated single-band geometry; splitting into tight/wide legs would
  // change the hypothesis after validation.
  if (deps.entryRangeBounds !== undefined) return false;
  return deps.solBidResearch !== true && deps.solBidResearchExitSwapCostPct === undefined;
}

/** Split decision shared by the paper dispatcher and the ENTER quality gates. */
export interface PaperLadderSplit {
  readonly halfSizeUsd: number;
  readonly tightHalf: number;
  readonly wideHalf: number;
}

export function resolvePaperLadderSplit(input: {
  readonly eligible: boolean;
  readonly positionSizeUsd: number;
  readonly capacityOk: boolean;
  readonly halfWidth: number | undefined;
  readonly tightMult: number | undefined;
  readonly wideMult: number | undefined;
  /**
   * AX-CAP: the per-ENTRY minimum each LEG must clear. Splitting spends the
   * entry overhead (fixed rent + tx + swap cost) once per leg, so a ticket that
   * clears the minimum as a whole can still produce two legs that each lose
   * money. When either leg would fall below this, the split is refused and the
   * ticket stays whole.
   */
  readonly minLegUsd?: number | undefined;
}): PaperLadderSplit | null {
  if (!input.eligible || input.positionSizeUsd < 20 || !input.capacityOk) return null;
  const halfSizeUsd = input.positionSizeUsd / 2;
  const minLegUsd =
    input.minLegUsd !== undefined && Number.isFinite(input.minLegUsd) && input.minLegUsd > 0
      ? input.minLegUsd
      : 0;
  if (halfSizeUsd < minLegUsd) return null;
  const halves = ladderRangeHalves(input.halfWidth, input.tightMult, input.wideMult);
  return { halfSizeUsd, tightHalf: halves.tightHalf, wideHalf: halves.wideHalf };
}

export function paperLadderPlan(
  deps: PaperExecDeps,
  decision: AgentDecision,
  liveExited: PositionRecord | undefined,
): PaperLadderPlan | null {
  const poolCount = positionsForPool(deps.trackedPositions, decision.poolAddress).length;
  const split = resolvePaperLadderSplit({
    eligible: paperLadderEligible(deps) && liveExited === undefined,
    positionSizeUsd: decision.positionSizeUsd ?? 0,
    capacityOk: ladderCapacityOk(deps, poolCount),
    halfWidth: deps.entryRangeHalfWidth,
    tightMult: deps.ladderTightMult,
    wideMult: deps.ladderWideMult,
    minLegUsd: deps.paperLadderMinLegUsd,
  });
  if (split === null) return null;
  return { halfSize: split.halfSizeUsd, tightHalf: split.tightHalf, wideHalf: split.wideHalf };
}

/** Lane identity stamped on ENTER events (normal lane has no positionMode). */
export function strategyIdOf(pos: PositionRecord): string {
  return pos.positionMode ?? "normal";
}

/**
 * Paper entry reality (W3-FIDELITY): deterministic swap cost + tx gas +
 * priority fee + refundable rent lock. `solBidResearch` entries and FORCED
 * single-sided deposits are funded from a leg already in the wallet, so the
 * entry needs no swap on the deposited leg — only gas/priority/rent apply.
 */
interface PaperEntryRealityDeps {
  readonly runnerSwapCostPct: number;
  readonly harvestTxCostUsdEst: number;
  readonly paperPriorityFeeUsd?: number | undefined;
  readonly paperRentLockLamports?: number | undefined;
  readonly solPriceUsd?: number | undefined;
  readonly solBidResearch?: boolean | undefined;
  readonly solBidResearchExitSwapCostPct?: number | undefined;
}

export function resolvePaperEntryReality(
  deps: PaperEntryRealityDeps,
  positionSizeUsd: number,
  /**
   * The entry is a forced single-sided deposit (`onlySide`): the whole
   * position is funded from one held leg, so no entry swap happens and a
   * round-trip swap charge on the full size would be phantom cost (a $30
   * hot-window SOL bid charged ~50% of its size before earning anything).
   */
  singleSidedDeposit = false,
): EntryOverhead {
  return modelEntryOverhead({
    positionSizeUsd,
    swapCostPct: deps.runnerSwapCostPct,
    txCostUsd: deps.harvestTxCostUsdEst,
    priorityFeeUsd: deps.paperPriorityFeeUsd ?? DEFAULT_PAPER_PRIORITY_FEE_USD,
    rentLockLamports: deps.paperRentLockLamports ?? DEFAULT_PAPER_RENT_LOCK_LAMPORTS,
    solPriceUsd: deps.solPriceUsd ?? DEFAULT_SOL_PRICE_USD,
    swapRequired:
      !singleSidedDeposit &&
      deps.solBidResearch !== true &&
      deps.solBidResearchExitSwapCostPct === undefined,
  });
}

/** ENTER-event audit fields for the execution-reality components. */
export function paperEntryRealityMetadata(overhead: EntryOverhead) {
  return {
    entryOverheadUsd: overhead.nonRefundableUsd,
    entrySwapCostUsd: overhead.swapCostUsd,
    entryTxGasUsd: overhead.txGasUsd,
    entryPriorityFeeUsd: overhead.priorityFeeUsd,
    rentLockLamports: overhead.rentLockLamports,
    rentLockUsd: overhead.rentLockUsd,
    entrySolPriceSource: overhead.solPriceSource,
  };
}

/** Persist one paper ladder leg (record + baseline + ENTER event). */
export function savePaperLadderLeg(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
  entryStrategySpec: EntryStrategySpec,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
  lowerBinId: number,
  upperBinId: number,
  halfSize: number,
  label: "tight" | "wide",
  pairId: string,
): Effect.Effect<string, never> {
  return Effect.gen(function* () {
    const pos = buildPaperPositionRecord({
      decision,
      pool,
      positionId: `paper-${decision.poolAddress}-${randomUUID()}`,
      positionPubKey: null,
      depositedUsd: halfSize,
      fullSizeUsd: halfSize,
      activeBinId: pool.activeBinId,
      lowerBinId,
      upperBinId,
      entryStrategySpec,
      launchRunner: deps.launchRunner,
      entrySingleSidedSide: deps.entrySingleSidedSide ?? decision.entrySingleSidedSide,
      signalTimestamp,
      signalSnapshotId,
      entrySolPriceUsd: solPriceOrNull(deps.cycleSolPriceUsd),
      cumulativeFlowsSolTracked: solPriceOrNull(deps.cycleSolPriceUsd) !== null,
      entryMcapUsd: deps.entryMcapUsd,
    });
    deps.trackedPositions.set(pos.positionId, pos);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    emitPositionOpenedEvent(pos, "paper");
    const entryReality = resolvePaperEntryReality(
      deps,
      halfSize,
      deps.entrySingleSidedSide !== undefined,
    );
    deps.debitPaperCash?.(halfSize + entryReality.totalCashOutUsd);
    deps.lockPaperRent?.(entryReality.rentLockUsd);
    if (pos.positionMode !== "launch") {
      yield* persistMetadataIfSupported(
        deps.db,
        `yieldbase:${pos.positionId}`,
        JSON.stringify({ entryAprPct: deps.entryAprPct ?? 0, at: Date.now() }),
      );
    }
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "ENTER",
        valueUsd: halfSize,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          upperBinId: pos.upperBinId,
          lowerBinId: pos.lowerBinId,
          depositMode: entryDepositModeForSingleSidedSide(
            deps.entrySingleSidedSide ?? decision.entrySingleSidedSide,
          ),
          ...marketStageEventField(deps.marketStage),
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          ladder: label,
          pairId,
          entryDistribution: entryStrategySpec,
          ...paperEntryRealityMetadata(entryReality),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    return pos.positionId;
  });
}

/**
 * Paper close settlement (W3-FIDELITY): entry overhead paid at ENTER (stored
 * on the ENTER event, legacy rows fall back to the current model), exit
 * settlement shortfall/chunking + conditional fee conversion + tx/harvest
 * costs, modeled rebalance costs, exact refundable rent-lock return, and the
 * explicit 4-part PnL decomposition.
 */
export interface PaperExitSettlement {
  realizedPnlUsd: number;
  /** SOL-denominated realized PnL; null when either SOL price is unknown. */
  realizedPnlSol: number | null;
  /** All modeled costs included in realized PnL. */
  modeledCostsUsd: number;
  /** Exit-only costs still due from paper cash at EXIT (plus legacy entry overhead). */
  closeCostsUsd: number;
  /** Exact refundable rent lock returned to paper cash at close. */
  rentLockRefundUsd: number;
  entryOverheadUsd: number;
  entrySwapCostUsd: number;
  entryTxGasUsd: number;
  entryPriorityFeeUsd: number;
  exitSlippageUsd: number;
  exitShortfallUsd: number;
  exitShortfallBps: number;
  exitChunks: number;
  extraSettlementTxCostUsd: number;
  feeConversionCostUsd: number;
  harvestCostUsd: number;
  pnlDecomposition: PnlDecomposition;
}

interface PaperEnterRealityMeta {
  readonly entryOverheadUsd: number;
  readonly swapCostUsd: number;
  readonly txGasUsd: number;
  readonly priorityFeeUsd: number;
  readonly rentLockLamports: number;
  readonly rentLockUsd: number;
}

export const PaperEnterRealityMetaSchema = z.object({
  entryOverheadUsd: z.number().finite().nonnegative().optional(),
  entrySwapCostUsd: z.number().finite().nonnegative().optional(),
  entryTxGasUsd: z.number().finite().nonnegative().optional(),
  entryPriorityFeeUsd: z.number().finite().nonnegative().optional(),
  rentLockLamports: z.number().finite().nonnegative().optional(),
  rentLockUsd: z.number().finite().nonnegative().optional(),
});

export function parseJsonMetadata(raw: string): JsonValue | null {
  try {
    // SAFETY: JSON.parse returns JSON-shaped values; callers validate with zod schemas.
    return JSON.parse(raw) as JsonValue;
  } catch {
    return null;
  }
}

// oxlint-disable-next-line complexity -- ENTER metadata field fallback chain.
export function parsePaperEnterRealityMeta(
  events: ReadonlyArray<PaperPositionEvent>,
  positionId: string,
): PaperEnterRealityMeta | null {
  for (const event of events) {
    if (event.event !== "ENTER" || event.positionId !== positionId || event.metadata === null) {
      continue;
    }
    const parsed = parseJsonMetadata(event.metadata);
    if (parsed === null) continue;
    const result = PaperEnterRealityMetaSchema.safeParse(parsed);
    if (!result.success) continue;
    const meta = result.data;
    if (meta.entryOverheadUsd === undefined) continue;
    return {
      entryOverheadUsd: meta.entryOverheadUsd,
      swapCostUsd: meta.entrySwapCostUsd ?? meta.entryOverheadUsd,
      txGasUsd: meta.entryTxGasUsd ?? 0,
      priorityFeeUsd: meta.entryPriorityFeeUsd ?? 0,
      rentLockLamports: Math.floor(meta.rentLockLamports ?? 0),
      rentLockUsd: meta.rentLockUsd ?? 0,
    };
  }
  return null;
}

export interface PaperRebalanceMetadata {
  readonly modeledCostUsd?: number;
  readonly topUpUsd?: number;
  readonly compounded?: boolean;
  readonly scaleIn?: boolean;
}

export interface PaperPositionEvent {
  readonly event: string;
  readonly positionId: string | null;
  readonly valueUsd?: number | null;
  readonly metadata: string | null;
}

export function parsePaperRebalanceMetadata(raw: string): PaperRebalanceMetadata | null {
  try {
    // SAFETY: Metadata is written by the paper executor; numeric consumers validate finite non-negative values before arithmetic.
    return JSON.parse(raw) as PaperRebalanceMetadata;
  } catch {
    return null;
  }
}

function paperRebalanceMetadataFor(
  event: PaperPositionEvent,
  positionId: string,
): PaperRebalanceMetadata | null {
  if (event.event !== "REBALANCE" || event.positionId !== positionId || event.metadata === null) {
    return null;
  }
  return parsePaperRebalanceMetadata(event.metadata);
}

export function paperRebalanceCostsUsd(
  events: ReadonlyArray<PaperPositionEvent>,
  positionId: string,
): number {
  let total = 0;
  for (const event of events) {
    const modeledCostUsd = paperRebalanceMetadataFor(event, positionId)?.modeledCostUsd;
    if (modeledCostUsd === undefined || !finiteNonNegativeNumber(modeledCostUsd)) continue;
    total += modeledCostUsd;
  }
  return total;
}

interface PaperCompoundMetadata {
  readonly kind?: string;
  readonly compoundedFeesUsd?: number;
}

function parsePaperCompoundMetadata(raw: string): PaperCompoundMetadata | null {
  try {
    // SAFETY: Metadata is written by the paper auto-compound path; the kind and numeric fields are validated before arithmetic.
    return JSON.parse(raw) as PaperCompoundMetadata;
  } catch {
    return null;
  }
}

function paperCompoundEventFeesUsd(event: PaperPositionEvent, positionId: string): number {
  if (event.event !== "COMPOUND") return 0;
  if (event.positionId !== positionId) return 0;
  if (event.metadata === null) return 0;
  const compoundMetadata = parsePaperCompoundMetadata(event.metadata);
  if (compoundMetadata?.kind !== "paper_compound") return 0;
  const compoundedFeesUsd = compoundMetadata.compoundedFeesUsd;
  if (compoundedFeesUsd === undefined) return 0;
  return finiteNonNegativeNumber(compoundedFeesUsd) ? compoundedFeesUsd : 0;
}

function paperRebalanceCompoundedFeesUsd(
  event: PaperPositionEvent,
  positionId: string,
  launchRunner: boolean,
): number {
  const metadata = paperRebalanceMetadataFor(event, positionId);
  if (metadata === null) return 0;
  const compounded =
    metadata.compounded === true || (metadata.scaleIn === true && launchRunner === false);
  if (!compounded) return 0;
  const topUpUsd = metadata.topUpUsd;
  if (topUpUsd === undefined) return 0;
  return finiteNonNegativeNumber(topUpUsd) ? topUpUsd : 0;
}

function paperCompoundedFeesUsd(
  events: ReadonlyArray<PaperPositionEvent>,
  positionId: string,
  launchRunner: boolean,
): number {
  let total = 0;
  for (const event of events) {
    // Paper auto-compound moves accrued fees into cost basis/value WITHOUT a
    // ledger claim debit; cumulative_fees_claimed_usd still carries them, so
    // they must be excluded from liquid fees or the exit cash credit
    // double-counts them (once via currentValue, once via liquid fees).
    if (event.event === "COMPOUND") {
      total += paperCompoundEventFeesUsd(event, positionId);
    } else {
      total += paperRebalanceCompoundedFeesUsd(event, positionId, launchRunner);
    }
  }
  return total;
}

export function paperLiquidFeesUsd(
  position: PositionRecord,
  events: ReadonlyArray<{
    readonly event: string;
    readonly positionId: string | null;
    readonly metadata: string | null;
  }>,
): number {
  const claimed = finiteNonNegativeNumber(position.cumulativeFeesClaimedUsd)
    ? position.cumulativeFeesClaimedUsd
    : 0;
  return Math.max(
    claimed - paperCompoundedFeesUsd(events, position.positionId, isLaunchRunnerPosition(position)),
    0,
  );
}

export type PaperCloseCostDeps = Pick<
  PaperExecDeps,
  | "runnerSwapCostPct"
  | "feeCaptureHarvestCostUsd"
  | "feeCaptureConversionCostPct"
  | "harvestTxCostUsdEst"
  | "solPriceUsd"
  | "cycleSolPriceUsd"
  | "solBidResearchExitSwapCostPct"
  | "paperExitShortfallBps"
  | "paperRentLockLamports"
  | "paperPriorityFeeUsd"
  | "settlementMaxImpactPct"
  | "feeDestination"
  | "stablecoinMints"
>;

export function resolvePaperCloseCostsUsd(
  pos: PositionRecord,
  deps: PaperCloseCostDeps,
  ageDays: number,
  solBidXLegValueUsd: number,
): number {
  if (deps.solBidResearchExitSwapCostPct !== undefined) {
    return solBidPaperCloseCostsUsd({
      positionSizeUsd: pos.depositedUsd,
      ageDays,
      cumulativeGrossFeesUsd: pos.cumulativeFeesClaimedUsd,
      exitSwapCostPct: deps.solBidResearchExitSwapCostPct,
      xLegValueUsd: solBidXLegValueUsd,
      harvestCostUsd: deps.feeCaptureHarvestCostUsd,
      conversionCostPct: deps.feeCaptureConversionCostPct,
      txCostUsd: deps.harvestTxCostUsdEst,
    });
  }
  return paperCloseCostsUsd({
    positionSizeUsd: pos.depositedUsd,
    ageDays,
    cumulativeGrossFeesUsd: pos.cumulativeFeesClaimedUsd,
    swapCostPct: deps.runnerSwapCostPct,
    harvestCostUsd: deps.feeCaptureHarvestCostUsd,
    conversionCostPct: deps.feeCaptureConversionCostPct,
    txCostUsd: deps.harvestTxCostUsdEst,
  });
}

// oxlint-disable-next-line complexity -- config-to-executor dep mapping across optional knobs.
export function paperCloseCostDepsFromConfig(
  config: AppConfig,
  cycleSolPriceUsd?: number | null,
): PaperCloseCostDeps {
  const dynamicCycleSolPriceUsd =
    config.paperUseLiveSolPrice !== false ? solPriceOrNull(cycleSolPriceUsd) : null;
  return {
    solPriceUsd: config.solPriceUsd,
    ...(dynamicCycleSolPriceUsd !== null
      ? { cycleSolPriceUsd: dynamicCycleSolPriceUsd }
      : undefined),
    runnerSwapCostPct: config.runnerSwapCostPct,
    feeCaptureHarvestCostUsd: config.feeCaptureHarvestCostUsd,
    feeCaptureConversionCostPct: config.feeCaptureConversionCostPct,
    harvestTxCostUsdEst: config.harvestTxCostUsdEst,
    ...(config.paperExitShortfallBps !== undefined
      ? { paperExitShortfallBps: config.paperExitShortfallBps }
      : undefined),
    ...(config.paperRentLockLamports !== undefined
      ? { paperRentLockLamports: config.paperRentLockLamports }
      : undefined),
    ...(config.paperPriorityFeeUsd !== undefined
      ? { paperPriorityFeeUsd: config.paperPriorityFeeUsd }
      : undefined),
    ...(config.settlementMaxImpactPct !== undefined
      ? { settlementMaxImpactPct: config.settlementMaxImpactPct }
      : undefined),
    ...(config.feeDestination !== undefined
      ? { feeDestination: config.feeDestination }
      : undefined),
    stablecoinMints: config.stablecoinMints,
    ...(solBidResearchActive(config.solBidResearchEnabled, config.paperTrading)
      ? {
          solBidResearchExitSwapCostPct:
            config.solBidResearchExitSwapCostPct ?? SOL_BID_RESEARCH_DEFAULT_EXIT_SWAP_COST_PCT,
        }
      : undefined),
  };
}

function hedgeShadowConfigFromConfig(config: AppConfig): HedgeShadowConfig {
  return {
    hedgeRatio: config.hedgeShadowRatio ?? HEDGE_SHADOW_DEFAULTS.ratio,
    rebalanceBandPct: config.hedgeShadowRebalanceBandPct ?? HEDGE_SHADOW_DEFAULTS.rebalanceBandPct,
    fundingAprPct: config.hedgeShadowFundingAprPct ?? HEDGE_SHADOW_DEFAULTS.fundingAprPct,
    feeBps: config.hedgeShadowFeeBps ?? HEDGE_SHADOW_DEFAULTS.feeBps,
    slippageBps: config.hedgeShadowSlippageBps ?? HEDGE_SHADOW_DEFAULTS.slippageBps,
    minNotionalUsd: config.hedgeShadowMinNotionalUsd ?? HEDGE_SHADOW_DEFAULTS.minNotionalUsd,
  };
}

export interface ShadowHedgeExecConfig {
  readonly config: HedgeShadowConfig;
  readonly allowlistMints: ReadonlySet<string>;
}

export function shadowHedgeExecConfigFromConfig(
  config: AppConfig,
): ShadowHedgeExecConfig | undefined {
  if (!hedgeShadowActive(config.hedgeShadowEnabled, config.paperTrading)) return undefined;
  return {
    config: hedgeShadowConfigFromConfig(config),
    allowlistMints: config.hedgeShadowAllowlistMints ?? new Set<string>(),
  };
}

export interface PaperShadowHedgeMarkDetails {
  readonly xLegUsd: number;
  readonly totalUsd: number;
}

interface PaperShadowHedgeUpdateInput {
  readonly db: DbApi;
  readonly memory: MemoryApi;
  readonly config: AppConfig;
  readonly pos: PositionRecord;
  readonly pool: PoolState;
  readonly poolAddress: string;
  readonly markDetails: PaperShadowHedgeMarkDetails | null;
  readonly notedUnhedgeable: Set<string>;
}

type PaperHedgeObservation =
  | { readonly kind: "skip" }
  | { readonly kind: "unhedgeable"; readonly mint: string }
  | {
      readonly kind: "update";
      readonly mint: string;
      readonly markPriceUsd: number;
      readonly tokenXQty: number;
      readonly shadowHedge: ShadowHedgeExecConfig;
    };

type PaperHedgeUpdatePlan =
  | { readonly kind: "none" }
  | { readonly kind: "corrupt" }
  | {
      readonly kind: "updated";
      readonly state: HedgeShadowState;
      readonly rebalanced: boolean;
      readonly targetQty: number;
    };

function resolvePaperHedgeTokenXQty(
  pos: PositionRecord,
  markDetails: PaperShadowHedgeMarkDetails | null,
  markPriceUsd: number,
): number | null {
  if (markDetails !== null) {
    const xLegUsd = markDetails.xLegUsd;
    if (!Number.isFinite(xLegUsd) || xLegUsd < 0) return null;
    return xLegUsd / markPriceUsd;
  }
  if (pos.entryAmountXUsd !== 0) return null;
  const yUsd = pos.entryAmountYUsd;
  return yUsd != null && Number.isFinite(yUsd) && yUsd > 0 ? 0 : null;
}

function resolvePaperHedgeObservation(input: {
  readonly config: AppConfig;
  readonly pos: PositionRecord;
  readonly pool: PoolState;
  readonly markDetails: PaperShadowHedgeMarkDetails | null;
}): PaperHedgeObservation {
  if (!hedgeShadowActive(input.config.hedgeShadowEnabled, input.config.paperTrading)) {
    return { kind: "skip" };
  }
  if (input.pos.positionPubKey != null) return { kind: "skip" };
  const shadowHedge = shadowHedgeExecConfigFromConfig(input.config);
  if (shadowHedge === undefined) return { kind: "skip" };
  const mint = input.pool.tokenX;
  if (!isHedgeableMint(mint, shadowHedge.allowlistMints)) {
    return { kind: "unhedgeable", mint };
  }
  const markPriceUsd = resolveHedgeMarkPriceUsd({
    tokenXPriceUsd: input.pool.tokenXPriceUsd,
    currentPrice: input.pool.currentPrice,
    tokenYPriceUsd: input.pool.tokenYPriceUsd,
  });
  if (markPriceUsd === null) return { kind: "skip" };
  const tokenXQty = resolvePaperHedgeTokenXQty(input.pos, input.markDetails, markPriceUsd);
  if (tokenXQty === null || !Number.isFinite(tokenXQty) || tokenXQty < 0) {
    return { kind: "skip" };
  }
  return { kind: "update", mint, markPriceUsd, tokenXQty, shadowHedge };
}

function planPaperShadowHedgeUpdate(input: {
  readonly raw: string | null;
  readonly observation: Extract<PaperHedgeObservation, { readonly kind: "update" }>;
  readonly positionId: string;
  readonly nowMs: number;
}): PaperHedgeUpdatePlan {
  const parsed = parseHedgeShadowState(input.raw);
  if (parsed === null && input.raw !== null && input.raw.trim() !== "") {
    return { kind: "corrupt" };
  }
  const state =
    parsed ??
    createHedgeShadowState({
      positionId: input.positionId,
      mint: input.observation.mint,
      nowMs: input.nowMs,
    });
  const last = state.lastUpdatedAtMs;
  const dtMs = last !== null && last > 0 ? Math.max(0, input.nowMs - last) : 0;
  const accrued = accrueHedgeFunding(
    state,
    input.observation.markPriceUsd,
    dtMs,
    input.observation.shadowHedge.config.fundingAprPct,
  );
  const targetQty = computeTargetShortTokenQty(
    input.observation.tokenXQty,
    input.observation.shadowHedge.config.hedgeRatio,
  );
  const next = evaluateHedgeRebalance(
    accrued,
    targetQty,
    input.observation.markPriceUsd,
    input.observation.shadowHedge.config,
  );
  return {
    kind: "updated",
    state: { ...next, lastUpdatedAtMs: input.nowMs },
    rebalanced: next.orderCount > accrued.orderCount,
    targetQty,
  };
}

function noteUnhedgeablePaperHedgeMint(
  input: PaperShadowHedgeUpdateInput,
  mint: string,
): Effect.Effect<void, never> {
  if (input.notedUnhedgeable.has(input.pos.positionId)) return Effect.void;
  input.notedUnhedgeable.add(input.pos.positionId);
  const content =
    `[hedge-shadow] skipped ${input.pos.positionId} on ${input.poolAddress}: token X mint ` +
    `${mint === "" ? "unknown" : mint} is not in HEDGE_SHADOW_ALLOWLIST_MINTS — unhedgeable mint left unhedged`;
  logger.info(content, {
    pool: input.poolAddress,
    position: input.pos.positionId,
    mint,
  });
  return input.memory
    .upsert({ category: "warning", content, poolAddress: input.poolAddress })
    .pipe(Effect.catch(() => Effect.void));
}

export function updatePaperShadowHedgeForPosition(
  input: PaperShadowHedgeUpdateInput,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const observation = resolvePaperHedgeObservation(input);
    if (observation.kind === "skip") return;
    if (observation.kind === "unhedgeable") {
      yield* noteUnhedgeablePaperHedgeMint(input, observation.mint);
      return;
    }
    const key = hedgeShadowMetaKey(input.pos.positionId);
    const raw = yield* input.db.getMetadata(key).pipe(Effect.catch(() => Effect.succeed(null)));
    const plan = planPaperShadowHedgeUpdate({
      raw,
      observation,
      positionId: input.pos.positionId,
      nowMs: Date.now(),
    });
    if (plan.kind === "none") return;
    if (plan.kind === "corrupt") {
      logger.warn("[hedge-shadow] unreadable persisted state — skipping update", {
        pool: input.poolAddress,
        position: input.pos.positionId,
      });
      return;
    }
    if (plan.rebalanced) {
      logger.info("[hedge-shadow] simulated rebalance", {
        pool: input.poolAddress,
        position: input.pos.positionId,
        markPriceUsd: observation.markPriceUsd,
        targetShortQty: plan.targetQty,
        currentShortQty: plan.state.currentShortQty,
        orders: plan.state.orderCount,
        hedgeCostsUsd: plan.state.hedgeCostsUsd,
      });
    }
    yield* persistMetadataIfSupported(input.db, key, serializeHedgeShadowState(plan.state));
  });
}
