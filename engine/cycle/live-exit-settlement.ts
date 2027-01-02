/**
 * Live EXIT execution and settlement ledger: close the position, compute the
 * realized PnL from the measured withdrawal (both legs or NULL), sweep fees
 * and finalize the settlement group.
 */

import { atomicToUnits } from "../adapter-service.js";
import { addBoundedSet } from "../bounded-collections.js";
import { SOL_MINT } from "../constants.js";
import { PositionRecord } from "../db-service.js";
import { PositionCloseError } from "../errors.js";
import { exitReasonTag } from "../exit-reason.js";
import { exitQuoteVsMark } from "../exit-quote-mark.js";
import { accumulateSolFlow, solFlowValue } from "../sol-flows.js";
import { emitPositionClosedEvent } from "../companion-events.js";
import {
  persist,
  persistExitRugBlocks,
  recordSignalOutcomeIfKnown,
  resolveRugBlockMints,
} from "../execution-helpers.js";
import {
  devBlocklistPolicyFromConfig,
  learnDevBlocklistDeployersForMints,
} from "../dev-blocklist.js";
import { chaosDrillPoint } from "../chaos-drill.js";
import {
  AgentDecision,
  ExecutionOperationRecord,
  SettlementJobRecord,
  type DirectLegAtomics,
} from "../types.js";
import { EMPTY_REAP_REDISCOVERY_COOLDOWN_MS, logger, MAX_WARNED_POOLS } from "./cycle-support.js";
import {
  AutonomousExecutionContext,
  LiveAttributionInputs,
  liveCloseCostInput,
  liveCycleSolPriceUsd,
  LiveExecDeps,
  LiveExecPool,
  LiveExitResultData,
  liveExitSolPrices,
  operationRecord,
} from "./execution-context.js";
import {
  CloseCostProvenance,
  computeLedgerExitRealized,
  creditSweptRewards,
  directLegMetadataField,
  exitOverheadUnknown,
  recordExitSweepFeeClaim,
  unpricedPricing,
} from "./settlement-ledger.js";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const parseBigIntOption = Option.liftThrowable((value: string) => BigInt(value));
const stringifyJsonOption = Option.liftThrowable((value: DirectLegAtomics) => {
  const json = JSON.stringify(value);
  return json === undefined ? null : json;
});

function parseBigIntOrNull(value: string): bigint | null {
  return Option.getOrNull(parseBigIntOption(value));
}

export function targetPositionId(
  decision: AgentDecision,
  pos: PositionRecord | undefined,
): string | null {
  return decision.positionId ?? pos?.positionId ?? null;
}

export function finalAuditPositionIds(
  decision: AgentDecision,
  pos: PositionRecord | undefined,
  positionIds: readonly string[],
): readonly (string | null)[] {
  if (decision.action === "ENTER" && positionIds.length > 0) return [...new Set(positionIds)];
  return [targetPositionId(decision, pos)];
}

function exitTxEvidence(exitResultData: LiveExitResultData | null) {
  const candidates = [
    ...(exitResultData?.txSignatures ?? []),
    ...(exitResultData?.txSignature ? [exitResultData.txSignature] : []),
  ];
  const txSignatures = [
    ...new Set(
      candidates.filter(
        (signature) =>
          signature.length > 0 && signature !== "batch-confirmed" && signature !== "empty-reap",
      ),
    ),
  ];
  return { txSignature: txSignatures[0] ?? null, txSignatures };
}

/**
 * Rug detection: a live position closed at a catastrophic realized loss arms
 * `token_rug_block` for its non-stable legs through the shared live/paper
 * persistence helper, forwarding the validated config's rug window verbatim
 * (never dropping it to the 7d fallback).
 */
function armLiveRugBlocks(
  deps: LiveExecDeps,
  poolAddress: string,
  pool: LiveExecPool,
  pos: PositionRecord,
  realizedPnlUsd: number | null,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const rugMints = resolveRugBlockMints({
      realizedPnlUsd,
      depositedUsd: pos.depositedUsd,
      rugExitLossPct: deps.rugExitLossPct,
      stablecoinMints: deps.stablecoinMints,
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
    });
    yield* persistExitRugBlocks(deps.db, poolAddress, {
      realizedPnlUsd,
      depositedUsd: pos.depositedUsd,
      rugExitLossPct: deps.rugExitLossPct,
      rugTokenBlockMs: deps.rugTokenBlockMs,
      stablecoinMints: deps.stablecoinMints,
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
    });
    // Auto-learning dev-blocklist (opt-in): the SAME confirmed-rug predicate
    // now also quarantines the rugged leg's on-chain mint authority. Learning
    // is post-close and strictly fail-open — an RPC/metadata failure leaves
    // the existing token block and every exit path untouched.
    if (!deps.devBlocklistAutoLearnEnabled || rugMints.length === 0) return;
    yield* learnDevBlocklistDeployersForMints(
      deps.adapter,
      deps.db,
      devBlocklistPolicyFromConfig(deps),
      { mints: rugMints },
    );
  });
}

/** Planned exit-operation ledger row (autonomous mode only). */
export function planLiveExitOperation(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord | undefined,
): Effect.Effect<
  {
    readonly exitOperation: ExecutionOperationRecord | null;
    readonly fatalError: string | null;
  },
  never
> {
  const autonomous = deps.autonomous;
  if (!autonomous || !pos || !pool.tokenX) {
    return Effect.succeed({ exitOperation: null, fatalError: null });
  }
  const tokenX = pool.tokenX;
  return Effect.gen(function* () {
    const now = Date.now();
    const exitOperation = operationRecord({
      context: autonomous,
      id: randomUUID(),
      candidateId: deps.candidateId ?? null,
      positionId: pos.positionId,
      poolAddress: decision.poolAddress,
      tokenMint: tokenX,
      operationType: "exit",
      status: "planned",
      amountAtomic: null,
      txSignature: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    const persisted = yield* deps.db.saveExecutionOperation(exitOperation).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!persisted) {
      return {
        exitOperation: null,
        fatalError: "Unable to persist exit operation before execution",
      };
    }
    return { exitOperation, fatalError: null };
  });
}

function partialWithdrawalJson(partial: NonNullable<PositionCloseError["partialWithdrawal"]>) {
  return {
    tokenXMint: partial.tokenXMint ?? null,
    tokenYMint: partial.tokenYMint ?? null,
    withdrawnXAtomic: partial.withdrawnXAtomic ?? null,
    withdrawnYAtomic: partial.withdrawnYAtomic ?? null,
    withdrawnXMeasured: partial.withdrawnXMeasured ?? null,
    withdrawnYMeasured: partial.withdrawnYMeasured ?? null,
  };
}

function closeAttemptMetadata(
  closeError: PositionCloseError | null,
  message: string,
  exitReason: string,
) {
  const base = {
    phase: "attempt",
    pendingVerification: true,
    error: message,
    exitReason,
  };
  if (closeError === null) {
    return {
      ...base,
      outcome: "unknown",
      stage: "post_broadcast",
      confirmedTxSignatures: [],
      submittedTxSignature: null,
      failedIndex: null,
      transactionCount: 0,
    };
  }
  const result = {
    ...base,
    outcome: closeError.outcome,
    stage: closeError.stage,
    confirmedTxSignatures: closeError.confirmedTxSignatures,
    submittedTxSignature: closeError.submittedTxSignature,
    failedIndex: closeError.failedIndex,
    transactionCount: closeError.transactionCount,
  };
  if (closeError.partialWithdrawal !== undefined) {
    return {
      ...result,
      partialWithdrawal: partialWithdrawalJson(closeError.partialWithdrawal),
    };
  }
  return result;
}

function recordExitAttempt(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  closeError: PositionCloseError | null,
  message: string,
): Effect.Effect<void, never> {
  return deps.db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: decision.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "EXIT_ATTEMPT",
      valueUsd: null,
      feesUsd: null,
      price: null,
      metadata: closeAttemptMetadata(closeError, message, decision.reasoning),
      createdAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

function clearNotSubmittedPending(
  db: LiveExecDeps["db"],
  pos: PositionRecord,
  closeError: PositionCloseError | null,
) {
  if (closeError?.outcome !== "not_submitted") return Effect.succeed(false);
  return db.clearClosePendingVerification(pos.positionId).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
    Effect.tap(() =>
      Effect.sync(() => {
        pos.closePendingVerificationAt = null;
      }),
    ),
  );
}

function handleLiveExitFailure<T>(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  err: T,
) {
  const closeError = err instanceof PositionCloseError ? err : null;
  const message = err instanceof Error ? err.message : String(err);
  return Effect.gen(function* () {
    if (yield* clearNotSubmittedPending(deps.db, pos, closeError)) {
      logger.error("Live EXIT failed", { pool: decision.poolAddress, err: message });
      return { result: null, error: message, closeError };
    }
    yield* recordExitAttempt(deps, decision, pos, closeError, message);
    logger.error("Live EXIT failed", { pool: decision.poolAddress, err: message });
    return { result: null, error: message, closeError };
  });
}

function saveFailedExitOperation(
  db: LiveExecDeps["db"],
  operation: ExecutionOperationRecord,
  closeError: PositionCloseError | null,
  error: string,
): Effect.Effect<void, never> {
  const unknown = closeError?.outcome !== "not_submitted";
  return db
    .saveExecutionOperation({
      ...operation,
      status: unknown ? "submitted" : "failed",
      txSignature: closeError?.submittedTxSignature ?? operation.txSignature,
      error,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

function preparePendingClose(
  deps: LiveExecDeps,
  pos: PositionRecord,
  exitOperation: ExecutionOperationRecord | null,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const pendingAt = Date.now();
    const marked = yield* deps.db.markClosePendingVerification(pos.positionId, pendingAt).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!marked) return false;
    pos.closePendingVerificationAt = pendingAt;
    if (exitOperation) {
      yield* deps.db
        .saveExecutionOperation({ ...exitOperation, status: "submitted", updatedAt: pendingAt })
        .pipe(Effect.catch(() => Effect.void));
    }
    return true;
  });
}

/**
 * Confirmed exit-operation row. The planned row keyed tokenX from the scan
 * pool (adapter mints are only known after the close), so correct it to the
 * authoritative lbPair mint the withdrawal was measured against when the
 * adapter reported one.
 */
function confirmedExitOperation(
  exitOperation: ExecutionOperationRecord,
  result: LiveExitResultData,
): ExecutionOperationRecord {
  const confirmed: ExecutionOperationRecord = {
    ...exitOperation,
    status: "confirmed",
    txSignature: result.txSignature,
    updatedAt: Date.now(),
  };
  return result.tokenXMint ? { ...confirmed, tokenMint: result.tokenXMint } : confirmed;
}

function chaosExitPendingPoint(exited: boolean): Effect.Effect<void> {
  return exited ? Effect.sync(() => chaosDrillPoint("exit-pending")) : Effect.void;
}

/** Run the on-chain EXIT + confirm/fail bookkeeping for a live position row. */
export function runLiveExitPosition(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  positionPubKey: string,
  exitOperation: ExecutionOperationRecord | null,
): Effect.Effect<
  {
    readonly exited: boolean;
    readonly exitError: string | undefined;
    readonly exitResultData: LiveExitResultData | null;
    readonly closeError: PositionCloseError | null;
  },
  never
> {
  return Effect.gen(function* () {
    if (!(yield* preparePendingClose(deps, pos, exitOperation))) {
      return {
        exited: false,
        exitError: "Unable to persist pending close verification before EXIT",
        exitResultData: null,
        closeError: null,
      };
    }
    const exitResult = yield* deps.adapter
      .exitPosition(decision.poolAddress, positionPubKey, {
        entryOverheadUsd: pos.entryOverheadUsd ?? undefined,
      })
      .pipe(
        Effect.tap(() =>
          Effect.sync(() =>
            logger.info("Live position exited", {
              pool: decision.poolAddress,
              position: pos.positionPubKey,
            }),
          ),
        ),
        Effect.map((result) => ({ result, error: undefined, closeError: null })),
        Effect.catch((err) => handleLiveExitFailure(deps, decision, pos, err)),
      );
    const exited = exitResult.result !== null;
    const exitError = exitResult.error;
    const exitResultData = exitResult.result;
    if (exited) deps.trackedPositions.delete(pos.positionId);
    if (exitOperation && exitResult.result) {
      const confirmedOperation = confirmedExitOperation(exitOperation, exitResult.result);
      yield* deps.db
        .saveExecutionOperation(confirmedOperation)
        .pipe(Effect.catch(() => Effect.void));
    }
    // Crash-recovery drill boundary: chain position is closed and the exit
    // operation is confirmed, while the ledger row still carries the durable
    // close_pending_verification_at marker. No-op unless the drill env is set.
    yield* chaosExitPendingPoint(exited);
    if (!exited) {
      if (exitOperation) {
        yield* saveFailedExitOperation(
          deps.db,
          exitOperation,
          exitResult.closeError,
          exitError ?? "Live EXIT failed",
        );
      }
      deps.reconcileRequestedPools?.add(decision.poolAddress);
    }
    return { exited, exitError, exitResultData, closeError: exitResult.closeError };
  });
}

/** Settlement-attributable EXIT: persist sale settlements, book the sweep CLAIMs,
 * realize withdrawal-based PnL, tombstone empty reaps, arm rug blocks, EXIT event. */
/** Tombstone a reaped-empty pubkey so reconcile never re-discovers the ghost
 * account. Bounded so a later legit refill is eventually re-admitted. */
function tombstoneReapedEmpty(
  db: LiveExecDeps["db"],
  positionPubKey: string | null,
  isEmptyReap: boolean | undefined,
): Effect.Effect<void, never> {
  if (isEmptyReap !== true || positionPubKey == null) return Effect.void;
  return persist(
    `tombstone empty ${positionPubKey}`,
    db.setMetadata(
      `reaped_empty:${positionPubKey}`,
      String(Date.now() + EMPTY_REAP_REDISCOVERY_COOLDOWN_MS),
    ),
  );
}

/** Log realized exit proceeds vs the decision-time mark for overshoot measurement. */
function logExitQuoteVsMark(
  decision: AgentDecision,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
  realizedPnlUsd: number | null,
): void {
  const exitQuoteUsd = exitResultData?.withdrawnUsd ?? null;
  const gap = exitQuoteVsMark(pos.currentValueUsd, exitQuoteUsd);
  logger.info("[exit-quote-vs-mark]", {
    pool: decision.poolAddress,
    position: pos.positionId,
    exitTag: exitReasonTag(decision.reasoning),
    markUsd: pos.currentValueUsd,
    exitQuoteUsd,
    gapUsd: gap?.gapUsd ?? null,
    gapPct: gap?.gapPct ?? null,
    realizedPnlUsd,
  });
}

/** Warn + memory-flag an EXIT that closed without USD pricing. */
function warnUnpricedExit(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
): Effect.Effect<void, never> {
  if (deps.unpricedExitWarnedPools !== undefined) {
    addBoundedSet(deps.unpricedExitWarnedPools, decision.poolAddress, MAX_WARNED_POOLS);
  }
  logger.warn(
    "EXIT closed without USD pricing (price feeds unresolved) — realized PnL recorded as n/a; raw amounts in event metadata",
    { pool: decision.poolAddress, position: pos.positionId },
  );
  return deps.memory
    ? deps.memory
        .upsert({
          category: "warning",
          content: `EXIT on ${decision.poolAddress} closed without USD pricing (price feeds unresolved) — realized PnL recorded as n/a; raw amounts in event metadata`,
          poolAddress: decision.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void))
    : Effect.void;
}

/** ENTER metadata field for the adapter fill proof (absent when unmeasured). */
export function fillVerifiedMetadataField(
  fillVerified: boolean | undefined,
): { readonly fillVerified: boolean } | null {
  return fillVerified === undefined ? null : { fillVerified };
}

/** Warn + memory-flag a live ENTER booked fail-open without fill verification. */
export function warnFillUnverified(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  txSignature: string,
): Effect.Effect<void, never> {
  const content = `ENTER on ${decision.poolAddress} landed without fill verification (post-mutation position read unverified after retries) — booked fail-open with fillVerified=false`;
  logger.warn(`[fill-verify-unverified] ${content}`, {
    pool: decision.poolAddress,
    position: pos.positionId,
    txSignature,
  });
  return deps.memory
    ? deps.memory
        .upsert({ category: "warning", content, poolAddress: decision.poolAddress })
        .pipe(Effect.catch(() => Effect.void))
    : Effect.void;
}

/** True for a parseable atomic amount strictly above zero. */
function isPositiveAtomic(amountAtomic: string | undefined): boolean {
  if (amountAtomic === undefined) return false;
  const amount = parseBigIntOrNull(amountAtomic);
  return amount !== null && amount > 0n;
}

/**
 * True when a POSITIVE withdrawn leg's adapter (lbPair) mint is absent or
 * disagrees with the scan pool mint. Settlement attribution keys jobs by the
 * adapter mints, so a disagreement must fail closed to the plain ledger
 * close — never guess which mint a measured amount belongs to (field
 * forensic 2026-12-13: scan-minted jobs substituted GM8Eys… for the
 * withdrawn STONK/BP legs while the amounts were exact).
 */
export function settlementMintMismatch(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
): boolean {
  const legs = [
    {
      scanMint: tokenX,
      adapterMint: exitResultData.tokenXMint,
      amountAtomic: exitResultData.withdrawnXAtomic,
    },
    {
      scanMint: tokenY,
      adapterMint: exitResultData.tokenYMint,
      amountAtomic: exitResultData.withdrawnYAtomic,
    },
  ];
  return legs.some((leg) => isPositiveAtomic(leg.amountAtomic) && leg.adapterMint !== leg.scanMint);
}

/** Structured warn + warning-memory audit note for a mint-mismatch fallback. */
export function warnSettlementMintMismatch(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  attribution: LiveAttributionInputs,
): Effect.Effect<void, never> {
  const content = `EXIT on ${decision.poolAddress} closed with scan-pool mints disagreeing with the adapter lbPair mints for a positive withdrawn leg — using authoritative adapter mints for settlement attribution`;
  logger.warn(`[settlement-mint-mismatch] ${content}`, {
    pool: decision.poolAddress,
    position: pos.positionId,
    scanTokenX: attribution.tokenX,
    scanTokenY: attribution.tokenY,
    adapterTokenX: attribution.exitResultData.tokenXMint ?? null,
    adapterTokenY: attribution.exitResultData.tokenYMint ?? null,
  });
  return deps.memory
    ? deps.memory
        .upsert({ category: "warning", content, poolAddress: decision.poolAddress })
        .pipe(Effect.catch(() => Effect.void))
    : Effect.void;
}

/**
 * A positive withdrawn leg without an adapter lbPair mint cannot be
 * attributed safely: legacy mocks / malformed results fail closed to the plain
 * ledger close. A PRESENT adapter mint always wins over scan-pool metadata.
 */
export function settlementMissingAdapterMint(exitResultData: LiveExitResultData): boolean {
  const legs = [
    { adapterMint: exitResultData.tokenXMint, amountAtomic: exitResultData.withdrawnXAtomic },
    { adapterMint: exitResultData.tokenYMint, amountAtomic: exitResultData.withdrawnYAtomic },
  ];
  return legs.some(
    (leg) =>
      isPositiveAtomic(leg.amountAtomic) &&
      (leg.adapterMint === undefined || leg.adapterMint === ""),
  );
}

/** Authoritative mints for settlement attribution: adapter mints when present. */
export function settlementAttributionMints(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
) {
  return {
    tokenX: exitResultData.tokenXMint ?? tokenX,
    tokenY: exitResultData.tokenYMint ?? tokenY,
  };
}

/**
 * Positive exit attributions: withdrawn legs + known-mint rewards above zero.
 * Leg mints are the ADAPTER's lbPair mints (the mints the amounts were
 * measured against); callers gate on `settlementMintMismatch` first, so a
 * positive leg reaching here always carries a verified adapter mint.
 * Allowlisted-stablecoin legs/rewards are direct cash (counted in the
 * adapter's direct-leg proceeds), never sold through a settlement job —
 * swapping already-$1 cash into SOL only pays slippage to lose it.
 */
function positiveAttributions(
  exitResultData: LiveExitResultData,
  stablecoinMints?: ReadonlySet<string>,
) {
  const isDirectCash = (mint: string) => mint === SOL_MINT || stablecoinMints?.has(mint) === true;
  const withdrawnLegs = [
    { mint: exitResultData.tokenXMint, amountAtomic: exitResultData.withdrawnXAtomic ?? "0" },
    { mint: exitResultData.tokenYMint, amountAtomic: exitResultData.withdrawnYAtomic ?? "0" },
  ].filter(
    (leg): leg is { mint: string; amountAtomic: string } =>
      leg.mint !== undefined && !isDirectCash(leg.mint),
  );
  return [
    ...withdrawnLegs,
    ...(exitResultData.sweptRewards ?? [])
      .filter((reward) => reward.mint !== "unknown" && stablecoinMints?.has(reward.mint) !== true)
      .map((reward) => ({ mint: reward.mint, amountAtomic: String(reward.amountAtomic) })),
  ].filter(({ amountAtomic }) => isPositiveAtomic(amountAtomic));
}

/**
 * Withdrawn atomic of the SOL pool leg, or "0" when neither leg is SOL.
 * Adapter lbPair mints win when present; the scan-mint fallback only decides
 * zero legs (the mismatch gate owns positive legs before attribution runs).
 */
function withdrawnSolLegAtomic(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
): string | undefined {
  if ((exitResultData.tokenXMint ?? tokenX) === SOL_MINT) return exitResultData.withdrawnXAtomic;
  if ((exitResultData.tokenYMint ?? tokenY) === SOL_MINT) return exitResultData.withdrawnYAtomic;
  return "0";
}

/** Direct SOL withdrawn by the close, valued at the EXIT cycle price. */
function settlementCloseSolProceedsUsd(
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
  exitSolPriceUsd: number | null,
): number | null {
  const amountAtomic = withdrawnSolLegAtomic(exitResultData, tokenX, tokenY);
  if (amountAtomic === undefined) return null;
  const amount = parseBigIntOrNull(amountAtomic);
  if (amount === null) return null;
  if (amount === 0n) return 0;
  if (amount < 0n || exitSolPriceUsd === null || !(exitSolPriceUsd > 0)) return null;
  const proceedsUsd = atomicToUnits(amount, 9) * exitSolPriceUsd;
  return Number.isFinite(proceedsUsd) ? proceedsUsd : null;
}

/**
 * Settlement direct-leg stamps for an attributed exit. A real adapter
 * result carrying `directLegProceedsUsd` wins: a priced total stamps both
 * columns (close-SOL kept for v35 readers), an explicit null (direct leg
 * unmeasurable/unpriceable) nulls both so the settlement group stays NULL
 * instead of composing from the SOL-only leg. Legacy/mock results without
 * the field keep the v35 stamp, mirrored into the direct column so the
 * composition reads one value either way.
 */
function settlementDirectLegStamp(
  exitResultData: LiveExitResultData,
  closeSolProceedsUsd: number | null,
) {
  const directLegAtomics = exitResultData.directLegAtomics ?? null;
  let directLegAtomicsJson: string | null = null;
  if (directLegAtomics !== null) {
    directLegAtomicsJson = Option.getOrNull(stringifyJsonOption(directLegAtomics));
  }
  const adapterDirect = exitResultData.directLegProceedsUsd;
  if (adapterDirect === undefined) {
    return {
      directLegProceedsUsd: closeSolProceedsUsd,
      closeSolProceedsUsd,
      directLegAtomicsJson,
    };
  }
  if (adapterDirect === null || !Number.isFinite(adapterDirect) || adapterDirect < 0) {
    return { directLegProceedsUsd: null, closeSolProceedsUsd: null, directLegAtomicsJson };
  }
  return { directLegProceedsUsd: adapterDirect, closeSolProceedsUsd, directLegAtomicsJson };
}

/** Persist one exit settlement job (true when stored). */
function persistExitSettlement(
  deps: LiveExecDeps,
  autonomous: AutonomousExecutionContext,
  decision: AgentDecision,
  pos: PositionRecord,
  item: { readonly mint: string; readonly amountAtomic: string },
  now: number,
): Effect.Effect<boolean, never> {
  const job: SettlementJobRecord = {
    id: `exit:${pos.positionId}:${item.mint}:${item.amountAtomic}`,
    walletAddress: autonomous.walletAddress,
    agentInstanceId: autonomous.agentInstanceId,
    positionId: pos.positionId,
    poolAddress: decision.poolAddress,
    tokenMint: item.mint,
    amountAtomic: String(item.amountAtomic),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: now + autonomous.settlementMaxPendingMs,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
  const create = deps.db.createSettlementJob;
  const write = create ? create(job) : deps.db.saveSettlementJob(job).pipe(Effect.as(true));
  return write.pipe(Effect.catch(() => Effect.succeed(false)));
}

/** Flag a settlement-persistence failure for reconcile (never blocks the exit). */
function flagSettlementPersistenceFailure(
  deps: LiveExecDeps,
  autonomous: AutonomousExecutionContext,
  decision: AgentDecision,
  now: number,
): Effect.Effect<void, never> {
  deps.reconcileRequestedPools?.add(decision.poolAddress);
  return deps.db
    .saveSafetyPause({
      walletAddress: autonomous.walletAddress,
      agentInstanceId: autonomous.agentInstanceId,
      reason: "settlement_persistence_failed",
      triggeredAt: now,
      resolvedAt: null,
    })
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * Credit one swept-fee claim: the cumulative, the fee_claims row when the
 * atomics are known, and the mirrored CLAIM event either way.
 *
 * Lives on both EXIT paths: this one (autonomous, behind chain attribution)
 * never credited the cumulatives nor booked a fee_claims row, so live rows
 * kept $0.00 lifetime fees across 82 swept closes (last row 2026-09-07) while
 * the events claimed otherwise — `prism status`, fee APR and the IL-dominance
 * fee leg all read zero.
 */
function creditSweptFees(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData,
  now: number,
): Effect.Effect<void, never> {
  const pendingFeeUsd = exitResultData.pendingFeeUsd;
  if (pendingFeeUsd == null) return Effect.void;
  pos.cumulativeFeesClaimedUsd += pendingFeeUsd;
  const sweepSol = solFlowValue(pendingFeeUsd, liveCycleSolPriceUsd(deps));
  pos.cumulativeFeesClaimedSol = accumulateSolFlow(pos.cumulativeFeesClaimedSol, sweepSol.sol);
  const feeX = Number(exitResultData.pendingFeeXAtomic ?? "0");
  const feeY = Number(exitResultData.pendingFeeYAtomic ?? "0");
  if ((feeX > 0 || feeY > 0) && pos.positionPubKey != null) {
    return recordExitSweepFeeClaim(deps, decision, pool, pos, pendingFeeUsd, feeX, feeY);
  }
  // Atomically unpriced sweep: the event is the only record that a claim
  // happened alongside the close.
  return deps.db
    .savePositionEvent({
      id: randomUUID(),
      poolAddress: decision.poolAddress,
      positionPubKey: pos.positionPubKey,
      positionId: pos.positionId,
      event: "CLAIM",
      valueUsd: null,
      feesUsd: pendingFeeUsd,
      valueSol: null,
      feesSol: sweepSol.sol,
      solPriceUsd: sweepSol.solPriceUsd,
      price: pool.currentPrice,
      metadata: { kind: "exit_sweep", solPriceUsd: sweepSol.solPriceUsd, feesSol: sweepSol.sol },
      createdAt: now,
    })
    .pipe(Effect.catch(() => Effect.void));
}

/**
 * Exit-sweep CLAIM events + the post-compute cumulatives credit.
 *
 * Called AFTER the realized computation — `withdrawnUsd` already contains the
 * swept fees, so crediting first would count them twice.
 */
function recordExitSweepEvents(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData,
  now: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    yield* creditSweptFees(deps, decision, pool, pos, exitResultData, now);
    const solPriceUsd = liveCycleSolPriceUsd(deps);
    const credit = creditSweptRewards(pos, exitResultData.sweptRewards, solPriceUsd);
    if (credit.unpricedReward) {
      logger.warn("Exit sweep included an unpriceable LM reward — recorded with null USD", {
        pool: decision.poolAddress,
        position: pos.positionId,
      });
    }
    if ((exitResultData.sweptRewards ?? []).length > 0) {
      // Record the SAME priced partial sum `creditSweptRewards` added to the
      // cumulative (even when another reward was unpriced), so settlement
      // prior-reward reconstruction subtracts exactly the credited sweep.
      yield* deps.db
        .savePositionEvent({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubKey: pos.positionPubKey,
          positionId: pos.positionId,
          event: "CLAIM",
          valueUsd: credit.sweptRewardUsd > 0 ? credit.sweptRewardUsd : null,
          feesUsd: null,
          valueSol: credit.sweptRewardSol,
          feesSol: null,
          solPriceUsd,
          price: pool.currentPrice,
          metadata: {
            kind: "exit_sweep_reward",
            solPriceUsd,
            totalSol: credit.sweptRewardSol,
            rewards: (exitResultData.sweptRewards ?? []).map((reward) => ({
              mint: reward.mint,
              amountAtomic: reward.amountAtomic,
              amountUsd: reward.amountUsd,
              amountSol: solFlowValue(reward.amountUsd, solPriceUsd).sol,
            })),
          },
          createdAt: now,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

export function settleLiveExitAttribution(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData,
  tokenX: string,
  tokenY: string,
  autonomous: AutonomousExecutionContext,
): Effect.Effect<{ readonly fatal: string | null }, never> {
  return Effect.gen(function* () {
    const now = Date.now();
    const stamp = settlementDirectLegStamp(
      exitResultData,
      settlementCloseSolProceedsUsd(exitResultData, tokenX, tokenY, liveCycleSolPriceUsd(deps)),
    );
    pos.settlementCloseSolProceedsUsd = stamp.closeSolProceedsUsd;
    pos.settlementDirectLegProceedsUsd = stamp.directLegProceedsUsd;
    pos.settlementDirectLegAtomicsJson = stamp.directLegAtomicsJson;
    pos.tokenXMint = tokenX;
    pos.tokenYMint = tokenY;
    const attributable = positiveAttributions(exitResultData, deps.stablecoinMints);
    let settlementPersisted = true;
    for (const item of attributable) {
      settlementPersisted = yield* persistExitSettlement(
        deps,
        autonomous,
        decision,
        pos,
        item,
        now,
      );
      if (!settlementPersisted) {
        yield* flagSettlementPersistenceFailure(deps, autonomous, decision, now);
        break;
      }
    }
    if (!settlementPersisted) {
      return {
        fatal: "Unable to persist all exit settlement jobs; reconciliation required",
      };
    }
    // Book the SAME ledger realized figure the non-attributed path books
    // (net withdrawn + prior fees/rewards − deposit − modeled close costs;
    // null when pricing or entry overhead is unresolved), regardless of
    // settlement attribution. The settlement finalize keeps a non-null
    // realized (#205: never clobber the withdrawal-based figure with a
    // settlement-output one), so the EXIT-time booking must already be the
    // like-measured one. Previously this path booked null for attributable
    // exits and let post-swap settlement output fill realized later — that
    // basis never contained the rent refund the entry overhead represents,
    // so it drifted ~entry-overhead per close against the audit identity
    // (live-verified 2026-12-09: 55/70 closes drifted ≈ +$2.96 each).
    const computed = computeLedgerExitRealized(
      pos,
      exitResultData,
      liveCloseCostInput(deps, pos),
      liveExitSolPrices(deps, pos),
    );
    const realizedPnlUsd = computed.realizedPnlUsd;
    logExitQuoteVsMark(decision, pos, exitResultData, realizedPnlUsd);
    // Credit the sweep after the compute (see the helper): it is the only
    // writer of the fee/reward cumulatives on this path.
    yield* recordExitSweepEvents(deps, decision, pool, pos, exitResultData, now);
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    yield* persist(
      `closePosition ${pos.positionId}`,
      deps.db.closePosition(pos.positionId, realizedPnlUsd, computed.realizedPnlSol),
    );
    yield* tombstoneReapedEmpty(deps.db, pos.positionPubKey, exitResultData.isEmptyReap);
    yield* armLiveRugBlocks(deps, decision.poolAddress, pool, pos, realizedPnlUsd);
    // Mirror the ledger path: an attributed close with known realized books
    // its entry-signal outcome now, instead of depending on settlement
    // finalization (which skips groups that never complete).
    yield* recordSignalOutcomeIfKnown(deps.db, pos.entrySignalSnapshotId, realizedPnlUsd);
    // Runtime stamp for the post-close win-aware cooldown: the verified
    // realized net PnL computed above.
    pos.realizedPnlUsd = realizedPnlUsd;
    deps.trackedPositions.delete(pos.positionId);
    emitPositionClosedEvent(pos, {
      mode: "live",
      realizedPnlUsd,
      realizedPnlSol: computed.realizedPnlSol,
    });
    const exitSolPrices = liveExitSolPrices(deps, pos);
    const withdrawnUsd = exitResultData.withdrawnUsd ?? null;
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "EXIT",
        valueUsd: withdrawnUsd,
        feesUsd: pos.cumulativeFeesClaimedUsd,
        valueSol: solFlowValue(withdrawnUsd, exitSolPrices.exitSolPriceUsd).sol,
        feesSol: pos.cumulativeFeesClaimedSol ?? null,
        solPriceUsd: exitSolPrices.exitSolPriceUsd,
        price: pool.currentPrice,
        metadata: {
          ...buildExitMetadata(
            realizedPnlUsd,
            computed.pricingUnresolved,
            pos.currentValueUsd,
            exitResultData,
            computed.modeledCostsUsd,
            exitSolPrices.exitSolPriceUsd,
            decision.reasoning,
            computed.overheadUnknown,
            computed,
          ),
          settlementPending: attributable.length,
        },
        createdAt: now,
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* warnUnpricedExitOnce(deps, decision, pos, computed.pricingUnresolved);
    return { fatal: null };
  });
}

/** Event-time SOL value of the withdrawn USD recorded on the EXIT event. */
function exitWithdrawnSol(
  exitResultData: LiveExitResultData | null,
  exitSolPriceUsd: number | null,
): number | null {
  return solFlowValue(exitResultData?.withdrawnUsd ?? null, exitSolPriceUsd).sol;
}

/** EXIT event metadata: full forensics when pricing is unresolved, PnL alone otherwise. */
function buildExitMetadata(
  realizedPnlUsd: number | null,
  pricingUnresolved: boolean,
  currentValueUsd: number,
  exitResultData: LiveExitResultData | null,
  modeledCostsUsd: number,
  exitSolPriceUsd: number | null,
  exitReason?: string,
  overheadUnknown = false,
  costProvenance?: CloseCostProvenance,
) {
  const reason = exitReasonField(exitReason);
  // Cost-basis provenance: the gross measured withdrawal and the entry
  // overhead subtracted from it, so an audit can recompute realized PnL
  // without re-reading the chain either way.
  const basis = {
    grossWithdrawnUsd: exitResultData?.grossWithdrawnUsd ?? null,
    // Never coerce an unmeasured overhead to a numeric 0 in the audit trail:
    // null is unknown (rentUnresolved), 0 would masquerade as a measured free
    // entry (hasMeasuredEntryOverhead treats both as unknown, but provenance
    // readers must see the difference).
    entryOverheadUsd: exitResultData?.entryOverheadUsd ?? null,
    exitSolPriceUsd,
    withdrawnSol: exitWithdrawnSol(exitResultData, exitSolPriceUsd),
    ...directLegMetadataField(exitResultData),
  };
  const tx = exitTxEvidence(exitResultData);
  const isEmptyReap = exitResultData?.isEmptyReap === true;
  const unpriced = pricingUnresolved || isEmptyReap;
  const provenance = costProvenance ?? null;
  if (!unpriced) {
    return { realizedPnlUsd, modeledCostsUsd, ...basis, ...tx, ...reason, ...provenance };
  }
  return {
    realizedPnlUsd,
    modeledCostsUsd,
    ...basis,
    ...tx,
    ...unpricedPricing(overheadUnknown, isEmptyReap),
    lastMarkUsd: currentValueUsd,
    ...reason,
    ...provenance,
    ...unresolvedExitRaw(exitResultData),
  };
}

/** `{ exitReason }` when present, else null (spreads cleanly either way). */
function exitReasonField(exitReason: string | undefined): { exitReason: string } | null {
  return exitReason !== undefined && exitReason.length > 0 ? { exitReason } : null;
}

/** Raw atomic amounts for an unpriced exit (never blocks the close). */
interface UnresolvedExitRaw {
  raw: {
    withdrawnXAtomic: string | null;
    withdrawnYAtomic: string | null;
    pendingFeeXAtomic: string | null;
    pendingFeeYAtomic: string | null;
  };
}

function unresolvedExitRaw(exitResultData: LiveExitResultData | null): UnresolvedExitRaw {
  return {
    raw: {
      withdrawnXAtomic: exitResultData?.withdrawnXAtomic ?? null,
      withdrawnYAtomic: exitResultData?.withdrawnYAtomic ?? null,
      pendingFeeXAtomic: exitResultData?.pendingFeeXAtomic ?? null,
      pendingFeeYAtomic: exitResultData?.pendingFeeYAtomic ?? null,
    },
  };
}

/** One-time unpriced-exit warning per pool (warned set lives in deps). */
function warnUnpricedExitOnce(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pos: PositionRecord,
  pricingUnresolved: boolean,
): Effect.Effect<void, never> {
  if (!pricingUnresolved) return Effect.void;
  if (deps.unpricedExitWarnedPools?.has(decision.poolAddress) ?? false) return Effect.void;
  return warnUnpricedExit(deps, decision, pos);
}

/** Close the ledger for a non-attributed EXIT: persist, tombstone, rug arm,
 * signal outcome, EXIT event, unpriced warning. */
export function finalizeLiveExitLedger(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
  realizedPnlUsd: number | null,
  pricingUnresolved: boolean,
  modeledCostsUsd: number,
  costProvenance?: CloseCostProvenance,
  realizedPnlSol?: number | null,
): Effect.Effect<void, never> {
  // Provenance for the EXIT event: a live close with no measured entry
  // overhead reports `rentUnresolved`, so the audit can tell "we could not
  // value this" from "we valued it and it was zero".
  const overheadUnknown = exitOverheadUnknown(pos, exitResultData?.isEmptyReap ?? false);
  return Effect.gen(function* () {
    logExitQuoteVsMark(decision, pos, exitResultData, realizedPnlUsd);
    // Persist the credited cumulatives onto the (still-open) row, THEN
    // close — closePosition runs last so the savePosition upsert (which
    // writes closed_at) cannot resurrect the row; it sets closed_at +
    // realized without touching the fee/reward columns just written.
    yield* persist(`savePosition ${pos.positionId}`, deps.db.savePosition(pos));
    yield* persist(
      `closePosition ${pos.positionId}`,
      deps.db.closePosition(pos.positionId, realizedPnlUsd, realizedPnlSol ?? null),
    );
    yield* tombstoneReapedEmpty(deps.db, pos.positionPubKey, exitResultData?.isEmptyReap);
    yield* armLiveRugBlocks(deps, decision.poolAddress, pool, pos, realizedPnlUsd);
    yield* recordSignalOutcomeIfKnown(deps.db, pos.entrySignalSnapshotId, realizedPnlUsd);
    const withdrawnUsd = exitResultData?.withdrawnUsd ?? null;
    const exitSolPrices = liveExitSolPrices(deps, pos);
    // 5. EXIT event: withdrawn USD (or null) + post-credit lifetime fees.
    const exitMetadata = buildExitMetadata(
      realizedPnlUsd,
      pricingUnresolved,
      pos.currentValueUsd,
      exitResultData,
      modeledCostsUsd,
      exitSolPrices.exitSolPriceUsd,
      decision.reasoning,
      overheadUnknown,
      costProvenance,
    );
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "EXIT",
        valueUsd: withdrawnUsd,
        feesUsd: pos.cumulativeFeesClaimedUsd,
        valueSol: solFlowValue(withdrawnUsd, exitSolPrices.exitSolPriceUsd).sol,
        feesSol: pos.cumulativeFeesClaimedSol ?? null,
        solPriceUsd: exitSolPrices.exitSolPriceUsd,
        price: pool.currentPrice,
        metadata: exitMetadata,
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    yield* warnUnpricedExitOnce(deps, decision, pos, pricingUnresolved);
    // Runtime stamp for the post-close win-aware cooldown: the verified
    // realized net PnL computed above.
    pos.realizedPnlUsd = realizedPnlUsd;
    deps.trackedPositions.delete(pos.positionId);
    emitPositionClosedEvent(pos, {
      mode: "live",
      realizedPnlUsd,
      realizedPnlSol: realizedPnlSol ?? null,
    });
  });
}
