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
import { entryDepositModeForSingleSidedSide } from "../entry-range-guard.js";
import {
  buildPaperPositionRecord,
  clearSolBidFillMarkerIfResearch,
  PaperEnterRealityMetaSchema,
  paperEntryRealityMetadata,
  marketStageEventField,
  paperLadderPlan,
  parseJsonMetadata,
  parsePaperRebalanceMetadata,
  resolvePaperEntryFundingGeometry,
  resolvePaperEntryReality,
  savePaperLadderLeg,
  stampPaperEntryOverhead,
  strategyIdOf,
  type PaperExecDeps,
  type PaperExecPool,
  type PaperLadderPlan,
  type PaperPositionEvent,
  type PaperRebalanceMetadata,
} from "../paper-ledger.js";
import { isLaunchRunnerPosition } from "../launch-position.js";
import { emitPositionOpenedEvent } from "../companion-events.js";
import type { EntryOverhead } from "../execution-reality.js";
import { solPriceOrNull } from "../pnl.js";
import { type DbApi } from "../services.js";
import { AgentDecision, EntryStrategySpec } from "../types.js";
import { finiteNonNegativeValue } from "./cycle-support.js";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";

function paperFundingError(reason: string, poolAddress: string): string {
  return `[entry-range-guard] ${reason} — refusing to open an unfunded paper band for pool ${poolAddress}`;
}

function paperEntryBoundsForRange(input: {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly fullSizeUsd: number;
  readonly entrySingleSidedSide: PaperExecDeps["entrySingleSidedSide"];
  readonly poolAddress: string;
}):
  | { readonly ok: true; readonly lowerBinId: number; readonly upperBinId: number }
  | { readonly ok: false; readonly error: string } {
  const funding = resolvePaperEntryFundingGeometry({
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    activeBinId: input.activeBinId,
    fullSizeUsd: input.fullSizeUsd,
    entrySingleSidedSide: input.entrySingleSidedSide,
  });
  if (!funding.ok) {
    return { ok: false, error: paperFundingError(funding.reason, input.poolAddress) };
  }
  return {
    ok: true,
    lowerBinId: funding.geometry.lowerBinId,
    upperBinId: funding.geometry.upperBinId,
  };
}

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
    const singleSidedSide = deps.entrySingleSidedSide ?? decision.entrySingleSidedSide;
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
    const legs: Array<{
      readonly range: { readonly lowerBinId: number; readonly upperBinId: number };
      readonly label: "tight" | "wide";
    }> = [];
    for (const [range, label] of [[tightRange, "tight"] as const, [wideRange, "wide"] as const]) {
      const bounds = paperEntryBoundsForRange({
        lowerBinId: range.lowerBinId,
        upperBinId: range.upperBinId,
        activeBinId: pool.activeBinId,
        fullSizeUsd: halfSize,
        entrySingleSidedSide: singleSidedSide,
        poolAddress: decision.poolAddress,
      });
      if (!bounds.ok) return { executed: false, error: bounds.error };
      legs.push({ range: bounds, label });
    }
    const positionIds: string[] = [];
    for (const { range, label } of legs) {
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
  readonly entrySingleSidedSide: PaperExecDeps["entrySingleSidedSide"];
}

/**
 * Stamp the modeled paper entry overhead only on a FRESH paper row. A reused
 * live identity (`liveExited`, non-null pubkey) keeps its confirmed on-chain
 * `entry_overhead_usd` (including rent); the modeled estimate never overwrites
 * it, though it still rides the ENTER event for paper close accounting.
 */
function stampFreshPaperEntryOverhead(
  pos: PositionRecord,
  overhead: EntryOverhead,
  liveExited: PositionRecord | undefined,
): void {
  if (liveExited !== undefined || pos.positionPubKey !== null) return;
  stampPaperEntryOverhead(pos, overhead);
}

function finalizePaperEnterPosition(
  args: FinalizePaperEnterArgs,
): Effect.Effect<DecisionExecutionResult, never> {
  const { deps, decision, pool, entryStrategySpec, liveExited, recommended, entrySingleSidedSide } =
    args;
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
      entrySingleSidedSide,
      signalTimestamp: args.signalTimestamp,
      signalSnapshotId: args.signalSnapshotId,
      paperExitedAt: liveExited ? liveExited.paperExitedAt : null,
      entrySolPriceUsd: solPriceOrNull(deps.cycleSolPriceUsd),
      cumulativeFlowsSolTracked: solPriceOrNull(deps.cycleSolPriceUsd) !== null,
      entryMcapUsd: deps.entryMcapUsd,
    });
    const entryReality = resolvePaperEntryReality(
      deps,
      args.positionSizeUsd,
      deps.entrySingleSidedSide !== undefined,
    );
    // Stamp the non-refundable entry overhead on the row BEFORE persistence:
    // the OOR-above net floor (`SINGLE_SIDED_OOR_ABOVE_MIN_NET_USD`) is
    // paper-only and reads `pos.entryOverheadUsd`, which used to exist only
    // inside the ENTER event metadata (making the floor inert on real paper
    // runs). `depositedUsd` remains the deposit alone; the overhead stays a
    // separate cash debit, exactly as before.
    //
    // A reused live identity (`liveExited` / non-null pubkey) is the one
    // exception: that row's `entry_overhead_usd` is the CONFIRMED on-chain
    // measurement (including rent), and the modeled paper estimate must not
    // overwrite it. The modeled components still ride the ENTER event below,
    // which is what paper close accounting reads.
    stampFreshPaperEntryOverhead(pos, entryReality, liveExited);
    deps.trackedPositions.set(pos.positionId, pos);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    emitPositionOpenedEvent(pos, "paper");
    // A reused live identity keeps the SAME row, and savePosition's COALESCE
    // never lets a NULL stamp overwrite it — so an entry without a validated
    // cycle price would leave the previous entry's stamp (or a config fixture
    // from before #803) on record while this position tracks NULL. A non-null
    // entry SOL stamp must always describe the row's own entry, because the
    // SOL-denominated take-profit divides live exit proceeds by it.
    const clearReusedStamp = deps.db.clearPositionEntrySolPrice;
    if (liveExited && pos.entrySolPriceUsd === null && clearReusedStamp !== undefined) {
      yield* persist(
        `clearPositionEntrySolPrice ${pos.positionId}`,
        clearReusedStamp(pos.positionId),
      );
    }
    yield* clearSolBidFillMarkerIfResearch(deps, pos.positionId);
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
          depositMode: entryDepositModeForSingleSidedSide(entrySingleSidedSide),
          ...marketStageEventField(deps.marketStage),
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          pairId: pos.positionId,
          entryDistribution: entryStrategySpec,
          ...paperEntryRealityMetadata(entryReality),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    return { executed: true, error: undefined, positionIds: [pos.positionId] };
  });
}

interface PaperEntryPlan {
  readonly strategySpec: EntryStrategySpec;
  readonly singleSidedSide: PaperExecDeps["entrySingleSidedSide"];
  readonly rangeBounds: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
  readonly ladderAllowed: boolean;
}

function resolvePaperEntryPlan(
  deps: PaperExecDeps,
  decision: AgentDecision,
  entryStrategySpec: EntryStrategySpec,
): PaperEntryPlan {
  const plan = decision.entryBelowSpotBidAsk;
  if (plan === undefined) {
    return {
      strategySpec: entryStrategySpec,
      singleSidedSide: deps.entrySingleSidedSide ?? decision.entrySingleSidedSide,
      rangeBounds: deps.entryRangeBounds,
      ladderAllowed: true,
    };
  }
  return {
    strategySpec: plan.strategySpec,
    singleSidedSide: plan.forceSingleSided,
    rangeBounds: { lowerBinId: plan.lowerBinId, upperBinId: plan.upperBinId },
    ladderAllowed: false,
  };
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
    const entryPlan = resolvePaperEntryPlan(deps, decision, entryStrategySpec);
    // Laddering: tight+wide split (paper-first, OFF by default). Reuses existing
    // MAX_POSITIONS_PER_POOL capacity; tight harvests fees, wide survives chop.
    // Fail-closed: single position when capacity, size, or live-identity would break the invariant.
    const ladderPlan = entryPlan.ladderAllowed ? paperLadderPlan(deps, decision, liveExited) : null;
    if (ladderPlan) {
      return yield* executePaperLadderEnter(
        deps,
        decision,
        pool,
        entryPlan.strategySpec,
        signalTimestamp,
        signalSnapshotId,
        ladderPlan,
      );
    }
    // Paper/live parity: the simulated range comes from the same
    // recommendBinRange live entries use, so paper validates real behavior.
    // Support-range entries carry explicit asym bounds from the decision; a
    // below-spot BidAsk plan carries its explicit decoupled band bounds.
    const recommended = resolveEntryRangeForExecution(
      deps.strategy,
      entryPlan.rangeBounds,
      pool.activeBinId,
      pool.binStep,
      deps.entryRangeHalfWidth,
      deps.entryDipOffsetBins,
    );
    const positionSizeUsd = decision.positionSizeUsd ?? 0;
    const bounds = paperEntryBoundsForRange({
      lowerBinId: recommended.lowerBinId,
      upperBinId: recommended.upperBinId,
      activeBinId: pool.activeBinId,
      fullSizeUsd: positionSizeUsd,
      entrySingleSidedSide: entryPlan.singleSidedSide,
      poolAddress: decision.poolAddress,
    });
    if (!bounds.ok) {
      return { executed: false, error: bounds.error };
    }
    const fundedRecommended = { lowerBinId: bounds.lowerBinId, upperBinId: bounds.upperBinId };
    const paperPositionId = liveExited
      ? liveExited.positionPubKey!
      : `paper-${decision.poolAddress}-${randomUUID()}`;
    return yield* finalizePaperEnterPosition({
      deps,
      decision,
      pool,
      entryStrategySpec: entryPlan.strategySpec,
      signalTimestamp,
      signalSnapshotId,
      liveExited,
      recommended: fundedRecommended,
      positionSizeUsd,
      paperPositionId,
      entrySingleSidedSide: entryPlan.singleSidedSide,
    });
  });
}

export function executePaper(
  deps: PaperExecDeps,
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
