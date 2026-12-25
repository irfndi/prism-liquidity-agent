/**
 * Harness proposal dispatch and engine status reporting: supervised-mode
 * approval holding, applied-proposal finalization, risk-denial recording, the
 * normal-lane ENTER sizing decision and the read-only status payload the HTTP
 * API and CLI consume.
 */

import { markProposalConsumed } from "../execution-helpers.js";
import { parseJsonMetadata } from "../paper-ledger.js";
import { resolvePrismApiBaseUrl, resolvePrismCredentialsFile } from "../paths.js";
import { type DbApi, type MeteoraPoolStats } from "../services.js";
import {
  type SystemOneJudgments,
  type SystemOneQuestionSelectionOptions,
} from "../systemone-contract.js";
import {
  type SystemOneBudgetReservationNotice,
  type SystemOneConfigLike,
} from "../systemone-service.js";
import {
  ActionType,
  AgentDecision,
  AgentProposalMode,
  PoolMetrics,
  PoolState,
  RebalanceParams,
  TokenCandidateRecord,
} from "../types.js";
import { logger, statusLogger } from "./cycle-support.js";
import { fetchSystemOneVerdict } from "./systemone-runtime.js";
import {
  applyAdvisorySizeMicro,
  NO_ADVISORY_PLUGINS,
  runAdvisoryPlugins,
  type AdvisoryPlugin,
} from "./advisory-plugin.js";
import { systemOneStressAdvisoryPlugin } from "./systemone-advisory.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  quantizeMicroUsd,
} from "./quantized-pool-context.js";
import { microUsdToUsd } from "../fixed-usd.js";
import { Effect } from "effect";
import { existsSync, readFileSync } from "fs";
import { isSecureEndpointUrl } from "../endpoint-url.js";
import { sendHeartbeatPing, type HeartbeatMode } from "../heartbeat.js";

/** Eligible autonomous candidate id for a pool (entered or eligible). */
export function findEligibleAutonomousCandidateId(
  candidates: ReadonlyMap<string, TokenCandidateRecord>,
  poolAddress: string,
): string | undefined {
  return [...candidates.values()].find(
    (candidate) =>
      candidate.poolAddress === poolAddress &&
      (candidate.state === "eligible" || candidate.state === "entered"),
  )?.id;
}

/**
 * Read the Prism Cloud API key from the on-disk credentials file. Returns null
 * when the user has not registered — a normal condition, not an error, so status
 * reporting simply no-ops.
 */
const readEngineStatusApiKey = (configuredCredentialsFile?: string): Effect.Effect<string | null> =>
  Effect.try({
    try: () => {
      const credentialsFile = resolvePrismCredentialsFile(configuredCredentialsFile);
      if (!existsSync(credentialsFile)) return null;
      const parsed = parseJsonMetadata(readFileSync(credentialsFile, "utf-8"));
      return Object.prototype.toString.call(parsed) === "[object Object]" &&
        // SAFETY: the tag check above proves a plain object; the API key tag is checked next.
        Object.prototype.toString.call((parsed as { apiKey?: unknown }).apiKey) ===
          "[object String]"
        ? // SAFETY: the string tag check above narrows the field to a string.
          (parsed as { apiKey: string }).apiKey
        : null;
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch(() => Effect.succeed(null)));

/**
 * Post the engine's current status to the Prism Cloud API so the Telegram bot's
 * /status command can serve real data. Runs fully inside the Effect boundary
 * (filesystem read + HTTP request) and never fails — a missing API key or a
 * transient network error is logged and swallowed so it can never block the scan
 * cycle or the shutdown path. Mirrors the fire-and-forget `reportFeeCollection`
 * reporting pattern in this file.
 */
export interface EngineStatusReportOptions {
  /** Layered config.prismApiUrl; undefined = process.env fallback. */
  readonly apiBaseUrl?: string | undefined;
  /** Layered config.prismCredentialsFile; undefined = env/default resolution. */
  readonly credentialsFile?: string | undefined;
  /** Paper/live mode stamped on the optional watchdog heartbeat. */
  readonly mode?: HeartbeatMode | undefined;
}

export function postEngineStatus(
  status: "running" | "stopped",
  positions: number,
  unrealizedPnlUsd: number,
  options?: EngineStatusReportOptions,
): Effect.Effect<boolean> {
  const TIMEOUT_MS = 5_000;
  // Opt-in dead-man's-switch heartbeat runs independently of registration and
  // PRISM_API_URL status reporting; fail-open and never affects the throttle.
  const heartbeat = Effect.tryPromise(() =>
    sendHeartbeatPing({
      env: process.env,
      status,
      mode: options?.mode,
    }),
  ).pipe(
    Effect.catchCause(() => Effect.succeed(null)),
    Effect.asVoid,
  );
  const baseUrl = resolvePrismApiBaseUrl(options?.apiBaseUrl);
  if (baseUrl.length === 0) {
    return heartbeat.pipe(Effect.as(true));
  }
  if (!isSecureEndpointUrl(baseUrl)) {
    return heartbeat.pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          statusLogger.warn(
            "Refusing insecure PRISM_API_URL for engine status reporting — https required (http only for loopback); status not sent",
          ),
        ),
      ),
      Effect.as(false),
    );
  }
  return Effect.gen(function* () {
    yield* heartbeat;
    const apiKey = yield* readEngineStatusApiKey(options?.credentialsFile);
    // No credentials: nothing to send — counts as delivered for throttle
    // purposes (retrying every cycle ages nothing but also sends nothing).
    if (apiKey == null) return true;
    const response = yield* Effect.tryPromise(() =>
      fetch(`${baseUrl}/v1/agent-status/report`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ status, positions, pnl: unrealizedPnlUsd }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }),
    );
    if (!response.ok) {
      statusLogger.warn("Engine status report rejected", { status: response.status });
      return false;
    }
    return true;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        statusLogger.warn("Engine status report failed", { cause: String(cause) });
        return false;
      }),
    ),
  );
}

export function shouldHoldForSupervisedApproval(
  mode: AgentProposalMode,
  approvedProposalApplied: boolean,
  action: ActionType,
): boolean {
  // ENTER and REBALANCE deploy or reshape capital, so supervised mode requires
  // an approved proposal for them. HOLD is a no-op, and deterministic EXITs are
  // operator-configured safety actions (stop-loss / trailing stop) that the
  // engine keeps final authority over — gating them would delay loss-cutting
  // exits while the operator is offline.
  return (
    mode === "supervised" &&
    !approvedProposalApplied &&
    (action === "ENTER" || action === "REBALANCE")
  );
}

/** Owner contract for the normal-lane ENTER sizing inputs (halve gate). */
export interface NormalEnterSizeInput {
  readonly poolAddress: string;
  readonly pool: PoolState;
  readonly metrics: PoolMetrics;
  readonly volatilityStddev: number;
  readonly netDriftBins: number;
  readonly recentBinCount: number;
  readonly fullSizeUsd: number;
  readonly systemOneConsult: { readonly fromCache: boolean };
  readonly systemOneJudgments: SystemOneJudgments | null;
  /** False while the persisted budget ledger is unreadable (defer paid calls). */
  readonly paidConsultAllowed?: boolean | undefined;
  readonly paperTrading: boolean | undefined;
  readonly halveEnabled: boolean | undefined;
  readonly threshold: number;
  readonly systemOneConfig: SystemOneConfigLike;
  readonly datapiStats?:
    | Pick<
        MeteoraPoolStats,
        | "tokenXVerified"
        | "tokenYVerified"
        | "tokenXFreezeAuthorityDisabled"
        | "tokenYFreezeAuthorityDisabled"
      >
    | null
    | undefined;
  readonly oorState?: string | null | undefined;
  readonly rangeHalfWidthBins?: number | null | undefined;
  readonly cooldownActive?: boolean | undefined;
  readonly recentPoolLossStreak?: number | undefined;
  readonly exitImpactPct?: number | null | undefined;
  /** On-chain freeze authority observed for either leg (null/undefined = unknown). */
  readonly onChainFreezeEnabled?: boolean | null | undefined;
  /** Optional question selection scope; folded into the cache key. */
  readonly questionOptions?: SystemOneQuestionSelectionOptions | undefined;
  /** Durable budget-reservation sink for the fresh re-consult. */
  readonly reserveBudget?:
    | ((notice: SystemOneBudgetReservationNotice) => void | Promise<void>)
    | undefined;
  readonly releaseBudgetReservation?: ((requestId: string) => void | Promise<void>) | undefined;
  /** Halve floor (micro profiles); defaults to ENTRY_SIZE_FLOOR_USD. */
  readonly minSizeUsd?: number | undefined;
  /** Optional extra advisory plugins (default: none; systemone is built in). */
  readonly advisoryPlugins?: ReadonlyArray<AdvisoryPlugin> | undefined;
  readonly checkExpectedProfit: (sizeUsd: number) => Effect.Effect<boolean, never>;
}

/** Normal-lane ENTER sizing result: null = expected-profit blocked. */
export interface NormalEnterSize {
  readonly positionSizeUsd: number;
  readonly halved: boolean;
  readonly stress: number;
  readonly judgments: SystemOneJudgments | null;
  readonly consultedFresh: boolean;
  /** Failed fresh re-consult verdict (kept for persistence, never sized the entry). */
  readonly failedRefreshJudgments: SystemOneJudgments | null;
}

/** Normal-lane ENTER sizing: expected-profit on the FULL size (null = blocked),
 *  then the paper-only SystemOne stress halve. Fresh re-consult ONLY when
 *  paperTrading === true && halveEnabled === true — pure shadow mode and live
 *  mode never spend an extra call. */
export function resolveNormalEnterSize(
  input: NormalEnterSizeInput,
): Effect.Effect<NormalEnterSize | null, never> {
  // oxlint-disable-next-line complexity -- expected-profit + cached/fresh re-consult + halve sequence.
  return Effect.gen(function* () {
    if (yield* input.checkExpectedProfit(input.fullSizeUsd)) return null;
    let halveJudgments = input.systemOneJudgments;
    let consultedFresh = false;
    let failedRefreshJudgments: SystemOneJudgments | null = null;
    const reconsultAllowed =
      input.paidConsultAllowed !== false &&
      input.paperTrading === true &&
      input.halveEnabled === true &&
      input.systemOneConsult.fromCache &&
      input.systemOneJudgments !== null &&
      input.systemOneJudgments.ok;
    if (reconsultAllowed) {
      const fresh = yield* fetchSystemOneVerdict({
        poolAddress: input.poolAddress,
        pool: input.pool,
        metrics: input.metrics,
        volatilityStddev: input.volatilityStddev,
        netDriftBins: input.netDriftBins,
        recentBinCount: input.recentBinCount,
        systemOneConfig: input.systemOneConfig,
        datapiStats: input.datapiStats,
        oorState: input.oorState,
        rangeHalfWidthBins: input.rangeHalfWidthBins,
        cooldownActive: input.cooldownActive,
        recentPoolLossStreak: input.recentPoolLossStreak,
        exitImpactPct: input.exitImpactPct,
        onChainFreezeEnabled: input.onChainFreezeEnabled,
        questionOptions: input.questionOptions,
        refreshCachePolicy: "preserve-success",
        reserveBudget: input.reserveBudget,
        releaseBudgetReservation: input.releaseBudgetReservation,
      });
      if (fresh !== null) {
        if (fresh.ok) {
          halveJudgments = fresh;
          consultedFresh = true;
        } else {
          failedRefreshJudgments = fresh;
        }
      }
    }
    // Optional advisory seam: systemone stress-halve is an AdvisoryPlugin
    // (default-off), never a core decision field (#889 Slice 1).
    const advisoryContext = buildQuantizedPoolContext({
      pool: buildQuantizedPoolFacts({
        poolAddress: input.poolAddress,
        pool: input.pool,
        metrics: input.metrics,
        netDriftBins: input.netDriftBins,
      }),
      account: buildQuantizedAccountFacts(
        { portfolioValueUsd: input.fullSizeUsd, proposedSizeUsd: input.fullSizeUsd },
        input.poolAddress,
      ),
      policy: buildQuantizedDecisionPolicy({}),
    });
    const fullSizeMicro = quantizeMicroUsd(input.fullSizeUsd);
    const advisoryVerdicts = runAdvisoryPlugins(
      [
        systemOneStressAdvisoryPlugin({
          paperTrading: input.paperTrading,
          halveEnabled: input.halveEnabled,
          threshold: input.threshold,
          minSizeUsd: input.minSizeUsd,
          judgments: halveJudgments,
        }),
        ...(input.advisoryPlugins ?? NO_ADVISORY_PLUGINS),
      ],
      { context: advisoryContext, sizeMicro: fullSizeMicro },
    );
    const adjustedSizeMicro = applyAdvisorySizeMicro(fullSizeMicro, advisoryVerdicts);
    const halved = advisoryVerdicts.length > 0;
    const positionSizeUsd =
      halved && adjustedSizeMicro !== null ? microUsdToUsd(adjustedSizeMicro) : input.fullSizeUsd;
    return {
      positionSizeUsd,
      halved,
      stress: halveJudgments?.regimeStressNoul ?? 0,
      judgments: halveJudgments,
      consultedFresh,
      failedRefreshJudgments,
    };
  });
}

// Consume an applied queued proposal only once its outcome is final: after
// successful execution, when the applied decision is a non-executing HOLD, or
// when a live ENTER was SUBMITTED but its landing is unresolved (pending
// verification). A pending ENTER may already exist on-chain, so leaving it
// queued would let the next cycle re-enter and duplicate the position — the
// reconcile pass owns the outcome from here. Only a DEFINITE failure retains
// the proposal for retry. Risk-engine denials are handled separately
// (reject + drop) before this runs.
//
// A consumed proposal must never REAPPEAR when the delete fails: a silent
// swallow leaves it `approved` and `resolveQueuedProposal` lists it again next
// cycle (a pending ENTER is not yet in `trackedPositions`, so nothing else
// blocks the replay). Retry once, then reject the row as a non-replayable
// marker; when the status write ALSO fails the row is still `approved`, so a
// durable consumed marker is written as the last-resort non-replayable
// evidence. Only a definite execution failure retains the proposal for retry.
//
// When delete, reject AND the marker write all fail (or setMetadata is
// absent), consumption is NOT durable: the surviving approved row would read
// as not_consumed next cycle and dispatch a second ENTER/REBALANCE. That
// outcome FAILS this effect instead of returning normally, so callers escalate
// it (see finalizeAppliedProposalOrBlock) rather than treating the proposal as
// consumed. Returning success here was the replay gap: "a replay is possible"
// was only logged.
export const finalizeAppliedProposal = (
  db: Pick<DbApi, "deleteProposal"> &
    Partial<Pick<DbApi, "setProposalStatus"> & Pick<DbApi, "setMetadata">>,
  appliedQueuedProposalId: string | undefined,
  executed: boolean,
  action: ActionType,
  pendingVerification = false,
): Effect.Effect<void, Error> => {
  if (
    appliedQueuedProposalId === undefined ||
    !(executed || pendingVerification || action === "HOLD")
  ) {
    return Effect.void;
  }
  const proposalId = appliedQueuedProposalId;
  const rejectSurvivingRow = (): Effect.Effect<void, Error> =>
    Effect.gen(function* () {
      logger.warn("Applied proposal delete failed — marking it rejected so it cannot replay", {
        proposalId,
      });
      let rejected = false;
      if (db.setProposalStatus !== undefined) {
        rejected = yield* db.setProposalStatus(proposalId, "rejected", ["approved"]).pipe(
          Effect.map((changed) => changed === true),
          Effect.catch(() => Effect.succeed(false)),
        );
      }
      if (rejected) return;
      const marked = yield* markProposalConsumed(db, proposalId);
      if (!marked) {
        logger.warn(
          "Applied proposal row survived and no consumed marker could be written — consumption is not durable; failing closed so the proposal cannot be re-dispatched",
          { proposalId },
        );
        return yield* Effect.fail(
          new Error(
            `proposal ${proposalId} consumption could not be made durable (delete, reject and consumed-marker writes all failed)`,
          ),
        );
      }
      logger.warn(
        "Applied proposal row survived (delete + status write failed) — durable consumed marker written so it cannot replay",
        { proposalId },
      );
    });
  const consume = (attempt: number): Effect.Effect<void, Error> =>
    db
      .deleteProposal(proposalId)
      .pipe(Effect.catch(() => (attempt === 0 ? consume(1) : rejectSurvivingRow())));
  return consume(0);
};

/**
 * The set of applied proposals whose execution already dispatched but whose
 * consumption could not be made durable. Lazily created so runtimes built
 * without the startup initializer still fail closed instead of dereferencing
 * an absent set.
 */
export function unconsumedBlockedProposalSet(rt: {
  unconsumedAppliedProposalIds?: Set<string> | undefined;
}): Set<string> {
  return (rt.unconsumedAppliedProposalIds ??= new Set<string>());
}

/**
 * Finalize an applied proposal for a scan-cycle call site. A durable failure
 * (finalizeAppliedProposal failing) does NOT abort the surrounding pool —
 * audit/post-execution bookkeeping still runs — but the proposal id is
 * recorded in the runtime blocked set. Resolvers consult that set before
 * dispatch and retry consumption instead of executing again, so an
 * unresolved ENTER/REBALANCE can never replay while its row/marker writes
 * keep failing. Definite execution failures are no-ops here (the proposal
 * stays queued for a normal retry, unblocked).
 */
export const finalizeAppliedProposalOrBlock = (
  db: Pick<DbApi, "deleteProposal"> &
    Partial<Pick<DbApi, "setProposalStatus"> & Pick<DbApi, "setMetadata">>,
  blockedProposalIds: Set<string>,
  appliedQueuedProposalId: string | undefined,
  executed: boolean,
  action: ActionType,
  pendingVerification = false,
): Effect.Effect<void, never> => {
  if (
    appliedQueuedProposalId === undefined ||
    !(executed || pendingVerification || action === "HOLD")
  ) {
    return Effect.void;
  }
  const proposalId = appliedQueuedProposalId;
  return finalizeAppliedProposal(db, proposalId, executed, action, pendingVerification).pipe(
    Effect.catch((err) =>
      Effect.sync(() => {
        blockedProposalIds.add(proposalId);
        logger.warn(
          "Applied proposal consumption failed — proposal blocked from re-dispatch until consumption retries succeed",
          {
            proposalId,
            error: err instanceof Error ? err.message : String(err),
          },
        );
      }),
    ),
  );
};

/**
 * Retry consumption for a blocked proposal (resolver path). Returns true only
 * when consumption became durable this attempt (row deleted/rejected or the
 * consumed marker written) and the id leaves the blocked set. A failed retry
 * keeps the id blocked. Resolvers must return null (never dispatch) for a
 * blocked proposal whether or not this attempt cleared it: the execution
 * already happened, so dispatching again would be a second execution.
 */
export const retryBlockedProposalConsumption = (
  db: Pick<DbApi, "deleteProposal"> &
    Partial<Pick<DbApi, "setProposalStatus"> & Pick<DbApi, "setMetadata">>,
  blockedProposalIds: Set<string>,
  proposalId: string,
  action: ActionType,
): Effect.Effect<boolean, never> => {
  if (!blockedProposalIds.has(proposalId)) return Effect.succeed(false);
  return finalizeAppliedProposal(db, proposalId, true, action, true).pipe(
    Effect.map(() => {
      blockedProposalIds.delete(proposalId);
      return true;
    }),
    Effect.catch(() => Effect.succeed(false)),
  );
};

/**
 * True when an applied proposal changes executable behavior vs the deterministic
 * decision. Pure echoes (preserve-original no-ops) should not arm proposal
 * backoff when risk later rejects the unchanged decision. When
 * confidenceThreshold is provided, a confidence nudge inside the epsilon that
 * crosses the gate still counts — it flips the risk outcome.
 */
export function decisionChangesExecutableBehavior(
  before: AgentDecision,
  after: AgentDecision,
  confidenceThreshold?: number,
): boolean {
  if (before.action !== after.action) return true;
  if (Math.abs(before.confidence - after.confidence) >= 0.005) return true;
  if (
    confidenceThreshold !== undefined &&
    before.confidence >= confidenceThreshold !== after.confidence >= confidenceThreshold
  ) {
    return true;
  }
  if (before.positionSizeUsd !== after.positionSizeUsd) return true;
  return !rebalanceParamsEquivalent(before.rebalanceParams, after.rebalanceParams);
}

/**
 * True when two rebalance param values are functionally equivalent.
 * Slippage is intentionally excluded (proposals hardcode 0, deterministic
 * decisions use 50, execution never reads it) — keep in sync with
 * rebalanceParamsEqual in risk-service.ts.
 */
function topUpEquivalent(a: RebalanceParams, b: RebalanceParams): boolean {
  if (a.topUp === undefined && b.topUp === undefined) return true;
  if (a.topUp === undefined || b.topUp === undefined) return false;
  return (
    a.topUp.amountXAtomic === b.topUp.amountXAtomic &&
    a.topUp.amountYAtomic === b.topUp.amountYAtomic
  );
}

const rebalanceParamsEquivalent = (
  a: RebalanceParams | undefined,
  b: RebalanceParams | undefined,
): boolean => {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return (
    a.newLowerBinId === b.newLowerBinId &&
    a.newUpperBinId === b.newUpperBinId &&
    a.allowOutsideActiveBin === b.allowOutsideActiveBin &&
    a.topUpUsd === b.topUpUsd &&
    a.launchScaleIn === b.launchScaleIn &&
    topUpEquivalent(a, b)
  );
};

/**
 * A risk denial after an applied proposal rejects the queued proposal so it
 * is not re-selected next cycle. Transient execution failures still retry
 * via finalizeAppliedProposal.
 */
export const recordAppliedProposalRiskDenial = (
  db: Pick<DbApi, "setProposalStatus">,
  appliedQueuedProposalId: string | undefined,
): Effect.Effect<void> =>
  appliedQueuedProposalId === undefined
    ? Effect.void
    : db
        .setProposalStatus(appliedQueuedProposalId, "rejected", ["approved"])
        .pipe(Effect.catch(() => Effect.void));

// ─── Position value estimation (fallback mark) ─────────────────
//
// The PRIMARY live mark is the real on-chain position value from the
// adapter (`getPositionValueUsd`: actual X/Y bin holdings priced at the
// token mints — captures genuine IL). This function is the FAIL-OPEN
// fallback used when the position account cannot be read, a leg is
// unpriceable, or the position is paper (no on-chain account). It is
// deliberately price-anchored (the HODL revaluation of the recorded entry
// legs) and NEVER the old bin-drift heuristic (`deposited ×
// (1 − 0.5 × driftPct)`), which fabricated 10-40% "drawdowns" from
// sub-1% price moves and fired the trailing stop every cycle. A fallback
// that cannot price simply returns the cost basis — a flat mark never
// invents a loss.

/**
 * True when the position carries finite entry legs against a positive live
 * price, so the HODL benchmark is computable (pre-v16 rows fail open to cost).
 */
