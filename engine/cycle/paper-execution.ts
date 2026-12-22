/**
 * Paper ENTER path: the TP-ladder pair, position finalization, `executePaper`
 * and the paper cash ledger. Nothing here touches a wallet or submits a tx.
 */

import { PositionRecord } from "../db-service.js";
import {
  finiteNonNegativeNumber,
  persist,
  persistMetadataIfSupported,
  positionsForPool,
  resolveEntryRangeForExecution,
  type DecisionExecutionResult,
  type EntryExecutionBounds,
} from "../execution-helpers.js";
import { executePaperExit, executePaperRebalance } from "../paper-execution.js";
import {
  buildPaperPositionRecord,
  clearSolBidFillMarkerIfResearch,
  PaperEnterRealityMetaSchema,
  paperEntryRealityMetadata,
  paperLadderPlan,
  parseJsonMetadata,
  parsePaperRebalanceMetadata,
  persistSupportRangeEntryMetadataStrict,
  resolvePaperEntryReality,
  savePaperLadderLeg,
  strategyIdOf,
  supportRangeEventFields,
  type PaperExecDeps,
  type PaperExecPool,
  type PaperLadderPlan,
  type PaperPositionEvent,
  type PaperRebalanceMetadata,
  type ShadowHedgeExecConfig,
  type SupportRangeMetadataWriteOutcome,
} from "../paper-ledger.js";
import { isLaunchRunnerPosition } from "../launch-position.js";
import { solPriceOrNull } from "../pnl.js";
import { type DbApi, type StrategyApi } from "../services.js";
import { AgentDecision, EntrySingleSidedSide, EntryStrategySpec } from "../types.js";
import { finiteNonNegativeValue } from "./cycle-support.js";
import { randomUUID } from "crypto";
import { Effect } from "effect";

/** Paper ladder ENTER: tight+wide pair under one shared pair id. */
function executePaperLadderEnter(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
  entryStrategySpec: EntryStrategySpec,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
  ladderPlan: PaperLadderPlan,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const { halfSize } = ladderPlan;
    // Shared pair id: the tight+wide legs are ONE split unit for the
    // equal-capital cohort comparison (a $10+$10 pair vs a $20 single).
    const pairId = `paper-${decision.poolAddress}-${randomUUID()}`;
    const tightRange = deps.strategy.recommendBinRange(
      pool.activeBinId,
      pool.binStep,
      ladderPlan.tightHalf,
      deps.entryDipOffsetBins,
    );
    const wideRange = deps.strategy.recommendBinRange(
      pool.activeBinId,
      pool.binStep,
      ladderPlan.wideHalf,
      deps.entryDipOffsetBins,
    );
    const positionIds: string[] = [];
    for (const [range, label] of [[tightRange, "tight"] as const, [wideRange, "wide"] as const]) {
      positionIds.push(
        yield* savePaperLadderLeg(
          deps,
          decision,
          pool,
          entryStrategySpec,
          signalTimestamp,
          signalSnapshotId,
          range.lowerBinId,
          range.upperBinId,
          halfSize,
          label,
          pairId,
        ),
      );
    }
    return { executed: true, error: undefined, positionIds, ladderPairId: pairId };
  });
}

function supportRangeMetadataError(outcome: SupportRangeMetadataWriteOutcome): string {
  return outcome.error ?? "[support-range] metadata persist failed";
}

interface FinalizePaperEnterArgs {
  readonly deps: PaperExecDeps;
  readonly decision: AgentDecision;
  readonly pool: PaperExecPool;
  readonly entryStrategySpec: EntryStrategySpec;
  readonly signalTimestamp: number | undefined;
  readonly signalSnapshotId: number | undefined;
  readonly liveExited: PositionRecord | undefined;
  readonly recommended: EntryExecutionBounds;
  readonly positionSizeUsd: number;
  readonly paperPositionId: string;
}

function finalizePaperEnterPosition(
  args: FinalizePaperEnterArgs,
): Effect.Effect<DecisionExecutionResult, never> {
  const { deps, decision, pool, entryStrategySpec, liveExited, recommended } = args;
  return Effect.gen(function* () {
    const pos = buildPaperPositionRecord({
      decision,
      pool,
      positionId: args.paperPositionId,
      positionPubKey: liveExited ? liveExited.positionPubKey : null,
      depositedUsd: args.positionSizeUsd,
      fullSizeUsd: args.positionSizeUsd,
      activeBinId: pool.activeBinId,
      lowerBinId: recommended.lowerBinId,
      upperBinId: recommended.upperBinId,
      entryStrategySpec,
      launchRunner: deps.launchRunner,
      entrySingleSidedSide: deps.entrySingleSidedSide,
      signalTimestamp: args.signalTimestamp,
      signalSnapshotId: args.signalSnapshotId,
      paperExitedAt: liveExited ? liveExited.paperExitedAt : null,
      entrySolPriceUsd: solPriceOrNull(deps.cycleSolPriceUsd) ?? deps.solPriceUsd ?? null,
      cumulativeFlowsSolTracked: solPriceOrNull(deps.cycleSolPriceUsd) !== null,
    });
    deps.trackedPositions.set(pos.positionId, pos);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    yield* clearSolBidFillMarkerIfResearch(deps, pos.positionId);
    const entryReality = resolvePaperEntryReality(deps, args.positionSizeUsd);
    deps.debitPaperCash?.(args.positionSizeUsd + entryReality.totalCashOutUsd);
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
        valueUsd: args.positionSizeUsd,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          pairId: pos.positionId,
          entryDistribution: entryStrategySpec,
          ...paperEntryRealityMetadata(entryReality),
          ...supportRangeEventFields(decision),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    return { executed: true, error: undefined, positionIds: [pos.positionId] };
  });
}

/** Paper ENTER: laddered tight+wide pair or a single position (paper/live parity range). */
function executePaperEnter(
  deps: PaperExecDeps,
  decision: AgentDecision,
  pool: PaperExecPool,
  entryStrategySpec: EntryStrategySpec,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    // Legacy parity: re-entering a pool whose live position was paper-exited
    // keeps the live identity so the rows merge instead of duplicating.
    const liveExited = positionsForPool(deps.trackedPositions, decision.poolAddress).find(
      (p) => p.paperExitedAt !== null && p.positionPubKey !== null,
    );
    // Laddering: tight+wide split (paper-first, OFF by default). Reuses existing
    // MAX_POSITIONS_PER_POOL capacity; tight harvests fees, wide survives chop.
    // Fail-closed: single position when capacity, size, or live-identity would break the invariant.
    const ladderPlan = paperLadderPlan(deps, decision, liveExited);
    if (ladderPlan) {
      return yield* executePaperLadderEnter(
        deps,
        decision,
        pool,
        entryStrategySpec,
        signalTimestamp,
        signalSnapshotId,
        ladderPlan,
      );
    }
    // Paper/live parity: the simulated range comes from the same
    // recommendBinRange live entries use, so paper validates real behavior.
    // Support-range entries carry explicit asym bounds from the decision.
    const recommended = resolveEntryRangeForExecution(
      deps.strategy,
      deps.entryRangeBounds,
      pool.activeBinId,
      pool.binStep,
      deps.entryRangeHalfWidth,
      deps.entryDipOffsetBins,
    );
    const positionSizeUsd = decision.positionSizeUsd ?? 0;
    const paperPositionId = liveExited
      ? liveExited.positionPubKey!
      : `paper-${decision.poolAddress}-${randomUUID()}`;
    // Durable metadata-first: support-range lifecycle relies on this row, so
    // write it BEFORE the position/cash/event mutations and abort on failure.
    const supportRangeMetadata = yield* persistSupportRangeEntryMetadataStrict(
      deps.db,
      decision,
      paperPositionId,
      pool.currentPrice,
    );
    if (!supportRangeMetadata.ok) {
      return { executed: false, error: supportRangeMetadataError(supportRangeMetadata) };
    }
    return yield* finalizePaperEnterPosition({
      deps,
      decision,
      pool,
      entryStrategySpec,
      signalTimestamp,
      signalSnapshotId,
      liveExited,
      recommended,
      positionSizeUsd,
      paperPositionId,
    });
  });
}

export function executePaper(
  deps: {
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
    /** Validated dynamic cycle SOL price for per-flow event-time SOL valuation;
     *  absent → per-flow SOL fields stay NULL (never the config fallback). */
    cycleSolPriceUsd?: number;
    /** Laddering: tight+wide split (OFF by default, paper-first). */
    ladderEnabled?: boolean;
    ladderTightMult?: number;
    ladderWideMult?: number;
    maxOpenPositions?: number;
    maxPositionsPerPool?: number;
    entryDipOffsetBins?: number;
    /** Forced single-sided leg for a below-market dip band (quote Y). */
    entrySingleSidedSide?: EntrySingleSidedSide | undefined;
    /** Runner-lane provenance from the dispatcher (launch/runner lane only). */
    launchRunner?: boolean;
    /** G2 rotation-arm + yield-baseline wiring (market-runner lane). */
    rotationArmMs?: number;
    runnerMinFeeApr?: number;
    entryAprPct?: number;
    poolAprByAddress?: ReadonlyMap<string, { feeAprPct: number; tvlUsd: number }>;
    /** G4 economic harvest gate values (executors have no AppConfig). */
    harvestMinNetUsd?: number;
    harvestMaxCostPct?: number;
    harvestTxCostUsdEst?: number;
    /** Paper close-time cost model (paperCloseCostsUsd): round-trip swaps,
     *  harvest rate, conversion haircut and tx cost. Absent → the same
     *  defaults the expected-profit gate assumes (never silent zero). */
    runnerSwapCostPct?: number;
    feeCaptureHarvestCostUsd?: number;
    feeCaptureConversionCostPct?: number;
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
    rugExitLossPct?: number;
    rugTokenBlockMs?: number;
    stablecoinMints?: ReadonlySet<string>;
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
    /** AX-CAP: per-leg minimum for the paper ladder split (a leg below this is
     *  refused, leaving the ticket whole). */
    paperLadderMinLegUsd?: number | undefined;
  },
  decision: AgentDecision,
  pool: {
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
  },
  signalTimestamp?: number,
  signalSnapshotId?: number,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    // HOLD executes nothing by design — a non-execution, never an error
    // (mirrors the live executor; the tail still audits the HOLD row).
    if (decision.action === "HOLD") return { executed: false, error: undefined };
    if (decision.action === "ENTER" && decision.positionSizeUsd) {
      return yield* executePaperEnter(
        deps,
        decision,
        pool,
        deps.entryStrategySpec,
        signalTimestamp,
        signalSnapshotId,
      );
    }
    if (decision.action === "EXIT") {
      return yield* executePaperExit(deps, decision, pool);
    }
    if (decision.action === "REBALANCE") {
      return yield* executePaperRebalance(deps, decision, pool);
    }
    return { executed: false, error: `No paper execution path for action: ${decision.action}` };
  });
}

interface PaperLedgerCapital {
  entryUsd: number;
  scaleInUsd: number;
  rebalanceCostUsd: number;
  entryOverheadUsd: number;
  rentLockUsd: number;
  hasEntry: boolean;
}

interface PaperEnterCapitalMeta {
  readonly entryOverheadUsd: number;
  readonly rentLockUsd: number;
}

function parsePaperEnterCapitalMeta(raw: string | null): PaperEnterCapitalMeta {
  const empty: PaperEnterCapitalMeta = { entryOverheadUsd: 0, rentLockUsd: 0 };
  if (raw === null) return empty;
  const parsed = parseJsonMetadata(raw);
  if (parsed === null) return empty;
  const result = PaperEnterRealityMetaSchema.safeParse(parsed);
  if (!result.success) return empty;
  return {
    entryOverheadUsd: result.data.entryOverheadUsd ?? 0,
    rentLockUsd: result.data.rentLockUsd ?? 0,
  };
}

function paperFreshScaleInUsd(
  metadata: PaperRebalanceMetadata | null,
  position: PositionRecord | undefined,
): number {
  const topUpUsd = finiteNonNegativeValue(metadata?.topUpUsd);
  return metadata?.scaleIn === true &&
    metadata.compounded !== true &&
    position !== undefined &&
    isLaunchRunnerPosition(position)
    ? (topUpUsd ?? 0)
    : 0;
}

function applyPaperCapitalEvent(
  capital: PaperLedgerCapital,
  event: PaperPositionEvent,
  position: PositionRecord | undefined,
): void {
  if (event.event === "ENTER") {
    const entryUsd = finiteNonNegativeValue(event.valueUsd);
    if (entryUsd !== null) {
      capital.entryUsd += entryUsd;
      capital.hasEntry = true;
    }
    const meta = parsePaperEnterCapitalMeta(event.metadata);
    capital.entryOverheadUsd += meta.entryOverheadUsd;
    capital.rentLockUsd += meta.rentLockUsd;
    return;
  }
  if (event.event !== "REBALANCE" || event.metadata === null) return;
  const metadata = parsePaperRebalanceMetadata(event.metadata);
  if (metadata === null) return;
  const modeledCostUsd = finiteNonNegativeValue(metadata.modeledCostUsd);
  if (modeledCostUsd !== null) capital.rebalanceCostUsd += modeledCostUsd;
  capital.scaleInUsd += paperFreshScaleInUsd(metadata, position);
}

function replayPaperCapitalEvents(
  events: ReadonlyArray<PaperPositionEvent>,
  openPaperIds: ReadonlySet<string>,
  openPaperById: ReadonlyMap<string, PositionRecord>,
  capitalByPosition: Map<string, PaperLedgerCapital>,
): void {
  for (const event of events) {
    const positionId = event.positionId;
    if (positionId === null || !openPaperIds.has(positionId)) continue;
    const capital = capitalByPosition.get(positionId) ?? {
      entryUsd: 0,
      scaleInUsd: 0,
      rebalanceCostUsd: 0,
      entryOverheadUsd: 0,
      rentLockUsd: 0,
      hasEntry: false,
    };
    applyPaperCapitalEvent(capital, event, openPaperById.get(positionId));
    capitalByPosition.set(positionId, capital);
  }
}

function committedPaperCapitalUsd(
  position: PositionRecord,
  capital: PaperLedgerCapital | undefined,
): number {
  if (!Number.isFinite(position.depositedUsd)) return 0;
  const committedUsd =
    capital?.hasEntry === true
      ? capital.entryUsd + capital.scaleInUsd + capital.entryOverheadUsd + capital.rentLockUsd
      : position.depositedUsd;
  return Number.isFinite(committedUsd) ? committedUsd : position.depositedUsd;
}

function paperRebalanceCostForPosition(capital: PaperLedgerCapital | undefined): number {
  const costUsd = capital?.rebalanceCostUsd ?? 0;
  return finiteNonNegativeNumber(costUsd) ? costUsd : 0;
}

interface PaperCashLedgerState {
  readonly cashUsd: number;
  /** Refundable rent locked by open paper positions (asset, not spendable cash). */
  readonly lockedRentUsd: number;
}

export function loadPaperCashLedger(
  db: DbApi,
  seedUsd: number,
  allPositions: ReadonlyArray<PositionRecord>,
): Effect.Effect<PaperCashLedgerState, Error, never> {
  return Effect.gen(function* () {
    // AX-PERF: SQL SUM over closed paper rows (the JS reduce below only
    // needed the total, not every closed row). Both required reads PROPAGATE:
    // a read failure must never be booked as zero realized PnL or an empty
    // event list, because the omitted losses/overhead/rent would inflate the
    // session's paper cash and could authorize phantom entries.
    const closedPaperRealizedUsd = yield* db.getPaperClosedRealizedSum();
    const openPaperPositions = allPositions.filter((pos) => pos.positionPubKey === null);
    const openPaperIds = new Set(openPaperPositions.map((pos) => pos.positionId));
    const openPaperById = new Map(openPaperPositions.map((pos) => [pos.positionId, pos]));
    const capitalByPosition = new Map<string, PaperLedgerCapital>();
    for (const poolAddress of new Set(openPaperPositions.map((pos) => pos.poolAddress))) {
      const events = yield* db.getPositionEvents(poolAddress);
      replayPaperCapitalEvents(events, openPaperIds, openPaperById, capitalByPosition);
    }
    const openPaperCapitalUsd = openPaperPositions.reduce(
      (sum, pos) => sum + committedPaperCapitalUsd(pos, capitalByPosition.get(pos.positionId)),
      0,
    );
    const openPaperRebalanceCostsUsd = openPaperPositions.reduce(
      (sum, pos) => sum + paperRebalanceCostForPosition(capitalByPosition.get(pos.positionId)),
      0,
    );
    const lockedRentUsd = openPaperPositions.reduce((sum, pos) => {
      const rent = capitalByPosition.get(pos.positionId)?.rentLockUsd ?? 0;
      return sum + (finiteNonNegativeNumber(rent) ? rent : 0);
    }, 0);
    return {
      cashUsd: Math.max(
        seedUsd + closedPaperRealizedUsd - openPaperCapitalUsd - openPaperRebalanceCostsUsd,
        0,
      ),
      lockedRentUsd,
    };
  });
}
