/**
 * Live ENTER execution: plan the operation, gate on the SOL budget, fund the
 * token legs from SOL, deposit, verify the fill and roll back on failure.
 */

import {
  GAS_TOP_UP_USDC,
  MIN_SOL_FOR_ENTRY_LAMPORTS,
  MIN_SOL_FOR_GAS_LAMPORTS,
  SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS,
  SOL_MINT,
  USDC_MINT,
} from "../constants.js";
import { PositionRecord } from "../db-service.js";
import { chaosDrillPoint } from "../chaos-drill.js";
import { emitPositionOpenedEvent } from "../companion-events.js";
import {
  EntryBinArrayRentError,
  EntryPrepError,
  entryBinArrayRentErrorFrom,
  positionEnterErrorFrom,
} from "../errors.js";
import { newBinArrayRentSkipReason } from "../entry-bin-array-rent.js";
import {
  entryDepositModeForSingleSidedSide,
  resolveFundedBinBounds,
} from "../entry-range-guard.js";
import {
  persistMetadataIfSupported,
  resolveEntryRangeForExecution,
  type DecisionExecutionResult,
} from "../execution-helpers.js";
import { marketStageEventField, strategyIdOf } from "../paper-ledger.js";
import {
  forgetUnpersistedPendingEnter,
  pendingEnterMetadataKey,
  type PendingEnterContext,
} from "../pending-enter-context.js";
import { solPriceOrNull } from "../pnl.js";
import {
  type AdapterApi,
  type DbApi,
  type EntryPreparationOutcome,
  type EntryPreparationReceipt,
} from "../services.js";
import {
  AgentDecision,
  EntryDepositMode,
  EntrySingleSidedSide,
  EntryStrategySpec,
  ExecutionOperationRecord,
  poolQuotePriceUsd,
} from "../types.js";
import {
  AutonomousExecutionContext,
  liveCycleSolPriceUsd,
  LiveExecDeps,
  LiveExecPool,
  operationRecord,
  settlementJobsForReceipts,
} from "./execution-context.js";
import { EMPTY_TOKEN_PRICES, logger } from "./cycle-support.js";
import { fillVerifiedMetadataField, warnFillUnverified } from "./live-exit-settlement.js";
import {
  pendingEnterContextForUnresolved,
  rememberPendingEnterContextDurably,
} from "./position-reconcile.js";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import { failOpenPromise } from "../promise-seam.js";

/** Planned entry-operation ledger row (autonomous mode only). Null = skipped. */
export function planLiveEntryOperation(
  deps: LiveExecDeps,
  decision: AgentDecision,
  poolTokenX: string | undefined,
): Effect.Effect<
  { readonly operation: ExecutionOperationRecord | null; readonly fatalError: string | null },
  never
> {
  const autonomous = deps.autonomous;
  if (!(decision.action === "ENTER" && decision.positionSizeUsd && autonomous && poolTokenX)) {
    return Effect.succeed({ operation: null, fatalError: null });
  }
  return Effect.gen(function* () {
    const now = Date.now();
    const operation = operationRecord({
      context: autonomous,
      id: randomUUID(),
      candidateId: null,
      positionId: null,
      poolAddress: decision.poolAddress,
      tokenMint: poolTokenX,
      operationType: "entry",
      status: "planned",
      amountAtomic: null,
      txSignature: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
    const persisted = yield* deps.db.saveExecutionOperation(operation).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!persisted) {
      return {
        operation: null,
        fatalError: "Unable to persist entry operation before execution",
      };
    }
    return { operation, fatalError: null };
  });
}

/** Live SOL gate: deficit-sized top-up swap, balance read, entry minimum.
 * A planned entry operation is failed-closed here so the ledger never keeps
 * a dangling 'planned' row. */
/**
 * Align the automatic top-up with the live-entry SOL reserve, sized to the
 * ACTUAL DEFICIT (plus a slippage/fee buffer), not the full reserve. When the
 * balance read fails (null), skip the top-up entirely.
 */
function topUpSolReserve(
  adapter: AdapterApi,
  entryReserveSol: number,
  solPriceUsd: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const preSwapSol = yield* adapter.getNativeSolBalance().pipe(
      Effect.map((lamports) => Number(lamports) / 1e9),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (preSwapSol === null || preSwapSol >= entryReserveSol) return;
    const deficitSol = entryReserveSol - preSwapSol;
    // Dynamic prices only: prefer the adapter's live price chain, then the
    // cycle's validated live SOL price (`solPriceUsd`, 0 when unknown).
    // Without a dynamic SOL price — or a dynamic USDC price to denominate
    // the swap amount in — skip the top-up entirely: the entry gate's
    // balance check below then fails the entry closed instead of swapping
    // an amount sized at a static $150/$1 fiction.
    const livePrices = yield* adapter
      .getTokenPrices([SOL_MINT, USDC_MINT], { useFallback: false })
      .pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
    const liveSolPrice = solPriceOrNull(livePrices[SOL_MINT]);
    const effectiveSolPrice = liveSolPrice ?? solPriceOrNull(solPriceUsd);
    const usdcPrice = livePrices[USDC_MINT];
    if (
      effectiveSolPrice === null ||
      usdcPrice === undefined ||
      !Number.isFinite(usdcPrice) ||
      usdcPrice <= 0
    ) {
      return;
    }
    const topUpUsdc = Math.max(
      GAS_TOP_UP_USDC,
      Math.ceil((deficitSol * effectiveSolPrice * 1.2) / usdcPrice),
    );
    yield* adapter.swapUSDCForSOL(entryReserveSol, topUpUsdc).pipe(Effect.catch(() => Effect.void));
  });
}

/** Abandon a planned entry operation (failed) so the ledger keeps no dangling row. */
function failPlannedEntryOp(
  db: DbApi,
  operation: ExecutionOperationRecord,
  error: string,
): Effect.Effect<void, never> {
  return db
    .saveExecutionOperation({
      ...operation,
      status: "failed",
      error,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

export function checkLiveEntrySolGate(
  deps: LiveExecDeps,
  solPriceUsd: number,
  entryOperation: ExecutionOperationRecord | null,
): Effect.Effect<{ readonly fatalError: string | null }, never> {
  const autonomous = deps.autonomous;
  return Effect.gen(function* () {
    // Align the automatic top-up with the live-entry SOL reserve, but size the
    // swap to the ACTUAL DEFICIT (plus a slippage/fee buffer), not the full
    // reserve. When the balance read fails (null), skip the top-up entirely.
    const entryReserveSol = Number(SOL_GAS_TOP_UP_THRESHOLD_LAMPORTS) / 1e9;
    yield* topUpSolReserve(deps.adapter, entryReserveSol, solPriceUsd);
    const nativeBalance = yield* deps.adapter.getNativeSolBalance().pipe(
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      Effect.map((lamports) => ({ value: lamports, error: undefined as string | undefined })),
      Effect.catch((err) =>
        Effect.succeed({
          value: null,
          error: `Unable to read native SOL balance: ${err instanceof Error ? err.message : String(err)}`,
        }),
      ),
    );
    // A planned entry operation is abandoned here — the ENTER is rejected by
    // the SOL gate before any on-chain action. Close it out (failed) so the
    // execution_operations ledger does not retain a dangling 'planned' row.
    if (nativeBalance.value === null) {
      const error = nativeBalance.error ?? "Unable to read native SOL balance";
      if (autonomous && entryOperation) {
        yield* failPlannedEntryOp(deps.db, entryOperation, error);
      }
      return { fatalError: error };
    }
    const solBalance = nativeBalance.value;
    if (solBalance < MIN_SOL_FOR_ENTRY_LAMPORTS) {
      const availableLamports = Number(solBalance);
      const neededLamports = Number(MIN_SOL_FOR_ENTRY_LAMPORTS);
      const reserve = neededLamports - Number(MIN_SOL_FOR_GAS_LAMPORTS);
      const availableHuman = (availableLamports / 1e9).toFixed(4);
      const neededHuman = (neededLamports / 1e9).toFixed(4);
      const reserveHuman = (reserve / 1e9).toFixed(4);
      logger.warn(
        `Insufficient SOL for ENTER — available ${availableHuman} SOL, need ${neededHuman} SOL ` +
          `(gas ${(Number(MIN_SOL_FOR_GAS_LAMPORTS) / 1e9).toFixed(4)} + rent/fee reserve ${reserveHuman})`,
      );
      const error =
        `Insufficient SOL for ENTER — available: ${availableHuman} SOL, ` +
        `needed: ${neededHuman} SOL, ` +
        `reserve: ${reserveHuman} SOL`;
      if (autonomous && entryOperation) {
        yield* failPlannedEntryOp(deps.db, entryOperation, error);
      }
      return { fatalError: error };
    }
    return { fatalError: null };
  });
}

/** Persist rollback settlement jobs + the rollback operation row. Returns persistence ok. */
function persistRollbackSettlements(
  deps: LiveExecDeps,
  decision: AgentDecision,
  autonomous: AutonomousExecutionContext,
  entryOperation: ExecutionOperationRecord,
  rollbackPositionId: string,
  receipts: EntryPreparationOutcome["receipts"],
  opStatus: "retryable" | "failed",
  opError: string,
  now: number,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    let settlementPersisted = true;
    for (const job of settlementJobsForReceipts({
      context: autonomous,
      positionId: rollbackPositionId,
      poolAddress: decision.poolAddress,
      receipts,
      now,
    })) {
      const write = deps.db.createSettlementJob
        ? deps.db.createSettlementJob(job)
        : deps.db.saveSettlementJob(job).pipe(Effect.as(true));
      yield* write.pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            settlementPersisted = false;
          }),
        ),
      );
      if (!settlementPersisted) {
        deps.reconcileRequestedPools?.add(decision.poolAddress);
        yield* deps.db
          .saveSafetyPause({
            walletAddress: autonomous.walletAddress,
            agentInstanceId: autonomous.agentInstanceId,
            reason: "settlement_persistence_failed",
            triggeredAt: now,
            resolvedAt: null,
          })
          .pipe(Effect.catch(() => Effect.void));
        break;
      }
    }
    if (settlementPersisted) {
      yield* deps.db
        .saveExecutionOperation({
          ...entryOperation,
          operationType: "rollback",
          status: opStatus,
          error: opError,
          updatedAt: now,
        })
        .pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              settlementPersisted = false;
            }),
          ),
        );
    }
    if (!settlementPersisted) {
      deps.reconcileRequestedPools?.add(decision.poolAddress);
      yield* deps.db
        .saveSafetyPause({
          walletAddress: autonomous.walletAddress,
          agentInstanceId: autonomous.agentInstanceId,
          reason: "settlement_persistence_failed",
          triggeredAt: now,
          resolvedAt: null,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    return settlementPersisted;
  });
}

/**
 * Cash cost of the entry-prep swaps (slippage vs prep-time spot + on-chain
 * tx fees incl. Jupiter priority fees), summed over receipts. Prep settles
 * BEFORE the adapter's entry-overhead snapshot, so without this the cost
 * never entered PnL — at $5 sizes it is 0.4-6% of the position, unbooked.
 * Returns 0 when no prep ran (no receipts = no swaps), and null when any
 * receipt is unpriceable — unknown cost must poison entry overhead to
 * null (realized stays unresolved), never fabricate a zero.
 */
export function bookedPrepCostUsd(
  preparation: EntryPreparationOutcome | null | undefined,
): number | null {
  if (!preparation || preparation.receipts.length === 0) return 0;
  let totalUsd = 0;
  for (const receipt of preparation.receipts) {
    const costUsd = prepReceiptCostUsd(receipt);
    if (costUsd === null) return null;
    totalUsd += costUsd;
  }
  return totalUsd;
}

/** One receipt's booked cost, or null when any component is unknown. */
function prepReceiptCostUsd(receipt: EntryPreparationReceipt): number | null {
  const { inputUsd, acquiredUsd, feeUsd } = receipt;
  // Zero acquired on a positive input means the fill read lagged the swap
  // (acquiredFill floors at 0): pricing it as $0 acquired would charge the
  // FULL input as "cost". Treat as unknown — never as a known zero fill.
  if (receipt.inputAmountAtomic > 0n && receipt.acquiredAmountAtomic === 0n) return null;
  if (inputUsd == null || acquiredUsd == null || feeUsd == null) return null;
  if (!Number.isFinite(inputUsd) || !Number.isFinite(acquiredUsd) || !Number.isFinite(feeUsd)) {
    return null;
  }
  return Math.max(0, inputUsd - acquiredUsd) + feeUsd;
}

/** Plan-derived forced side wins over the dispatcher default. */
function resolvedSingleSidedSide(
  decision: AgentDecision,
  fallback: EntrySingleSidedSide | undefined,
): EntrySingleSidedSide | undefined {
  const plan = decision.entryBelowSpotBidAsk;
  return plan !== undefined ? plan.forceSingleSided : fallback;
}

/** Fund the ENTER legs via entry-prep; failed funding persists rollback settlements.
 * A failed prep never reaches the chain — the ENTER is rejected deterministically. */
export function prepareLiveEntryTokens(
  deps: LiveExecDeps,
  decision: AgentDecision,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
  entryOperation: ExecutionOperationRecord | null,
): Effect.Effect<
  {
    readonly preparation: EntryPreparationOutcome | null;
    readonly fatalError: string | null;
  },
  never
> {
  const autonomous = deps.autonomous;
  return Effect.gen(function* () {
    const prepSizeUsd = decision.positionSizeUsd ?? 0;
    const plannedSide = resolvedSingleSidedSide(decision, entrySingleSidedSide);
    const prepResult = yield* deps.entryPrep
      .prepareEntryTokens(
        decision.poolAddress,
        prepSizeUsd,
        plannedSide !== undefined ? { onlySide: plannedSide } : undefined,
      )
      .pipe(
        Effect.matchEffect({
          onSuccess: (outcome) =>
            Effect.succeed({
              outcome: outcome ?? null,
              partial: null,
              // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
              error: undefined as string | undefined,
            }),
          onFailure: (err) => {
            const partial = err instanceof EntryPrepError ? (err.partialPreparation ?? null) : null;
            return Effect.succeed({
              outcome: null,
              partial,
              error: `Entry token preparation failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          },
        }),
      );
    if (prepResult.error) {
      if (autonomous && entryOperation) {
        const now = Date.now();
        yield* persistRollbackSettlements(
          deps,
          decision,
          autonomous,
          entryOperation,
          `rollback:${entryOperation.id}`,
          prepResult.partial?.receipts ?? [],
          prepResult.partial ? "retryable" : "failed",
          prepResult.error,
          now,
        );
      }
      logger.warn(prepResult.error, { pool: decision.poolAddress });
      return { preparation: null, fatalError: prepResult.error };
    }
    if (entryOperation) {
      const preparedOperation = {
        ...entryOperation,
        status: "prepared" as const,
        updatedAt: Date.now(),
      };
      yield* deps.db
        .saveExecutionOperation(preparedOperation)
        .pipe(Effect.catch(() => Effect.void));
    }
    return { preparation: prepResult.outcome, fatalError: null };
  });
}

/** Owner contract for the live ENTER position record. */
interface LivePositionInput {
  readonly decision: AgentDecision;
  readonly pool: LiveExecPool;
  readonly positionPubKey: string;
  readonly depositedUsd: number;
  readonly amountXUsd: number;
  readonly amountYUsd: number;
  /** Execution-time active bin observed by the adapter (falls back to the
   *  cycle pool state on legacy mocks that do not report it). */
  readonly activeBinId?: number | undefined;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  /** Runner-lane provenance from the dispatcher. A dip offset alone (TA
   *  limit-proxy / TP-rearm normal entries) is NOT runner provenance. */
  readonly launchRunner?: boolean | undefined;
  readonly signalTimestamp?: number | undefined;
  readonly signalSnapshotId?: number | undefined;
  /** Measured cash spent beyond the deposit (rent + fee + wrap). */
  readonly entryOverheadUsd?: number | null | undefined;
  /** SOL price at entry for SOL-denominated realized PnL. */
  readonly entrySolPriceUsd?: number | null | undefined;
  /** Resolved deposit distribution actually executed (preserved through
   *  rebalances via the position record). */
  readonly entryStrategySpec?: EntryStrategySpec | undefined;
  /** Measured non-major-leg market cap (USD) at ENTER for the market-cap
   *  thesis-break stop. Unknown → NULL (fail open). */
  readonly entryMcapUsd?: number | null | undefined;
}

/** Entry distribution for the live record: the executed spec wins, then the
 *  decision's lane-resolved spec, else null (legacy Spot fallback). */
function liveEntryDistribution(input: LivePositionInput): EntryStrategySpec | null {
  return input.entryStrategySpec ?? input.decision.entryStrategySpec ?? null;
}

/** Nullable market-cap normalizer for the ENTER record (undefined → null). */
function entryMcapOrNull(value: number | null | undefined): number | null {
  return value ?? null;
}

/** Build the live ENTER PositionRecord from the adapter's executed deposit. */
function makeLivePositionRecord(input: LivePositionInput): PositionRecord {
  const { decision, pool } = input;
  const runnerEntry = input.launchRunner === true;
  return {
    positionId: input.positionPubKey,
    poolAddress: decision.poolAddress,
    positionPubKey: input.positionPubKey,
    depositedUsd: input.depositedUsd,
    currentValueUsd: input.depositedUsd,
    tokenXSymbol: pool.tokenXSymbol,
    tokenYSymbol: pool.tokenYSymbol,
    tokenXMint: pool.tokenX,
    tokenYMint: pool.tokenY,
    activeBinId: input.activeBinId ?? pool.activeBinId,
    lowerBinId: input.lowerBinId,
    upperBinId: input.upperBinId,
    timestamp: Date.now(),
    outOfRangeSince: null,
    oorCycleCount: 0,
    lastFeeClaimAt: Date.now(),
    trailingStopThreshold: null,
    highestValueUsd: null,
    lastRebalanceAt: 0,
    paperExitedAt: null,
    entrySignalTimestamp: input.signalTimestamp ?? null,
    entrySignalSnapshotId: input.signalSnapshotId ?? null,
    entryPriceUsd: pool.currentPrice,
    entryAmountXUsd: input.amountXUsd,
    entryAmountYUsd: input.amountYUsd,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    cumulativeFeesClaimedSol: 0,
    cumulativeRewardsClaimedSol: 0,
    closedAt: null,
    realizedPnlUsd: null,
    entrySolPriceUsd: solPriceOrNull(input.entrySolPriceUsd),
    entryMcapUsd: entryMcapOrNull(input.entryMcapUsd),
    realizedPnlSol: null,
    positionMode: decision.positionMode ?? null,
    tpLadderJson: decision.tpLadderJson ?? null,
    invalidationStopPrice: decision.invalidationStopPrice ?? null,
    launchRunner: runnerEntry ? true : null,
    launchRunnerSteps: runnerEntry ? 0 : null,
    launchRunnerAnchorPrice: runnerEntry ? pool.currentPrice : null,
    // Valuation anchor stamped at ENTER (bin + price + value), mirroring the
    // paper record: runner chase-up measures drift from this bin, and live
    // previously left it null so no drift anchor existed on-chain.
    valuationAnchorPriceUsd: pool.currentPrice,
    valuationAnchorBinId: pool.activeBinId,
    valuationAnchorValueUsd: input.depositedUsd,
    valuationAnchorQuotePriceUsd: poolQuotePriceUsd(pool),
    entryOverheadUsd: input.entryOverheadUsd,
    entryDistribution: liveEntryDistribution(input),
    redistributionAnchorBinId: pool.activeBinId,
  };
}

type EnterPositionResult = Effect.Success<ReturnType<AdapterApi["enterPosition"]>>;

type EntryBoundsResolution =
  | { readonly ok: true; readonly lowerBinId: number; readonly upperBinId: number }
  | { readonly ok: false; readonly error: string };

/** Funded bounds for the planned range before any adapter call. */
async function resolvePlannedEntryBounds(input: {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly activeBinId: number;
  readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
  readonly poolAddress: string;
}): Promise<EntryBoundsResolution> {
  const depositMode = entryDepositModeForSingleSidedSide(input.entrySingleSidedSide);
  const funded = await resolveFundedBinBounds(
    input.lowerBinId,
    input.upperBinId,
    input.activeBinId,
    depositMode,
    input.entrySingleSidedSide,
  );
  if (!funded.ok) {
    return {
      ok: false,
      error: `[entry-range-guard] ${funded.reason} — refusing to open an unfunded ${depositMode} band for pool ${input.poolAddress}`,
    };
  }
  return funded;
}

/** Funded bounds the adapter actually opened (prefer its reported bounds). */
async function resolveExecutedEntryBounds(input: {
  readonly result: {
    readonly depositMode: EntryDepositMode;
    readonly activeBinId?: number | undefined;
    readonly lowerBinId?: number | undefined;
    readonly upperBinId?: number | undefined;
  };
  readonly plannedLowerBinId: number;
  readonly plannedUpperBinId: number;
  readonly activeBinId: number;
  readonly entrySingleSidedSide: EntrySingleSidedSide | undefined;
  readonly poolAddress: string;
}): Promise<EntryBoundsResolution> {
  const { result } = input;
  const lowerBinId = result.lowerBinId;
  const upperBinId = result.upperBinId;
  if (
    lowerBinId != null &&
    upperBinId != null &&
    Number.isFinite(lowerBinId) &&
    Number.isFinite(upperBinId)
  ) {
    return { ok: true, lowerBinId, upperBinId };
  }
  const funded = await resolveFundedBinBounds(
    input.plannedLowerBinId,
    input.plannedUpperBinId,
    result.activeBinId ?? input.activeBinId,
    result.depositMode,
    input.entrySingleSidedSide,
  );
  if (!funded.ok) {
    return {
      ok: false,
      error: `[entry-range-guard] ${funded.reason} — refusing to persist an unfunded ${result.depositMode} band for pool ${input.poolAddress}`,
    };
  }
  return funded;
}

function requirePendingEnterContextPersisted(
  db: DbApi,
  context: PendingEnterContext,
): Effect.Effect<void, Error> {
  return rememberPendingEnterContextDurably(db, context).pipe(
    Effect.flatMap((persisted) =>
      persisted
        ? Effect.void
        : Effect.fail(
            new Error("pending ENTER intent could not be persisted; aborting before broadcast"),
          ),
    ),
  );
}

/**
 * Adapter ENTER attempt with success/error settlement (never throws: the
 * caller branches on result nullability).
 *
 * An UNRESOLVED landing is reported structurally: `PositionEnterError` with
 * `outcome:"unknown"` means the position may exist on-chain, so the caller must
 * persist pending verification instead of rolling back funded prep swaps and
 * retrying (a retry would duplicate the entry).
 */
function enterPositionAttempt(
  adapter: AdapterApi,
  poolAddress: string,
  lowerBinId: number,
  upperBinId: number,
  positionSizeUsd: number,
  entryStrategySpec: EntryStrategySpec,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
  onPositionIntent: (positionPubKey: string) => Effect.Effect<void, Error>,
): Effect.Effect<
  {
    result: EnterPositionResult | null;
    error: string | undefined;
    unresolved: { signature: string | null; positionPubKey: string | null } | null;
    binArrayRentAbort: EntryBinArrayRentError | null;
  },
  never
> {
  return adapter
    .enterPosition(poolAddress, lowerBinId, upperBinId, positionSizeUsd, {
      strategySpec: entryStrategySpec,
      ...(entrySingleSidedSide !== undefined
        ? { forceSingleSided: entrySingleSidedSide }
        : undefined),
      onPositionIntent,
    })
    .pipe(
      Effect.tap((r) =>
        Effect.sync(() =>
          logger.info("Live position entered", {
            pool: poolAddress,
            position: r.positionPubKey,
            tx: r.txSignature,
          }),
        ),
      ),
      // SAFETY: the success branch has no error; the explicit annotation widens
      // the literal to the result contract's optional string field.
      Effect.map((r) => ({
        result: r,
        error: undefined as string | undefined,
        unresolved: null,
        binArrayRentAbort: null as EntryBinArrayRentError | null,
      })),
      Effect.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.error("Live ENTER failed", {
          pool: poolAddress,
          err: msg,
        });
        // Production shape: the adapter may wrap the structural outcome in an
        // `AdapterError`/`UnknownException`; unwrap before classifying.
        const enterError = positionEnterErrorFrom(err);
        const unresolved =
          enterError !== null && enterError.outcome === "unknown"
            ? {
                signature: enterError.submittedTxSignature,
                positionPubKey: enterError.positionPubKey,
              }
            : null;
        return Effect.succeed({
          result: null,
          error: msg,
          unresolved,
          binArrayRentAbort: entryBinArrayRentErrorFrom(err),
        });
      }),
    );
}

/** G7 yield-regression baseline for non-launch positions (launch has its own lifecycle). */
function recordYieldBaseline(
  db: DbApi,
  pos: PositionRecord,
  entryAprPct: number | undefined,
): Effect.Effect<void, never> {
  if (pos.positionMode === "launch") return Effect.void;
  return persistMetadataIfSupported(
    db,
    `yieldbase:${pos.positionId}`,
    JSON.stringify({ entryAprPct: entryAprPct ?? 0, at: Date.now() }),
  );
}

/** Confirm the planned entry operation on success (autonomous ledger continuity). */
function confirmEnterOperation(
  db: DbApi,
  entryOperation: ExecutionOperationRecord | null,
  positionId: string,
  txSignature: string,
): Effect.Effect<void, never> {
  if (!entryOperation) return Effect.void;
  return db
    .saveExecutionOperation({
      ...entryOperation,
      positionId,
      status: "confirmed",
      txSignature,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

/** Roll back a failed ENTER (autonomous mode with funding receipts only). */
function rollbackFailedEnter(
  deps: LiveExecDeps,
  decision: AgentDecision,
  autonomous: AutonomousExecutionContext | null | undefined,
  entryOperation: ExecutionOperationRecord | null,
  preparation: EntryPreparationOutcome | null,
  error: string | undefined,
): Effect.Effect<void, never> {
  if (!autonomous || !entryOperation || !preparation) return Effect.void;
  return persistRollbackSettlements(
    deps,
    decision,
    autonomous,
    entryOperation,
    `rollback:${entryOperation.id}`,
    preparation.receipts,
    "retryable",
    error ?? "Position entry failed after funding swaps",
    Date.now(),
  ).pipe(Effect.map(() => undefined));
}

/** Persist the ENTER operation as SUBMITTED (may still land, never retryable). */
function markEntryOperationSubmitted(
  db: DbApi,
  entryOperation: ExecutionOperationRecord,
  unresolved: { readonly signature: string | null },
  message: string,
): Effect.Effect<void, never> {
  return db
    .saveExecutionOperation({
      ...entryOperation,
      status: "submitted",
      txSignature: unresolved.signature,
      error: message,
      updatedAt: Date.now(),
    })
    .pipe(Effect.catch(() => Effect.void));
}

/** Clear a pending-ENTER intent once its position row is durably saved. */
function clearPendingEnterContext(
  db: LiveExecDeps["db"],
  positionPubKey: string | null,
): Effect.Effect<void, never> {
  if (positionPubKey === null) return Effect.void;
  return Effect.gen(function* () {
    yield* db
      .setMetadata(pendingEnterMetadataKey(positionPubKey), "")
      .pipe(Effect.catch(() => Effect.void));
    forgetUnpersistedPendingEnter(positionPubKey);
  });
}

/** Persist an UNRESOLVED ENTER as pending verification (never roll it back). */
function recordEnterPendingVerification(
  deps: LiveExecDeps,
  decision: AgentDecision,
  unresolved: { readonly signature: string | null; readonly positionPubKey: string | null },
  error: string | undefined,
  entryOperation: ExecutionOperationRecord | null,
  pendingEnterContext: PendingEnterContext | null,
): Effect.Effect<void, never> {
  const message =
    error ??
    "ENTER submitted but its landing could not be established — pending chain verification";
  return Effect.gen(function* () {
    logger.warn("Live ENTER unresolved — pending verification", {
      pool: decision.poolAddress,
      signature: unresolved.signature,
      position: unresolved.positionPubKey,
      err: message,
    });
    // Durable: the operation stays SUBMITTED (never 'retryable'), so the
    // autonomous ledger records "may still land" instead of scheduling a
    // funded retry that would duplicate the entry.
    if (deps.autonomous && entryOperation) {
      yield* markEntryOperationSubmitted(deps.db, entryOperation, unresolved, message);
    }
    // Persist the position identity + entry context so reconcile can recognize
    // its OWN submission and preserve the cost basis/lane instead of adopting a
    // zero-basis external row. Only a known pubkey can be matched. A failed
    // write is NOT a definite failure: the context stays available in memory for
    // reconciliation and the durable write is retried there — the landing is
    // still unresolved and the ENTER must never be resubmitted.
    if (
      pendingEnterContext !== null &&
      unresolved.positionPubKey !== null &&
      pendingEnterContext.positionPubKey === unresolved.positionPubKey
    ) {
      yield* rememberPendingEnterContextDurably(deps.db, pendingEnterContext);
      // Crash-recovery drill boundary: the pending ENTER context is durable
      // and the on-chain position exists, while the ledger position row has
      // not been committed yet. No-op unless the drill env is set.
      yield* Effect.sync(() => chaosDrillPoint("enter-pending"));
    }
    if (deps.memory !== undefined) {
      const txNote = unresolved.signature === null ? "" : ` (tx ${unresolved.signature})`;
      yield* deps.memory
        .upsert({
          category: "warning",
          content: `[entry-pending-verification] ${decision.poolAddress}: ${message}${txNote} — no replacement was submitted; the next reconcile resolves the position.`,
          poolAddress: decision.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    }
    // Re-read the wallet's real positions next cycle: if the entry landed, the
    // adopted row becomes the tracked position (never a second entry).
    deps.reconcileRequestedPools?.add(decision.poolAddress);
  });
}

/** Failure branch of a live ENTER: rollback vs pending verification. */
function resolveEnterFailureOutcome(
  deps: LiveExecDeps,
  decision: AgentDecision,
  preparation: EntryPreparationOutcome | null,
  entryOperation: ExecutionOperationRecord | null,
  enterResult: {
    readonly error: string | undefined;
    readonly unresolved: {
      readonly signature: string | null;
      readonly positionPubKey: string | null;
    } | null;
    readonly binArrayRentAbort: EntryBinArrayRentError | null;
  },
  pendingEnterContext: PendingEnterContext | null,
): Effect.Effect<DecisionExecutionResult, never> {
  // Hard pre-entry new-bin-array rent abort: capacity-style skip, never an
  // execution failure. Prep funding may already have settled (autonomous
  // SOL-funded mode), so its receipts still roll back and the post-execution
  // wallet refresh must run; the audited reasoning carries the exact rent.
  if (enterResult.binArrayRentAbort !== null) {
    const abort = enterResult.binArrayRentAbort;
    const reason = newBinArrayRentSkipReason({
      enabled: true,
      newBinArrayCount: abort.newBinArrayCount,
      abort: true,
      rentLamports: abort.rentLamports,
      rentSol: abort.rentSol,
      rentUsd: abort.rentUsd,
    });
    return Effect.gen(function* () {
      decision.reasoning = `${decision.reasoning} ${reason}`.trim();
      yield* rollbackFailedEnter(
        deps,
        decision,
        deps.autonomous,
        entryOperation,
        preparation,
        enterResult.error,
      );
      if (deps.memory !== undefined) {
        yield* deps.memory
          .upsert({
            category: "warning",
            content: `Entry skipped for ${decision.poolAddress}: ${reason}`,
            poolAddress: decision.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      return {
        executed: false,
        error: enterResult.error,
        skipped: true,
        fundsMoved: (preparation?.receipts.length ?? 0) > 0,
      };
    });
  }
  // An UNRESOLVED landing may have created the position: persist pending
  // verification and freeze further entries this cycle instead of rolling
  // back the funded prep swaps (a rollback would mark them retryable and the
  // next cycle would duplicate the on-chain entry).
  if (enterResult.unresolved !== null) {
    return recordEnterPendingVerification(
      deps,
      decision,
      enterResult.unresolved,
      enterResult.error,
      entryOperation,
      pendingEnterContext,
    ).pipe(
      Effect.as({
        executed: false,
        error: enterResult.error,
        pendingVerification: true,
      }),
    );
  }
  return rollbackFailedEnter(
    deps,
    decision,
    deps.autonomous,
    entryOperation,
    preparation,
    enterResult.error,
  ).pipe(Effect.as({ executed: false, error: enterResult.error }));
}

interface FinalizeLiveEnterInput {
  readonly deps: LiveExecDeps;
  readonly decision: AgentDecision;
  readonly pool: LiveExecPool;
  readonly positionSizeUsd: number;
  readonly entryStrategySpec: EntryStrategySpec;
  readonly signalTimestamp: number | undefined;
  readonly signalSnapshotId: number | undefined;
  readonly preparation: EntryPreparationOutcome | null;
  readonly entryOperation: ExecutionOperationRecord | null;
  readonly result: EnterPositionResult;
  readonly bounds: { readonly lowerBinId: number; readonly upperBinId: number };
}

/** Persist a confirmed live ENTER at its effective funded bounds. */
function finalizeLiveEnterPosition(
  input: FinalizeLiveEnterInput,
): Effect.Effect<DecisionExecutionResult, never> {
  const {
    deps,
    decision,
    pool,
    positionSizeUsd,
    entryStrategySpec,
    signalTimestamp,
    signalSnapshotId,
    preparation,
    entryOperation,
    result,
    bounds,
  } = input;
  return Effect.gen(function* () {
    // Entry overhead = adapter-measured rent/fee/wrap PLUS prep-swap cost
    // (slippage + Jupiter fees settle before the adapter snapshot). Either
    // side unknown → overhead unknown (null), never a fabricated partial.
    const prepCostUsd = bookedPrepCostUsd(preparation);
    const adapterOverheadUsd = result.entryOverheadUsd ?? null;
    const entryOverheadUsd =
      prepCostUsd == null || adapterOverheadUsd == null ? null : adapterOverheadUsd + prepCostUsd;
    const pos = makeLivePositionRecord({
      decision,
      pool,
      positionPubKey: result.positionPubKey,
      depositedUsd: positionSizeUsd,
      amountXUsd: result.amountXUsd,
      amountYUsd: result.amountYUsd,
      activeBinId: result.activeBinId ?? pool.activeBinId,
      lowerBinId: bounds.lowerBinId,
      upperBinId: bounds.upperBinId,
      launchRunner: deps.launchRunner,
      signalTimestamp,
      signalSnapshotId,
      entryOverheadUsd,
      entrySolPriceUsd: liveCycleSolPriceUsd(deps),
      entryMcapUsd: deps.entryMcapUsd,
      entryStrategySpec,
    });
    deps.trackedPositions.set(pos.positionId, pos);
    const saved = yield* deps.db.savePosition(pos).pipe(
      Effect.as(true),
      Effect.catch((err) =>
        Effect.sync(() => {
          logger.warn(
            `savePosition ${pos.positionId} failed (${err instanceof Error ? err.message : String(err)}) — pending ENTER context retained for reconcile`,
          );
          return false;
        }),
      ),
    );
    if (saved) yield* clearPendingEnterContext(deps.db, pos.positionPubKey);
    // G7 yield-regression baseline: the entry-time fee APR, recorded for
    // non-launch positions (launch has its own lifecycle).
    yield* recordYieldBaseline(deps.db, pos, deps.entryAprPct);
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "ENTER",
        valueUsd: positionSizeUsd,
        feesUsd: null,
        price: pool.currentPrice,
        metadata: {
          lowerBinId: pos.lowerBinId,
          upperBinId: pos.upperBinId,
          txSignature: result.txSignature,
          depositMode: result.depositMode,
          ...marketStageEventField(deps.marketStage),
          ...fillVerifiedMetadataField(result.fillVerified),
          strategySpec: entryStrategySpec,
          strategyId: strategyIdOf(pos),
          entryOverheadUsd: pos.entryOverheadUsd ?? null,
          adapterOverheadUsd,
          prepCostUsd,
          prepReceipts: (preparation?.receipts ?? []).map((r) => ({
            inputMint: r.inputMint,
            outputMint: r.outputMint,
            inputAmountAtomic: r.inputAmountAtomic.toString(),
            acquiredAmountAtomic: r.acquiredAmountAtomic.toString(),
            txSignature: r.txSignature,
            inputUsd: r.inputUsd ?? null,
            acquiredUsd: r.acquiredUsd ?? null,
            feeUsd: r.feeUsd ?? null,
          })),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
    if (result.fillVerified === false) {
      yield* warnFillUnverified(deps, decision, pos, result.txSignature);
    }
    yield* confirmEnterOperation(deps.db, entryOperation, pos.positionId, result.txSignature);
    emitPositionOpenedEvent(pos, "live");
    return { executed: true, error: undefined, positionIds: [pos.positionId] };
  });
}

interface LiveEntryPlan {
  readonly strategySpec: EntryStrategySpec;
  readonly singleSidedSide: EntrySingleSidedSide | undefined;
  readonly dipOffsetBins: number | undefined;
  readonly rangeBounds: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
}

function resolveLiveEntryPlan(
  decision: AgentDecision,
  entryStrategySpec: EntryStrategySpec,
  entryRangeBounds: { readonly lowerBinId: number; readonly upperBinId: number } | undefined,
  entryDipOffsetBins: number | undefined,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
): LiveEntryPlan {
  const plan = decision.entryBelowSpotBidAsk;
  if (plan === undefined) {
    return {
      strategySpec: entryStrategySpec,
      singleSidedSide: entrySingleSidedSide,
      dipOffsetBins: entryDipOffsetBins,
      rangeBounds: entryRangeBounds,
    };
  }
  return {
    strategySpec: plan.strategySpec,
    singleSidedSide: plan.forceSingleSided,
    dipOffsetBins: -plan.dipOffsetBins,
    rangeBounds: { lowerBinId: plan.lowerBinId, upperBinId: plan.upperBinId },
  };
}

/** Execute the live ENTER: range, deposit, ledger row, failure rollback. */
export function executeLiveEnterPosition(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  entryStrategySpec: EntryStrategySpec,
  entryRangeHalfWidth: number | undefined,
  entryRangeBounds: { readonly lowerBinId: number; readonly upperBinId: number } | undefined,
  entryDipOffsetBins: number | undefined,
  entrySingleSidedSide: EntrySingleSidedSide | undefined,
  signalTimestamp: number | undefined,
  signalSnapshotId: number | undefined,
  preparation: EntryPreparationOutcome | null,
  entryOperation: ExecutionOperationRecord | null,
): Effect.Effect<DecisionExecutionResult, never> {
  // oxlint-disable-next-line complexity -- live entry orchestration stays in one effect.
  return Effect.gen(function* () {
    const positionSizeUsd = decision.positionSizeUsd ?? 0;
    const entryPlan = resolveLiveEntryPlan(
      decision,
      entryStrategySpec,
      entryRangeBounds,
      entryDipOffsetBins,
      entrySingleSidedSide,
    );
    const recommended = resolveEntryRangeForExecution(
      deps.strategy,
      entryPlan.rangeBounds,
      pool.activeBinId,
      pool.binStep,
      entryRangeHalfWidth,
      entryPlan.dipOffsetBins,
    );
    const plannedBounds = yield* failOpenPromise(
      "live-entry.planned-funded-bounds",
      () =>
        resolvePlannedEntryBounds({
          lowerBinId: recommended.lowerBinId,
          upperBinId: recommended.upperBinId,
          activeBinId: pool.activeBinId,
          entrySingleSidedSide: entryPlan.singleSidedSide,
          poolAddress: decision.poolAddress,
        }),
      () => ({
        ok: false as const,
        error: "[entry-range-guard] Blood funded_bounds unavailable",
      }),
    );
    if (!plannedBounds.ok) {
      logger.error(plannedBounds.error, { pool: decision.poolAddress });
      if (deps.autonomous && entryOperation) {
        yield* failPlannedEntryOp(deps.db, entryOperation, plannedBounds.error);
      }
      return { executed: false, error: plannedBounds.error };
    }
    const contextForPubKey = (positionPubKey: string) =>
      pendingEnterContextForUnresolved({
        unresolved: { signature: null, positionPubKey },
        decision,
        pool,
        lowerBinId: plannedBounds.lowerBinId,
        upperBinId: plannedBounds.upperBinId,
        entryDipOffsetBins: entryPlan.dipOffsetBins,
        launchRunner: deps.launchRunner === true,
        entrySolPriceUsd: solPriceOrNull(liveCycleSolPriceUsd(deps)),
        entryStrategySpec: entryPlan.strategySpec,
        signalTimestamp,
        signalSnapshotId,
      });
    // Write the pending-ENTER intent durably BEFORE the entry broadcast: a
    // crash after the on-chain entry confirms but before savePosition must
    // still reconcile as our own position with its real basis.
    let intentPubKey: string | null = null;
    const onPositionIntent = (positionPubKey: string) =>
      Effect.gen(function* () {
        intentPubKey = positionPubKey;
        const context = contextForPubKey(positionPubKey);
        if (context !== null) yield* requirePendingEnterContextPersisted(deps.db, context);
      });
    const enterResult = yield* enterPositionAttempt(
      deps.adapter,
      decision.poolAddress,
      plannedBounds.lowerBinId,
      plannedBounds.upperBinId,
      positionSizeUsd,
      entryPlan.strategySpec,
      entryPlan.singleSidedSide,
      onPositionIntent,
    );
    if (!enterResult.result) {
      if (enterResult.unresolved === null && intentPubKey !== null) {
        // Definite pre-broadcast failure: the intent never corresponds to an
        // on-chain position, so do not leave it for reconcile.
        yield* clearPendingEnterContext(deps.db, intentPubKey);
      }
      // Only a known position identity can be matched by reconcile later.
      const pendingEnterContext = pendingEnterContextForUnresolved({
        unresolved: enterResult.unresolved,
        decision,
        pool,
        lowerBinId: plannedBounds.lowerBinId,
        upperBinId: plannedBounds.upperBinId,
        entryDipOffsetBins: entryPlan.dipOffsetBins,
        launchRunner: deps.launchRunner === true,
        entrySolPriceUsd: solPriceOrNull(liveCycleSolPriceUsd(deps)),
        entryStrategySpec: entryPlan.strategySpec,
        signalTimestamp,
        signalSnapshotId,
      });
      return yield* resolveEnterFailureOutcome(
        deps,
        decision,
        preparation,
        entryOperation,
        enterResult,
        pendingEnterContext,
      );
    }
    // SAFETY: the `!enterResult.result` early return above narrows the result
    // to the executed position payload for this branch.
    const executedResult = enterResult.result as NonNullable<typeof enterResult.result>;
    const executedBounds = yield* failOpenPromise(
      "live-entry.executed-funded-bounds",
      () =>
        resolveExecutedEntryBounds({
          result: executedResult,
          plannedLowerBinId: plannedBounds.lowerBinId,
          plannedUpperBinId: plannedBounds.upperBinId,
          activeBinId: pool.activeBinId,
          entrySingleSidedSide: entryPlan.singleSidedSide,
          poolAddress: decision.poolAddress,
        }),
      () => ({
        ok: false as const,
        error: "[entry-range-guard] Blood funded_bounds unavailable",
      }),
    );
    if (!executedBounds.ok) {
      logger.error(executedBounds.error, {
        pool: decision.poolAddress,
        position: enterResult.result.positionPubKey,
      });
      if (entryOperation) {
        // The on-chain position exists: record it as submitted (never
        // failed, which would make it look abandoned and eligible for
        // cleanup) so the ledger carries the real signature.
        yield* deps.db
          .saveExecutionOperation({
            ...entryOperation,
            positionId: enterResult.result.positionPubKey,
            status: "submitted",
            txSignature: enterResult.result.txSignature,
            error: executedBounds.error,
            updatedAt: Date.now(),
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      deps.reconcileRequestedPools?.add(decision.poolAddress);
      return { executed: false, error: executedBounds.error };
    }
    return yield* finalizeLiveEnterPosition({
      deps,
      decision,
      pool,
      positionSizeUsd,
      entryStrategySpec: entryPlan.strategySpec,
      signalTimestamp,
      signalSnapshotId,
      preparation,
      entryOperation,
      result: enterResult.result,
      bounds: executedBounds,
    });
  });
}

/** Planned exit-operation ledger row (autonomous mode only). */
