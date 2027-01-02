/**
 * Live execution contract: the dependency/pool shapes `executeLive` receives,
 * the autonomous context, operation/settlement record builders and the shared
 * SOL-price and attribution helpers the ENTER and EXIT paths both need.
 *
 * The dep shapes are declared here instead of derived from the executor
 * (`Parameters<typeof executeLive>`) so this stays a leaf: a derived alias
 * would put every executor module in one import cycle.
 */

import { feesMeasuredOf } from "../fee-known-replay.js";
import type { MarketStage } from "../market-stage.js";
import { PositionRecord } from "../db-service.js";
import type { HarvestGateConfig } from "./paper-economics.js";
import { type LiveCloseCostsParams } from "../fee-capture.js";
import { solPriceOrNull } from "../pnl.js";
import {
  type AdapterApi,
  type DbApi,
  type EntryPrepApi,
  type EntryPreparationOutcome,
  type MemoryApi,
  type RevenueConfigApi,
  type StrategyApi,
} from "../services.js";
import {
  ActionType,
  AutonomousTokenMode,
  ExecutionOperationRecord,
  hasMeasuredVolume,
  PoolMetrics,
  SettlementJobRecord,
  type EntrySingleSidedSide,
  type EntryStrategySpec,
} from "../types.js";
import { DAY_MS } from "./cycle-support.js";
import * as Effect from "effect/Effect";

export interface AutonomousExecutionContext {
  readonly mode: Exclude<AutonomousTokenMode, "off">;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly settlementMaxPendingMs: number;
  readonly settlementDustUsd: number;
}

export function operationRecord(input: {
  readonly context: AutonomousExecutionContext;
  readonly id: string;
  readonly candidateId: string | null;
  readonly positionId: string | null;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly operationType: ExecutionOperationRecord["operationType"];
  readonly status: ExecutionOperationRecord["status"];
  readonly amountAtomic: string | null;
  readonly txSignature: string | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}): ExecutionOperationRecord {
  return {
    id: input.id,
    walletAddress: input.context.walletAddress,
    agentInstanceId: input.context.agentInstanceId,
    candidateId: input.candidateId,
    positionId: input.positionId,
    poolAddress: input.poolAddress,
    tokenMint: input.tokenMint,
    operationType: input.operationType,
    status: input.status,
    amountAtomic: input.amountAtomic,
    txSignature: input.txSignature,
    error: input.error,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
  };
}

export function settlementJobsForReceipts(input: {
  readonly context: AutonomousExecutionContext;
  readonly positionId: string;
  readonly poolAddress: string;
  readonly receipts: EntryPreparationOutcome["receipts"];
  readonly now: number;
}): ReadonlyArray<SettlementJobRecord> {
  return input.receipts.map((receipt) => ({
    id: `rollback:${input.positionId}:${receipt.outputMint}:${receipt.acquiredAmountAtomic.toString()}`,
    walletAddress: input.context.walletAddress,
    agentInstanceId: input.context.agentInstanceId,
    positionId: input.positionId,
    poolAddress: input.poolAddress,
    tokenMint: receipt.outputMint,
    amountAtomic: receipt.acquiredAmountAtomic.toString(),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: input.now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: input.now + input.context.settlementMaxPendingMs,
    error: null,
    createdAt: input.now,
    updatedAt: input.now,
  }));
}

/**
 * Execute a live decision. `entryPrep` is only used for ENTER actions; callers
 * must still provide it because the function signature does not conditionally
 * expose the dependency.
 */
/** Live-execution dependency and pool shapes (mirrors executeLive's contract). */
export interface LiveExecDeps {
  adapter: AdapterApi;
  strategy: StrategyApi;
  db: DbApi;
  revenueConfigSvc: RevenueConfigApi;
  trackedPositions: Map<string, PositionRecord>;
  entryPrep: EntryPrepApi;
  /**
   * Dynamic SOL price (USD/SOL) for this cycle's live money paths that need
   * a SOL valuation (gas top-up sizing): callers pass the validated live
   * cycle price, or 0 when no dynamic price resolved — never a static
   * `SOL_PRICE_USD` config price. 0 fails those paths closed.
   */
  solPriceUsd: number;
  /**
   * Full validated live cycle SOL price (USD/SOL) for SOL-denominated
   * realized PnL: stamped as `entrySolPriceUsd` at ENTER and used as the
   * exit SOL price at close. Callers pass the per-cycle LIVE price as-is
   * (never a static config price).
   * Absent/invalid → SOL realized stays NULL; no static price is a
   * fallback for PnL denomination (issue #620).
   */
  cycleSolPriceUsd?: number;
  entryStrategySpec: EntryStrategySpec;
  entryRangeHalfWidth?: number;
  /**
   * Measured non-major-leg market cap (USD) for the pool being entered, stamped
   * once on the new position as `entry_mcap_usd` for the market-cap
   * thesis-break stop. Only read on ENTER; absent/null = unknown (legacy /
   * undatapi entries) and the stop fails open.
   */
  entryMcapUsd?: number | null | undefined;
  /** Explicit asymmetric bin bounds (support-range lane); overrides symmetric resolution. */
  entryRangeBounds?: { readonly lowerBinId: number; readonly upperBinId: number } | undefined;
  entryDipOffsetBins?: number;
  entrySingleSidedSide?: EntrySingleSidedSide | undefined;
  /** Runner-lane provenance from the dispatcher (launch/runner lane only). */
  launchRunner?: boolean;
  /** Market-stage classification recorded on the ENTER event metadata. */
  marketStage?: MarketStage | undefined;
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
  /** G4 economic harvest gate economics (executors have no AppConfig),
   *  resolved by the program from the validated config. One required group
   *  rather than three optional knobs: an executor can never fall back to its
   *  own opinion of the operator's thresholds, and a new gate knob does not
   *  re-open the seam. */
  harvestGate: HarvestGateConfig;
  /** Live close costs: exit-swap cost and per-claim tx cost. Required — resolved
   *  from the validated config so a live EXIT never silently prices a cost-free
   *  close into realized PnL, the rolling halt, and the per-pool kill switch. */
  runnerSwapCostPct: number;
  feeCaptureHarvestCostUsd: number;
  /** Rug detection: arm `token_rug_block` on a catastrophic realized loss.
   *  Required — the parser populates all three on AppConfig, and live EXIT
   *  forwards them verbatim (never a local ?? literal). */
  rugExitLossPct: number;
  rugTokenBlockMs: number;
  stablecoinMints: ReadonlySet<string>;
  /** Auto-learning dev-blocklist (opt-in default false): a confirmed rug
   *  quarantines the rugged leg's mint authority. ENTER-only. */
  devBlocklistAutoLearnEnabled?: boolean | undefined;
  devBlocklistTtlMs?: number | undefined;
  devBlocklistAllowlist?: ReadonlySet<string> | undefined;
}

export interface LiveExecPool {
  activeBinId: number;
  binStep: number;
  tokenXSymbol: string;
  tokenYSymbol: string;
  tokenX?: string;
  tokenY?: string;
  /** Quote-token (token Y) USD price (#325); absent/null = unknown. */
  tokenYPriceUsd?: number | null | undefined;
  currentPrice: number;
}

/** Live EXIT result data (adapter withdrawal + sweep accounting). */
export type LiveExitResultData = Effect.Success<ReturnType<AdapterApi["exitPosition"]>>;

/** SOL price for this cycle's live ENTER stamp / EXIT conversion: the
 *  validated full live cycle price when the caller supplied one, else null
 *  (unknown → SOL-denominated realized stays NULL). `deps.solPriceUsd`
 *  (the dynamic gas/top-up price) never denominates realized PnL (issue
 *  #620). */
export function liveCycleSolPriceUsd(deps: LiveExecDeps): number | null {
  return solPriceOrNull(deps.cycleSolPriceUsd);
}

/** Entry/exit SOL prices for a live close: entry from the position's ENTER
 *  stamp, exit from this cycle's SOL price resolution. */
export function liveExitSolPrices(deps: LiveExecDeps, pos: PositionRecord) {
  return {
    entrySolPriceUsd: pos.entrySolPriceUsd,
    exitSolPriceUsd: liveCycleSolPriceUsd(deps),
  };
}

/** Live close-cost inputs from the required execution knobs (resolved by the
 *  program from validated config — never re-defaulted to 0 inside the executor). */
export function liveCloseCostInput(deps: LiveExecDeps, pos: PositionRecord): LiveCloseCostsParams {
  return {
    positionSizeUsd: pos.depositedUsd,
    ageDays: Math.max(Date.now() - pos.timestamp, 0) / DAY_MS,
    swapCostPct: deps.runnerSwapCostPct,
    harvestCostUsd: deps.feeCaptureHarvestCostUsd,
    txCostUsd: deps.harvestGate.harvestTxCostUsdEst,
  };
}

/**
 * AX-PERF: persist the signal snapshot for ENTER decisions only. Outcome
 * labelling reaches a snapshot exclusively via an ENTER's
 * entrySignalSnapshotId (recordSignalOutcomeIfKnown at close), and
 * evolution trains on labelled outcomes — HOLD/REBALANCE/EXIT rows were
 * written every cycle and never read back. Non-ENTER resolves null (the
 * cancelled/held paths never consume an id).
 */
export function saveSignalSnapshotForDecision(
  db: DbApi,
  input: {
    readonly action: ActionType;
    readonly poolAddress: string;
    readonly timestamp: number;
    readonly metrics: PoolMetrics;
    readonly tvlUsd: number;
    readonly volatilityStddev: number;
    readonly binStep: number;
    readonly confidence: number;
    readonly positionMode: string | null;
  },
): Effect.Effect<number | null, never> {
  if (input.action !== "ENTER") return Effect.succeed(null);
  return db
    .saveSignalSnapshot({
      poolAddress: input.poolAddress,
      timestamp: input.timestamp,
      feeIlRatio: input.metrics.feeIlRatio,
      volumeAuthenticity: input.metrics.volumeAuthenticity,
      binUtilization: input.metrics.binUtilization,
      tvlUsd: input.tvlUsd,
      tvlVelocity: input.metrics.tvlVelocity,
      volatilityStddev: input.volatilityStddev,
      binStep: input.binStep,
      action: input.action,
      confidence: input.confidence,
      positionMode: input.positionMode,
      // Provenance known-flags (v34): evolution must not train on modeled
      // values — fee/IL known only when datapi-measured, volume when the
      // source is measured, bin util when stocked bins were observed.
      feeIlKnown: feesMeasuredOf(input.metrics),
      volumeAuthKnown: hasMeasuredVolume(input.metrics),
      binUtilKnown: input.metrics.binUtilizationKnown,
    })
    .pipe(Effect.catch(() => Effect.succeed(null)));
}

/** Validated attribution inputs: every leg present, chain attribution owns the EXIT. */
export interface LiveAttributionInputs {
  readonly autonomous: AutonomousExecutionContext;
  readonly pos: PositionRecord;
  readonly exitResultData: LiveExitResultData;
  readonly tokenX: string;
  readonly tokenY: string;
}

export function liveAttributionInputs(
  autonomous: AutonomousExecutionContext | null | undefined,
  pos: PositionRecord | undefined,
  exitResultData: LiveExitResultData | null,
  tokenX: string | undefined,
  tokenY: string | undefined,
): LiveAttributionInputs | null {
  if (
    autonomous == null ||
    pos === undefined ||
    exitResultData === null ||
    tokenX === undefined ||
    tokenY === undefined
  ) {
    return null;
  }
  return { autonomous, pos, exitResultData, tokenX, tokenY };
}
