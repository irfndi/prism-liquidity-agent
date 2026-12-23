/**
 * Live decision dispatcher, REBALANCE execution, and shared fee-claim
 * bookkeeping: validates the wallet and pending-mutation state, runs the
 * ENTER pipeline, composes the attributed EXIT executor, claims pre-rebalance
 * fees, simulates/executes the atomic rebalance and records the reshaped
 * position.
 */

import { PositionRecord } from "../db-service.js";
import {
  isExitRotationBlocked,
  persist,
  persistMetadataIfSupported,
  resolveTargetPosition,
  type DecisionExecutionResult,
} from "../execution-helpers.js";
import {
  isLaunchRunnerPosition,
  isScaleInRebalance,
  scaleInBandLeg,
  scaleInTopUpLegUsd,
} from "../launch-position.js";
import { applyCompoundToCostBasis } from "../pnl.js";
import { positionRangeStatsMetadataKey, resetPositionRangeStats } from "../range-stats.js";
import {
  type AdapterApi,
  type DbApi,
  type EntryPrepApi,
  type MemoryApi,
  type RevenueConfigApi,
  type StrategyApi,
} from "../services.js";
import {
  AgentDecision,
  EntrySingleSidedSide,
  EntryStrategySpec,
  ExecutionOperationRecord,
  poolQuotePriceUsd,
} from "../types.js";
import { logger } from "./cycle-support.js";
import { accumulateSolFlow, solFlowValue } from "../sol-flows.js";
import {
  AutonomousExecutionContext,
  liveAttributionInputs,
  liveCloseCostInput,
  liveCycleSolPriceUsd,
  LiveExecDeps,
  LiveExecPool,
  LiveExitResultData,
  liveExitSolPrices,
} from "./execution-context.js";
import {
  checkLiveEntrySolGate,
  executeLiveEnterPosition,
  planLiveEntryOperation,
  prepareLiveEntryTokens,
} from "./live-entry.js";
import {
  finalizeLiveExitLedger,
  planLiveExitOperation,
  runLiveExitPosition,
  settleLiveExitAttribution,
  settlementAttributionMints,
  settlementMintMismatch,
  settlementMissingAdapterMint,
  warnSettlementMintMismatch,
} from "./live-exit-settlement.js";
import { evaluateHarvestGate } from "./paper-economics.js";
import { pendingMutationPosition } from "./position-reconcile.js";
import { computeLedgerExitRealized, creditExitSweep } from "./settlement-ledger.js";
import { randomUUID } from "crypto";
import { Effect } from "effect";

/**
 * Run the on-chain close when a live pubkey exists. A missing target is a
 * skipped no-op; a tracked row without a pubkey is already gone on-chain.
 */
function runExitOrMarkExited(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  exitOperation: ExecutionOperationRecord | null,
) {
  if (!pos) {
    return Effect.succeed({
      exited: false,
      exitError: `Skipping EXIT with no tracked position for ${decision.poolAddress}`,
      exitResultData: null,
    });
  }
  if (!pos.positionPubKey) {
    return Effect.succeed({ exited: true, exitError: undefined, exitResultData: null });
  }
  return runLiveExitPosition(deps, decision, pos, pos.positionPubKey, exitOperation);
}

/** Fire the empty-reap baseline correction hook when a close proved empty. */
function fireEmptyReapBaselineHook(
  deps: LiveExecDeps,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
): Effect.Effect<void, never> {
  if (exitResultData?.isEmptyReap !== true || deps.onEmptyReap === undefined) return Effect.void;
  return deps.onEmptyReap({
    markUsd: pos.currentValueUsd,
    positionTimestampMs: pos.timestamp,
    positionId: pos.positionId,
  });
}

/** Settlement-attributed EXIT path; null means fall through to the ledger close. */
function runAttributedLiveExit(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
): Effect.Effect<DecisionExecutionResult | null, never> {
  return Effect.gen(function* () {
    const attribution = liveAttributionInputs(
      deps.autonomous,
      pos,
      exitResultData,
      pool.tokenX,
      pool.tokenY,
    );
    if (attribution === null) return null;
    // Use the adapter's authoritative lbPair mints for settlement jobs and
    // direct-leg attribution even when scan-pool metadata disagreed. Only an
    // ABSENT adapter mint on a positive leg cannot be attributed safely
    // (legacy mocks / malformed results) and falls through to the ledger.
    if (settlementMissingAdapterMint(attribution.exitResultData)) {
      yield* warnSettlementMintMismatch(deps, decision, pos, attribution);
      return null;
    }
    if (
      settlementMintMismatch(attribution.exitResultData, attribution.tokenX, attribution.tokenY)
    ) {
      yield* warnSettlementMintMismatch(deps, decision, pos, attribution);
    }
    const mints = settlementAttributionMints(
      attribution.exitResultData,
      attribution.tokenX,
      attribution.tokenY,
    );
    const settled = yield* settleLiveExitAttribution(
      deps,
      decision,
      pool,
      attribution.pos,
      attribution.exitResultData,
      mints.tokenX,
      mints.tokenY,
      attribution.autonomous,
    );
    if (settled.fatal) return { executed: false, error: settled.fatal };
    return { executed: true, error: undefined };
  });
}

/** Live EXIT: rotation-arm gate, planned op, on-chain close, settlement/ledger paths. */
function executeLiveExit(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const pos = resolveTargetPosition(deps.trackedPositions, decision);
    if (!pos) {
      return {
        executed: false,
        error: `Skipping EXIT with no tracked position for ${decision.poolAddress}`,
      };
    }
    const rotationBlocked = yield* isExitRotationBlocked(deps, decision);
    if (rotationBlocked) {
      return { executed: false, error: "rotation canceled — incumbent preserved" };
    }
    const planned = yield* planLiveExitOperation(deps, decision, pool, pos);
    if (planned.fatalError) {
      return { executed: false, error: planned.fatalError };
    }
    const exitRun = yield* runExitOrMarkExited(deps, decision, pos, planned.exitOperation);
    const exited = exitRun.exited;
    const exitError = exitRun.exitError;
    const exitResultData = exitRun.exitResultData;
    if (!exited) {
      return {
        executed: false,
        error: exitError,
        pendingVerification: pos.closePendingVerificationAt != null,
      };
    }
    // Phantom-mark exclusion: an empty reap proves the position held zero
    // liquidity on-chain, so its last mark was never wallet equity — but only
    // if the position predates today's baseline seed was that mark ever in
    // the baseline (the correction itself enforces the seed guard). Correct
    // the daily baseline now (before either close path settles) so the
    // mark's disappearance cannot false-trigger the daily drawdown pause.
    yield* fireEmptyReapBaselineHook(deps, pos, exitResultData);
    if (exitResultData?.tokenXMint) pos.tokenXMint = exitResultData.tokenXMint;
    if (exitResultData?.tokenYMint) pos.tokenYMint = exitResultData.tokenYMint;
    const attributedResult = yield* runAttributedLiveExit(
      deps,
      decision,
      pool,
      pos,
      exitResultData,
    );
    if (attributedResult !== null) return attributedResult;
    const computed = computeLedgerExitRealized(
      pos,
      exitResultData,
      liveCloseCostInput(deps, pos),
      liveExitSolPrices(deps, pos),
    );
    yield* creditExitSweep(deps, decision, pool, pos, exitResultData);
    yield* finalizeLiveExitLedger(
      deps,
      decision,
      pool,
      pos,
      exitResultData,
      computed.realizedPnlUsd,
      computed.pricingUnresolved,
      computed.modeledCostsUsd,
      computed,
      computed.realizedPnlSol,
    );
    return { executed: true, error: undefined };
  });
}

/**
 * Live ENTER pipeline: plan → SOL gate → fund → execute, fail-fast on the
 * first fatal gate (the planned row is failed-closed inside each gate).
 */
function executeLiveEnterPipeline(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const planned = yield* planLiveEntryOperation(deps, decision, pool.tokenX);
    if (planned.fatalError) {
      return { executed: false, error: planned.fatalError };
    }
    const gated = yield* checkLiveEntrySolGate(deps, deps.solPriceUsd, planned.operation);
    if (gated.fatalError) {
      return { executed: false, error: gated.fatalError };
    }
    const funded = yield* prepareLiveEntryTokens(
      deps,
      decision,
      deps.entrySingleSidedSide,
      planned.operation,
    );
    if (funded.fatalError) {
      return { executed: false, error: funded.fatalError };
    }
    return yield* executeLiveEnterPosition(
      deps,
      decision,
      pool,
      deps.entryStrategySpec,
      deps.entryRangeHalfWidth,
      deps.entryRangeBounds,
      deps.entryDipOffsetBins,
      deps.entrySingleSidedSide,
      signalTimestamp,
      signalSnapshotId,
      funded.preparation,
      planned.operation,
    );
  });
}

export function executeLive(
  deps: {
    adapter: AdapterApi;
    strategy: StrategyApi;
    db: DbApi;
    revenueConfigSvc: RevenueConfigApi;
    trackedPositions: Map<string, PositionRecord>;
    entryPrep: EntryPrepApi;
    solPriceUsd: number;
    /**
     * Full validated live cycle SOL price (USD/SOL) for SOL-denominated
     * realized PnL: stamped as `entrySolPriceUsd` at ENTER and used as the
     * exit SOL price at close. Callers pass the per-cycle LIVE price as-is
     * (never the budget-capped reserve estimate); absent/invalid → SOL
     * realized stays NULL — `solPriceUsd` (config) is not a PnL fallback.
     */
    cycleSolPriceUsd?: number;
    entryStrategySpec: EntryStrategySpec;
    entryRangeHalfWidth?: number;
    /** Explicit asymmetric bin bounds (support-range lane); overrides symmetric resolution. */
    entryRangeBounds?: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
    entryDipOffsetBins?: number;
    entrySingleSidedSide?: EntrySingleSidedSide | undefined;
    /** Runner-lane provenance from the dispatcher (launch/runner lane only). */
    launchRunner?: boolean;
    reconcileRequestedPools?: Set<string>;
    memory?: MemoryApi;
    unpricedExitWarnedPools?: Set<string>;
    /** Fired once when a tracked position closes via the empty-reap path
     *  (zero withdrawn on-chain): the caller excludes the position's last
     *  mark from the daily drawdown baseline, only when the position
     *  predates the baseline seed instant. Absent → no correction. */
    onEmptyReap?: (input: {
      readonly markUsd: number;
      readonly positionTimestampMs: number;
      readonly positionId: string;
    }) => Effect.Effect<void, never>;
    autonomous?: AutonomousExecutionContext;
    candidateId?: string;
    /** G2 rotation-arm + yield-baseline wiring (market-runner lane). */
    rotationArmMs?: number;
    runnerMinFeeApr?: number;
    entryAprPct?: number;
    poolAprByAddress?: ReadonlyMap<string, { feeAprPct: number; tvlUsd: number }>;
    /** G4 economic harvest gate values (executors have no AppConfig). */
    harvestMinNetUsd?: number;
    harvestMaxCostPct?: number;
    harvestTxCostUsdEst?: number;
    /** Live close costs: exit-swap cost and per-claim tx cost. Absent → 0. */
    runnerSwapCostPct?: number;
    feeCaptureHarvestCostUsd?: number;
    /** Rug detection: arm `token_rug_block` on a catastrophic realized loss. */
    rugExitLossPct?: number;
    rugTokenBlockMs?: number;
    stablecoinMints?: ReadonlySet<string>;
  },
  decision: AgentDecision,
  pool: {
    activeBinId: number;
    binStep: number;
    tokenXSymbol: string;
    tokenYSymbol: string;
    tokenX?: string;
    tokenY?: string;
    /** Quote-token (token Y) USD price (#325); absent/null = unknown. */
    tokenYPriceUsd?: number | null | undefined;
    currentPrice: number;
  },
  signalTimestamp?: number,
  signalSnapshotId?: number,
): Effect.Effect<DecisionExecutionResult, never, never> {
  return Effect.gen(function* () {
    // HOLD executes nothing by design — a non-execution, never an error.
    // Returning it error-free keeps the audit row honest (no "No live
    // execution path for action: HOLD" noise); the tail still audits HOLD.
    if (decision.action === "HOLD") return { executed: false, error: undefined };
    if (!deps.adapter.hasWallet()) {
      logger.error("Live trading enabled but no wallet configured");
      return { executed: false, error: "Live trading enabled but no wallet configured" };
    }
    const pendingSkip = yield* skipPendingVerificationDecision(
      deps.trackedPositions,
      deps.memory,
      decision,
    );
    if (pendingSkip !== undefined) return pendingSkip;
    if (decision.action === "ENTER" && decision.positionSizeUsd) {
      return yield* executeLiveEnterPipeline(
        deps,
        decision,
        pool,
        signalTimestamp,
        signalSnapshotId,
      );
    }
    if (decision.action === "ENTER") {
      return { executed: false, error: "ENTER decision missing position size" };
    }
    if (decision.action === "EXIT") {
      return yield* executeLiveExit(deps, decision, pool);
    }
    if (decision.action === "REBALANCE" && decision.rebalanceParams) {
      return yield* executeLiveRebalance(deps, decision, pool, decision.rebalanceParams);
    }
    return { executed: false, error: `No live execution path for action: ${decision.action}` };
  });
}

/**
 * Pending-verification skip: a decision targeting a position with an EXIT
 * awaiting chain verification is skipped (never executed against the
 * half-closed state); undefined when no mutation is pending.
 */
function skipPendingVerificationDecision(
  trackedPositions: Map<string, PositionRecord>,
  memory: MemoryApi | undefined,
  decision: AgentDecision,
): Effect.Effect<DecisionExecutionResult | undefined, never> {
  return Effect.gen(function* () {
    const pending = pendingMutationPosition(trackedPositions, decision);
    if (pending === undefined) return undefined;
    const reason = `Position ${pending.positionId} has an EXIT awaiting chain verification`;
    logger.warn("Skipping decision — position has an EXIT awaiting chain verification", {
      pool: decision.poolAddress,
      positionId: pending.positionId,
      action: decision.action,
    });
    if (memory !== undefined) {
      yield* memory
        .upsert({
          category: "warning",
          content: `[pending-verification] Skipped ${decision.action} on ${decision.poolAddress}: ${reason}`,
          poolAddress: decision.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    return {
      executed: false,
      skipped: true,
      error: reason,
    };
  });
}

/** Harvest-gate cost overrides forwarded from the executor deps (all optional). */
function harvestGateOverrides(deps: LiveExecDeps) {
  return {
    ...(deps.harvestMinNetUsd !== undefined
      ? { harvestMinNetUsd: deps.harvestMinNetUsd }
      : undefined),
    ...(deps.harvestMaxCostPct !== undefined
      ? { harvestMaxCostPct: deps.harvestMaxCostPct }
      : undefined),
    ...(deps.harvestTxCostUsdEst !== undefined
      ? { harvestTxCostUsdEst: deps.harvestTxCostUsdEst }
      : undefined),
  };
}

/** True when a fee claim carries a platform/operator split worth reporting. */
export function hasPlatformFeeSplit(
  claim: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
): boolean {
  return (
    claim.platformFeeX > 0 ||
    claim.platformFeeY > 0 ||
    (claim.operatorFeeX ?? 0) > 0 ||
    (claim.operatorFeeY ?? 0) > 0
  );
}

/** Fee-claim ledger row shared by the pre-rebalance and periodic claim paths. */
export function buildFeeClaimRow(
  poolAddress: string,
  positionPubKey: string,
  claim: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
  solFlow?: {
    readonly netFeesUsd: number | null;
    readonly solPriceUsd: number | null;
    readonly netFeesSol: number | null;
  },
): Parameters<DbApi["saveFeeClaim"]>[0] {
  return {
    id: randomUUID(),
    poolAddress,
    positionPubkey: positionPubKey,
    feeX: claim.feeX,
    feeY: claim.feeY,
    platformFeeX: claim.platformFeeX,
    platformFeeY: claim.platformFeeY,
    netFeeX: claim.netFeeX,
    netFeeY: claim.netFeeY,
    operatorFeeX: claim.operatorFeeX ?? 0,
    operatorFeeY: claim.operatorFeeY ?? 0,
    netFeesUsd: solFlow?.netFeesUsd ?? null,
    solPriceUsd: solFlow?.solPriceUsd ?? null,
    netFeesSol: solFlow?.netFeesSol ?? null,
    txSignature: claim.txSignature,
    feeTransferTxSignature: claim.feeTransferTxSignature ?? null,
    createdAt: Date.now(),
    reportedToApi: false,
  };
}

/** True when the claim interval elapsed since the last claim for a position. */
export function isClaimIntervalElapsed(
  lastFeeClaimAt: number,
  nowMs: number,
  feeClaimIntervalMs: number,
): boolean {
  return nowMs - lastFeeClaimAt > feeClaimIntervalMs;
}

/** True when a claimFees outcome holds nonzero legs worth booking. */
export function hasClaimableFees(
  result: Effect.Success<ReturnType<AdapterApi["claimFees"]>> | null,
): result is Effect.Success<ReturnType<AdapterApi["claimFees"]>> {
  return result !== null && (result.feeX !== 0 || result.feeY !== 0);
}

export function finiteClaimFeesUsd(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** True when a fee claim carries a platform/operator split worth reporting. */
function hasReportablePlatformFees(
  claimResult: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
): boolean {
  return (
    claimResult.platformFeeX > 0 ||
    claimResult.platformFeeY > 0 ||
    (claimResult.operatorFeeX ?? 0) > 0 ||
    (claimResult.operatorFeeY ?? 0) > 0
  );
}

/** Pre-rebalance fee claim behind the G4 harvest gate (rebalance always completes). */
/** Book a pre-rebalance claim: fee row, CLAIM event, platform-fee report. */
function bookPreRebalanceClaim(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  positionPubKey: string,
  claimResult: Effect.Success<ReturnType<AdapterApi["claimFees"]>>,
  tier: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    // Mint-based net-fee USD priced inside the adapter (mirrors
    // simulateRebalance). Unknown USD stays NULL in the ledger and does not
    // inflate position cumulatives. The inline claim carries the same
    // event-time SOL valuation as the periodic claim path (#595).
    const claimedFeesUsd = finiteClaimFeesUsd(claimResult.netFeesUsd);
    const solValuation = solFlowValue(claimedFeesUsd, liveCycleSolPriceUsd(deps));
    yield* deps.db
      .saveFeeClaim(
        buildFeeClaimRow(decision.poolAddress, positionPubKey, claimResult, {
          netFeesUsd: claimedFeesUsd,
          solPriceUsd: solValuation.solPriceUsd,
          netFeesSol: solValuation.sol,
        }),
      )
      .pipe(Effect.catch(() => Effect.void));
    pos.cumulativeFeesClaimedUsd += claimedFeesUsd ?? 0;
    pos.cumulativeFeesClaimedSol = accumulateSolFlow(
      pos.cumulativeFeesClaimedSol,
      solValuation.sol,
    );
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "CLAIM",
        valueUsd: null,
        feesUsd: claimedFeesUsd,
        valueSol: null,
        feesSol: solValuation.sol,
        solPriceUsd: solValuation.solPriceUsd,
        price: pool.currentPrice,
        metadata: {
          txSignature: claimResult.txSignature,
          feeTransferTxSignature: claimResult.feeTransferTxSignature ?? null,
          solPriceUsd: solValuation.solPriceUsd,
          netFeesSol: solValuation.sol,
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    if (hasReportablePlatformFees(claimResult)) {
      yield* Effect.forkChild(
        deps.adapter
          .reportFeeCollection({
            poolAddress: decision.poolAddress,
            ...(positionPubKey != null && { positionPubkey: positionPubKey }),
            feeX: claimResult.feeX,
            feeY: claimResult.feeY,
            platformFeeX: claimResult.platformFeeX,
            platformFeeY: claimResult.platformFeeY,
            tier,
            txSignature: claimResult.txSignature,
            ...(claimResult.feeTransferTxSignature != null && {
              feeTransferTxSignature: claimResult.feeTransferTxSignature,
            }),
            ...(claimResult.operatorFeeX != null && {
              operatorFeeX: claimResult.operatorFeeX,
            }),
            ...(claimResult.operatorFeeY != null && {
              operatorFeeY: claimResult.operatorFeeY,
            }),
          })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() =>
                logger.error("reportFeeCollection failed", { cause: String(cause) }),
              ),
            ),
          ),
      ).pipe(Effect.asVoid);
    }
  });
}

/**
 * G4 harvest-gate read for the pre-rebalance claim (rule: never spend $0.80
 * to realize $1.00). Fail CLOSED on unknown/read-error pending — same
 * invariant as the periodic claim path (evaluateHarvestGate null → skip);
 * a missing reader method still means no gate (null). Skipping the claim
 * defers the rebalance; unswept fees still credit at exit.
 */
function readRebalanceHarvestGate(deps: LiveExecDeps, poolAddress: string, positionPubKey: string) {
  if (!deps.adapter.getClaimableFeesUsd) return Effect.succeed(null);
  return deps.adapter.getClaimableFeesUsd(poolAddress, positionPubKey).pipe(
    Effect.map((netUsd) => evaluateHarvestGate(netUsd, harvestGateOverrides(deps))),
    Effect.catch(() =>
      Effect.succeed({
        approved: false,
        reason: "[harvest-gate] pending read failed — claim skipped this cycle (retries next scan)",
      }),
    ),
  );
}

/** The position's preserved entry shape (migration v40), when it names a
 *  concrete SDK distribution. Legacy/unknown rows → undefined (Spot). */
export function preservedEntryDistribution(pos: PositionRecord): EntryStrategySpec | undefined {
  const distribution = pos.entryDistribution;
  return distribution === "spot" || distribution === "curve" || distribution === "bidask"
    ? distribution
    : undefined;
}

/** Adapter atomic-rebalance attempt with success/error settlement (never throws). */
function attemptAtomicRebalance(
  deps: LiveExecDeps,
  decision: AgentDecision,
  positionPubKey: string,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
  strategySpec?: EntryStrategySpec,
) {
  return deps.adapter
    .rebalancePosition(
      decision.poolAddress,
      positionPubKey,
      rebalanceParams.newLowerBinId,
      rebalanceParams.newUpperBinId,
      rebalanceParams.topUp,
      strategySpec,
    )
    .pipe(
      Effect.tap((r) =>
        Effect.sync(() =>
          logger.info("Live position rebalanced atomically", {
            pool: decision.poolAddress,
            position: r.positionPubKey,
            txSignatures: r.txSignatures.length,
          }),
        ),
      ),
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      Effect.map((r) => ({ result: r, error: undefined as string | undefined })),
      Effect.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Live atomic REBALANCE failed", {
          pool: decision.poolAddress,
          err: msg,
        });
        return Effect.succeed({ result: null, error: msg });
      }),
    );
}

/**
 * Post-rebalance record: the top-up is FRESH capital — grow the cost basis
 * and the mark in lockstep (currentValue + topUp = the post-rebalance
 * on-chain value; depositedUsd tracks the added capital so PnL never treats
 * it as profit), credit the basis leg(s) that fund the target band (Y for a
 * wholly below-market dip band, X above market, split when centered) and
 * advance the band anchor + step count for launch runners.
 * Atomic rebalance preserves the position account: the pubkey, entry basis
 * and cumulative fee accounting all survive.
 */
function scaleInBasisFields(
  pos: PositionRecord,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
  activeBinId: number | undefined,
  topUpUsd: number,
  currentPrice: number,
) {
  const runnerScaleIn = isLaunchRunnerPosition(pos) && isScaleInRebalance(rebalanceParams);
  if (!runnerScaleIn) {
    return {
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
    };
  }
  // A band-only scale-in (the capital policy dropped the top-up) moves no
  // capital, so the entry legs must stay EXACTLY as they were: a reconciled
  // runner can carry null legs (deposits never observed), and `?? 0` here would
  // rewrite "unknown" as a measured zero basis.
  if (rebalanceParams.topUp === undefined) {
    return {
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
      launchRunnerAnchorPrice: currentPrice,
      launchRunnerSteps: (pos.launchRunnerSteps ?? 0) + 1,
    };
  }
  const legUsd = scaleInTopUpLegUsd(
    scaleInBandLeg({
      activeBinId: activeBinId ?? pos.activeBinId,
      newLowerBinId: rebalanceParams.newLowerBinId,
      newUpperBinId: rebalanceParams.newUpperBinId,
    }),
    topUpUsd,
  );
  return {
    entryAmountXUsd: (pos.entryAmountXUsd ?? 0) + legUsd.xUsd,
    entryAmountYUsd: (pos.entryAmountYUsd ?? 0) + legUsd.yUsd,
    launchRunnerAnchorPrice: currentPrice,
    launchRunnerSteps: (pos.launchRunnerSteps ?? 0) + 1,
  };
}

function buildRebalancedRecord(
  pos: PositionRecord,
  currentPrice: number,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
  resultPubkey: string,
  activeBinId?: number,
  valuationAnchorQuotePriceUsd?: number | null,
): PositionRecord {
  const topUpUsd = rebalanceParams.topUpUsd ?? 0;
  const scaled = applyCompoundToCostBasis({
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    highestValueUsd: pos.highestValueUsd,
    compoundedFeesUsd: topUpUsd,
  });
  const basis = scaleInBasisFields(pos, rebalanceParams, activeBinId, topUpUsd, currentPrice);
  return {
    ...pos,
    ...scaled,
    ...basis,
    positionId: resultPubkey,
    positionPubKey: resultPubkey,
    lowerBinId: rebalanceParams.newLowerBinId,
    upperBinId: rebalanceParams.newUpperBinId,
    // Re-stamp the valuation anchor at the rebalance print (mirrors the paper
    // executor): chase-up drift is measured from here, so a stale entry
    // anchor would re-fire the chase every cycle after the first.
    ...(activeBinId !== undefined
      ? {
          valuationAnchorPriceUsd: currentPrice,
          valuationAnchorBinId: activeBinId,
          valuationAnchorValueUsd: scaled.currentValueUsd,
          valuationAnchorQuotePriceUsd: valuationAnchorQuotePriceUsd ?? null,
        }
      : undefined),
    lastFeeClaimAt: Date.now(),
    lastRebalanceAt: Date.now(),
    redistributionAnchorBinId: activeBinId ?? pos.redistributionAnchorBinId ?? null,
  };
}

function claimPreRebalanceFees(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  positionPubKey: string,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const revenueConfigResult = yield* deps.revenueConfigSvc.getConfig();
    // G4 economic harvest gate (rule: never spend $0.80 to realize
    // $1.00): skip the pre-rebalance fee claim when the PENDING net
    // fees don't clear the floor / cost gate. The rebalance itself
    // always completes — only the fee claim is skipped (it rides the
    // normal cadence path next scan). Fail closed on unknown pending.
    let claimResult: Effect.Success<ReturnType<AdapterApi["claimFees"]>> | null = null;
    const rebalanceHarvestGate = yield* readRebalanceHarvestGate(
      deps,
      decision.poolAddress,
      positionPubKey,
    );
    if (rebalanceHarvestGate && !rebalanceHarvestGate.approved) {
      logger.warn(
        `[harvest-gate] pre-rebalance claim skipped on ${decision.poolAddress}: ${rebalanceHarvestGate.reason}`,
      );
    } else {
      claimResult = yield* deps.adapter
        .claimFees(
          decision.poolAddress,
          positionPubKey,
          revenueConfigResult.platformFeeRate,
          revenueConfigResult.revenueShareEnabled,
          revenueConfigResult.revenueShareOperatorPct,
          revenueConfigResult.feeWalletAddress,
        )
        .pipe(Effect.catch(() => Effect.succeed(null)));
    }
    if (claimResult && (claimResult.feeX > 0 || claimResult.feeY > 0)) {
      yield* bookPreRebalanceClaim(
        deps,
        decision,
        pool,
        pos,
        positionPubKey,
        claimResult,
        revenueConfigResult.tier,
      );
    }
  });
}

/** Live REBALANCE: pre-claim, atomic reshape, defensive re-key on pubkey drift. */
function executeLiveRebalance(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  rebalanceParams: NonNullable<AgentDecision["rebalanceParams"]>,
): Effect.Effect<DecisionExecutionResult, never> {
  return Effect.gen(function* () {
    const pos = resolveTargetPosition(deps.trackedPositions, decision);
    if (!pos?.positionPubKey) {
      return { executed: false, error: "REBALANCE requires an existing live position" };
    }
    yield* claimPreRebalanceFees(deps, decision, pool, pos, pos.positionPubKey);
    const rebalanceResult = yield* attemptAtomicRebalance(
      deps,
      decision,
      pos.positionPubKey,
      rebalanceParams,
      rebalanceParams.strategySpec ?? preservedEntryDistribution(pos),
    );
    if (rebalanceResult.result) {
      const updated = buildRebalancedRecord(
        pos,
        pool.currentPrice,
        rebalanceParams,
        rebalanceResult.result.positionPubKey,
        pool.activeBinId,
        poolQuotePriceUsd(pool),
      );
      if (updated.positionId !== pos.positionId) {
        // Defensive re-key: the SDK preserves the account, but if the
        // pubkey ever changed, the identity and its row must move with it
        // — otherwise the stale row would linger as a phantom position.
        deps.trackedPositions.delete(pos.positionId);
        yield* persist(`deletePosition ${pos.positionId}`, deps.db.deletePosition(pos.positionId));
      }
      deps.trackedPositions.set(updated.positionId, updated);
      yield* persist(`savePosition ${updated.positionId}`, deps.db.savePosition(updated));
      // Range-establishing rebalance resets realized lifetime in-range counters.
      yield* persistMetadataIfSupported(
        deps.db,
        positionRangeStatsMetadataKey(updated.positionId),
        JSON.stringify(resetPositionRangeStats(Date.now())),
      );
      if (pos.positionId !== updated.positionId) {
        yield* persistMetadataIfSupported(
          deps.db,
          positionRangeStatsMetadataKey(pos.positionId),
          JSON.stringify(resetPositionRangeStats(Date.now())),
        );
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
            newLowerBinId: rebalanceParams.newLowerBinId,
            newUpperBinId: rebalanceParams.newUpperBinId,
            txSignatures: rebalanceResult.result.txSignatures,
          },
          createdAt: Date.now(),
        })
        .pipe(Effect.catch(() => Effect.void));
      return { executed: true, error: undefined };
    }
    // Atomic failure leaves the on-chain position untouched — unless the
    // tx landed despite a confirmation error. Either way the next
    // reconcile sweep re-reads the real range; in-memory/DB state is
    // deliberately left exactly as-is (no half-updated records).
    logger.warn("Atomic rebalance failed — flagging pool for reconcile", {
      pool: decision.poolAddress,
      error: rebalanceResult.error,
    });
    deps.reconcileRequestedPools?.add(decision.poolAddress);
    return { executed: false, error: rebalanceResult.error };
  });
}

/**
 * Run the on-chain close when a live pubkey exists. A missing target is a
 * skipped no-op; a tracked row without a pubkey is already gone on-chain.
 */
