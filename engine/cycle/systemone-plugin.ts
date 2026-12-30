/**
 * System One advisory plugin (`#889`): owns the entire System One wiring on
 * the engine runtime — shadow consults, deferred batch queues, budget
 * reservation, verdict persistence/linkage, gate hydration and retention.
 *
 * Loaded ONLY through the dynamic import in `advisory-host.ts` when the
 * plugin is enabled; the default-off engine path never imports this module.
 */
import * as Effect from "effect/Effect";
import { feesMeasuredOf } from "../fee-known-replay.js";
import { microUsdToUsd } from "../fixed-usd.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  type SystemOneBudgetReservationNotice,
  type SystemOneConfigLike,
  resolveSystemOneTarget,
} from "../systemone-service.js";
import {
  type SystemOneJudgments,
  type SystemOneQuestionSelectionOptions,
  selectSystemOneQuestionsForPool,
} from "../systemone-contract.js";
import {
  shouldLogSystemOneFailure,
  systemOneCachedVerdictWithAge,
  systemOneStoreVerdicts,
} from "../systemone-gate.js";
import { SYSTEMONE_VERDICT_RETENTION_DAYS } from "../systemone-report.js";
import { consultSystemOneBatch, consultSystemOneJudgments } from "../systemone-service.js";
import { driftGateRejectedKernel } from "../blood-policy-kernels.js";
import { DEFAULT_MAX_NEGATIVE_DRIFT_BINS } from "../strategy-service.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  quantizeMicroUsd,
} from "./quantized-pool-context.js";
import {
  applyAdvisorySizeMicro,
  NO_ADVISORY_PLUGINS,
  runAdvisoryPlugins,
  type AdvisoryConsult,
  type AdvisoryPlugin,
} from "./advisory-plugin.js";
import type {
  AdvisoryHost,
  EnteredPositionLink,
  NormalEnterAdvisoryFacts,
  NormalEnterAdvisoryResult,
} from "./live-program-types.js";
import { systemOneStressAdvisoryPlugin } from "./systemone-advisory.js";
import { registerSystemOneObservedLabelsHook } from "../db/systemone-labels.js";
import { logger } from "./cycle-support.js";
import type { MeteoraPoolStats } from "../services.js";
import type { PoolMetrics, PoolState } from "../types.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { effectiveMaxOpenPositions } from "./runtime-capital.js";
import {
  buildSystemOneShadowHeuristic,
  buildSystemOneShadowState,
  createSystemOneBatchQueue,
  fetchSystemOneVerdict,
  hydrateSystemOneIfEnabled,
  logSystemOneShadowVerdict,
  persistSystemOneGateState,
  persistSystemOneVerdict,
  stampSystemOneVerdictConsumption,
  systemOneBreakerStateKeyForConfig,
  systemOneCacheKeyForPool,
  systemOneGateNeedsHydration,
  type SystemOneGateHydration,
  type PendingSystemOneConsult,
  systemOneShadowDisagrees,
  systemOneShadowSkipped,
  systemOneSizingConsumesFreshVerdicts,
  systemOneTargetReady,
} from "./systemone-runtime.js";

interface SystemOneConsult {
  readonly judgments: SystemOneJudgments | null;
  readonly fromCache: boolean;
  readonly cacheAgeMs: number | null;
  readonly verdictId: number | null;
}

interface SystemOneCachedConsultContext {
  readonly judgments: SystemOneJudgments;
  readonly cacheAgeMs: number | null;
  readonly cacheKey: string;
  readonly statsSource: string | null;
  readonly feesMeasured: boolean;
  readonly threshold: number;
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
export function resolveSystemOneNormalEnterSize(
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

/** Persistent advisory runtime state owned by the plugin host. */
interface SystemOnePluginState {
  hydration: SystemOneGateHydration;
  batchQueue: Map<string, PendingSystemOneConsult> | null;
  enteredPositions: Map<
    string,
    { readonly positionId: string; readonly ladderPairId: string | null }
  >;
  cachedConsults: Map<string, SystemOneCachedConsultContext>;
}

const stateByHost = new WeakMap<AdvisoryHost, SystemOnePluginState>();

/** Test seam: seed a cached consult context on a host (cache-hit ENTER path). */
export function seedSystemOneCachedConsult(
  host: AdvisoryHost,
  key: string,
  consult: SystemOneCachedConsultContext,
): void {
  stateByHost.get(host)?.cachedConsults.set(key, consult);
}

export function createSystemOneAdvisoryHost(): AdvisoryHost {
  // Owns the DB close-annotation wiring: registered only when the plugin loads.
  registerSystemOneObservedLabelsHook();
  const state: SystemOnePluginState = {
    hydration: { budgetHydrated: false, breakerRestored: false, verdictCacheHydrated: false },
    batchQueue: null,
    enteredPositions: new Map(),
    cachedConsults: new Map(),
  };
  const lastConsults = new WeakMap<LivePoolFrame, SystemOneConsult>();

  const reserveSystemOneBudget = (
    rt: LiveProgramRuntime,
    notice: SystemOneBudgetReservationNotice,
  ): Promise<void> => {
    const save = rt.db.saveSystemOneBudgetReservation;
    if (save === undefined) return Promise.resolve();
    // A failed write rejects so the service defers the paid call instead of
    // dispatching spend it cannot restore after a restart.
    return Effect.runPromise(save({ ...notice, loggedAt: Date.now() })).then(() => undefined);
  };
  const discardSystemOneBudgetReservation = (
    rt: LiveProgramRuntime,
    requestId: string,
  ): Promise<void> => {
    const drop = rt.db.deleteSystemOneBudgetReservation;
    if (drop === undefined) return Promise.resolve();
    // Let the service retry/report a failed cleanup; a refused call must not
    // silently survive as a billable reservation after restart.
    return Effect.runPromise(drop(requestId)).then(() => undefined);
  };
  const persistSystemOneGateStateIfReady = (rt: LiveProgramRuntime): Effect.Effect<void, never> =>
    state.hydration.breakerRestored
      ? persistSystemOneGateState(rt.db, systemOneBreakerStateKeyForConfig(rt.config))
      : Effect.void;
  const pruneReservationsIfSupported = (
    rt: LiveProgramRuntime,
    cutoffMs: number,
    retentionDays: number,
  ): Effect.Effect<void, never> => {
    const prune = rt.db.pruneSystemOneBudgetReservations;
    if (prune === undefined) return Effect.void;
    return prune(cutoffMs).pipe(
      Effect.tap((pruned) =>
        pruned > 0
          ? Effect.sync(() =>
              logger.info("[systemone-retention] Pruned old System One budget reservations", {
                pruned,
                retentionDays,
              }),
            )
          : Effect.void,
      ),
      Effect.catch(() => Effect.void),
    );
  };

  // On-chain freeze authority closure for the shadow-consult state projection.
  function resolveOnChainFreezeEnabled(
    rt: LiveProgramRuntime,
    frame: LivePoolFrame,
  ): Effect.Effect<boolean | null, never> {
    return Effect.gen(function* () {
      const [resultX, resultY] = yield* Effect.all(
        [
          Effect.result(rt.adapter.getMintAuthorities(frame.pool.tokenX)),
          Effect.result(rt.adapter.getMintAuthorities(frame.pool.tokenY)),
        ],
        { concurrency: 2 },
      );
      if (resultX._tag === "Success" && resultX.success.freezeAuthority != null) return true;
      if (resultY._tag === "Success" && resultY.success.freezeAuthority != null) return true;
      return resultX._tag === "Success" && resultY._tag === "Success" ? false : null;
    });
  }

  function runShadowLog(
    rt: LiveProgramRuntime,
    frame: LivePoolFrame,
  ): Effect.Effect<AdvisoryConsult, never> {
    // oxlint-disable-next-line complexity -- guard/cache/fetch/persist/disagreement logging sequence.
    return Effect.gen(function* () {
      const target = resolveSystemOneTarget(rt.config);
      if (
        systemOneShadowSkipped({
          ready: target.ready,
          entryEligible: frame.entryEligible,
          poolExitFired: frame.poolExitFired,
          openPositionCount: rt.trackedPositions.size,
          maxOpenPositions: effectiveMaxOpenPositions(rt),
        })
      )
        return frame.advisory.idleConsult;
      frame.advisory.oorState =
        frame.poolPositions.length === 0
          ? null
          : frame.poolPositions.some(
                (p) =>
                  frame.pool.activeBinId < p.lowerBinId || frame.pool.activeBinId > p.upperBinId,
              )
            ? "out_of_range"
            : "in_range";
      const cooldown = yield* rt.db
        .getPoolCooldown(frame.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      frame.advisory.cooldownActive = cooldown !== null && cooldown.cooldownUntil > Date.now();
      frame.advisory.onChainFreezeEnabled = yield* resolveOnChainFreezeEnabled(rt, frame);
      const shadowState = buildSystemOneShadowState({
        poolAddress: frame.poolAddress,
        pool: frame.pool,
        metrics: frame.metrics,
        volatilityStddev: frame.volatilityStddev,
        netDriftBins: frame.netDriftBins,
        recentBinCount: frame.recentBins.length,
        datapiStats: frame.datapiStats,
        oorState: frame.advisory.oorState,
        rangeHalfWidthBins: frame.rangeHalfWidth,
        cooldownActive: frame.advisory.cooldownActive,
        recentPoolLossStreak: frame.advisory.lossStreak ?? undefined,
        exitImpactPct: null,
        onChainFreezeEnabled: frame.advisory.onChainFreezeEnabled,
      });
      const questionIds = selectSystemOneQuestionsForPool(shadowState);
      const cacheKey = systemOneCacheKeyForPool({
        config: rt.config,
        pool: frame.pool,
        metrics: frame.metrics,
        netDriftBins: frame.netDriftBins,
        volatilityStddev: frame.volatilityStddev,
        oorState: frame.advisory.oorState,
        questionIds,
      });
      frame.advisory.cacheKey = cacheKey;
      const cached = systemOneCachedVerdictWithAge(
        cacheKey,
        Date.now(),
        rt.config.systemOneCacheTtlMs ?? 45 * 60_000,
        undefined,
        rt.config.systemOneSharedCachePath,
      );
      if (cached !== null) {
        state.cachedConsults.set(`${frame.cycleId}:${frame.poolAddress}`, {
          judgments: cached.judgments,
          cacheAgeMs: cached.ageMs,
          cacheKey,
          statsSource: frame.pool.statsSource ?? null,
          feesMeasured: feesMeasuredOf(frame.metrics),
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
        });
        const consult: SystemOneConsult = {
          judgments: cached.judgments,
          fromCache: true,
          cacheAgeMs: cached.ageMs,
          verdictId: null,
        };
        lastConsults.set(frame, consult);
        return consult;
      }
      if (
        systemOneGateNeedsHydration(state.hydration, systemOneBreakerStateKeyForConfig(rt.config))
      ) {
        return frame.advisory.idleConsult;
      }
      const driftReject = yield* Effect.tryPromise(() =>
        driftGateRejectedKernel(
          frame.netDriftBins,
          rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
          { pool: frame.poolAddress },
        ),
      ).pipe(Effect.catch(() => Effect.succeed(true)));
      const heuristic = yield* failOpenPromise(
        "cycle.systemone-shadow-heuristic-blood",
        () =>
          buildSystemOneShadowHeuristic({
            entryStrategyType: rt.config.entryStrategyType,
            volatilityStddev: frame.volatilityStddev,
            volatilityExitStddev: rt.config.volatilityExitStddev,
            volatilityExitPriceBps: rt.config.volatilityExitPriceBps,
            binStep: frame.pool.binStep,
            netDriftBins: frame.netDriftBins,
            driftReject,
          }),
        () => ({ deposit: "spot" as const, driftReject }),
      );
      if (state.batchQueue !== null) {
        state.batchQueue.set(cacheKey, {
          poolAddress: frame.poolAddress,
          cacheKey,
          state: shadowState,
          heuristic,
          metrics: {
            feeIlRatio: frame.metrics.feeIlRatio,
            volumeAuthenticity: frame.metrics.volumeAuthenticity,
            binUtilization: frame.metrics.binUtilization,
          },
          statsSource: frame.pool.statsSource ?? null,
          feesMeasured: feesMeasuredOf(frame.metrics),
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
        });
        return frame.advisory.idleConsult;
      }
      const judgments = yield* fetchSystemOneVerdict({
        poolAddress: frame.poolAddress,
        pool: frame.pool,
        metrics: frame.metrics,
        volatilityStddev: frame.volatilityStddev,
        netDriftBins: frame.netDriftBins,
        recentBinCount: frame.recentBins.length,
        systemOneConfig: rt.config,
        datapiStats: frame.datapiStats,
        oorState: frame.advisory.oorState,
        rangeHalfWidthBins: frame.rangeHalfWidth,
        cooldownActive: frame.advisory.cooldownActive,
        recentPoolLossStreak: frame.advisory.lossStreak ?? undefined,
        exitImpactPct: null,
        onChainFreezeEnabled: frame.advisory.onChainFreezeEnabled,
        reserveBudget: (notice) => reserveSystemOneBudget(rt, notice),
        releaseBudgetReservation: (requestId) => discardSystemOneBudgetReservation(rt, requestId),
      });
      yield* persistSystemOneGateStateIfReady(rt);
      if (judgments === null) return frame.advisory.idleConsult;
      const verdictId = yield* persistSystemOneVerdict(
        {
          db: rt.db,
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          statsSource: frame.pool.statsSource ?? null,
          feesMeasured: feesMeasuredOf(frame.metrics),
          fromCache: false,
          cacheAgeMs: null,
          judgments,
          halveApplied: false,
          threshold: rt.config.systemOneStressHalveThreshold ?? 0.35,
          cacheKey,
        },
        rt.config,
      );
      const consult: SystemOneConsult = {
        judgments,
        fromCache: false,
        cacheAgeMs: null,
        verdictId,
      };
      lastConsults.set(frame, consult);
      if (!judgments.ok) return consult;
      const disagrees = systemOneShadowDisagrees(judgments, heuristic);
      logSystemOneShadowVerdict(frame.poolAddress, judgments, heuristic, frame.metrics, disagrees);
      if (!disagrees) return consult;
      yield* rt.memory
        .upsert({
          category: "pattern",
          content: `SystemOne shadow disagree ${frame.poolAddress}: systemOne-deposit=${judgments.depositPick} heuristic-deposit=${heuristic.deposit} toxic=${judgments.toxicFlowNoul} stress=${judgments.regimeStressNoul}`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return consult;
    });
  }

  function resolveNormalEnter(
    rt: LiveProgramRuntime,
    frame: LivePoolFrame,
    facts: NormalEnterAdvisoryFacts,
  ): Effect.Effect<NormalEnterAdvisoryResult | null, never> {
    // oxlint-disable-next-line complexity -- expected-profit + fresh re-consult + verdict persistence.
    return Effect.gen(function* () {
      const consult: SystemOneConsult = lastConsults.get(frame) ?? {
        judgments: null,
        fromCache: false,
        cacheAgeMs: null,
        verdictId: null,
      };
      const threshold = rt.config.systemOneStressHalveThreshold ?? 0.35;
      const enterSize = yield* resolveSystemOneNormalEnterSize({
        poolAddress: frame.poolAddress,
        pool: frame.pool,
        metrics: frame.metrics,
        volatilityStddev: frame.volatilityStddev,
        netDriftBins: frame.netDriftBins,
        recentBinCount: frame.recentBins.length,
        fullSizeUsd: facts.fullSizeUsd,
        systemOneConsult: consult,
        systemOneJudgments: consult.judgments,
        paidConsultAllowed: !systemOneGateNeedsHydration(
          state.hydration,
          systemOneBreakerStateKeyForConfig(rt.config),
        ),
        paperTrading: rt.config.paperTrading,
        halveEnabled: rt.config.systemOneStressHalveEnabled,
        threshold,
        systemOneConfig: rt.config,
        datapiStats: frame.datapiStats,
        oorState: frame.advisory.oorState,
        rangeHalfWidthBins: frame.rangeHalfWidth,
        cooldownActive: frame.advisory.cooldownActive,
        recentPoolLossStreak: frame.advisory.lossStreak ?? undefined,
        exitImpactPct: null,
        onChainFreezeEnabled: frame.advisory.onChainFreezeEnabled,
        reserveBudget: (notice) => reserveSystemOneBudget(rt, notice),
        releaseBudgetReservation: (requestId) => discardSystemOneBudgetReservation(rt, requestId),
        minSizeUsd: facts.minSizeUsd,
        checkExpectedProfit: facts.checkExpectedProfit,
      });
      // Only a path that actually attempted a consultation may write
      // breaker metadata; a cache-only sizing pass did no provider I/O.
      if (
        enterSize !== null &&
        (enterSize.consultedFresh || enterSize.failedRefreshJudgments !== null)
      ) {
        yield* persistSystemOneGateStateIfReady(rt);
      }
      if (enterSize === null) return null;
      const systemOneCacheKey = frame.advisory.cacheKey;
      if (enterSize.failedRefreshJudgments !== null) {
        yield* persistSystemOneVerdict(
          {
            db: rt.db,
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            statsSource: frame.pool.statsSource ?? null,
            feesMeasured: feesMeasuredOf(frame.metrics),
            fromCache: false,
            cacheAgeMs: null,
            judgments: enterSize.failedRefreshJudgments,
            halveApplied: false,
            threshold,
            cacheKey: systemOneCacheKey,
          },
          rt.config,
        );
      }
      let sizingVerdictId: number | null = null;
      if (enterSize.judgments !== null) {
        if (enterSize.consultedFresh) {
          sizingVerdictId = yield* persistSystemOneVerdict(
            {
              db: rt.db,
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              statsSource: frame.pool.statsSource ?? null,
              feesMeasured: feesMeasuredOf(frame.metrics),
              fromCache: false,
              cacheAgeMs: null,
              judgments: enterSize.judgments,
              halveApplied: enterSize.halved,
              threshold,
              cacheKey: systemOneCacheKey,
            },
            rt.config,
          );
        } else if (consult.fromCache) {
          sizingVerdictId = yield* persistSystemOneVerdict(
            {
              db: rt.db,
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              statsSource: frame.pool.statsSource ?? null,
              feesMeasured: feesMeasuredOf(frame.metrics),
              fromCache: true,
              cacheAgeMs: consult.cacheAgeMs,
              judgments: enterSize.judgments,
              halveApplied: enterSize.halved,
              threshold,
            },
            rt.config,
          );
        } else if (consult.verdictId !== null) {
          const consumed = yield* stampSystemOneVerdictConsumption({
            db: rt.db,
            verdictId: consult.verdictId,
            halveApplied: enterSize.halved,
            stressScore: enterSize.judgments?.regimeStressNoul ?? null,
            threshold,
          });
          // Link only a row whose consumption fields actually landed; an
          // unconfirmed update must not produce a linked row that reports
          // halve_applied=false. ENTER itself stays fail-open.
          sizingVerdictId = consumed ? consult.verdictId : null;
        }
      }
      frame.advisory.sizingVerdictIdForEnter = sizingVerdictId;
      return {
        positionSizeUsd: enterSize.positionSizeUsd,
        halved: enterSize.halved,
        stress: enterSize.stress,
      };
    });
  }

  function linkEnteredPosition(
    rt: LiveProgramRuntime,
    input: EnteredPositionLink,
  ): Effect.Effect<void, never> {
    const positionId = input.positionIds[0];
    if (positionId === undefined) return Effect.void;
    return Effect.gen(function* () {
      const linkByCyclePool = rt.db.linkSystemOneVerdictsByCyclePool;
      if (linkByCyclePool !== undefined) {
        const linkedId = yield* linkByCyclePool({
          cycleId: input.cycleId,
          poolAddress: input.poolAddress,
          positionId,
          ladderPairId: input.ladderPairId ?? null,
        }).pipe(Effect.catch(() => Effect.succeed(null)));
        if (linkedId !== null) return;
      }
      const cached = state.cachedConsults.get(`${input.cycleId}:${input.poolAddress}`);
      if (cached === undefined || !cached.judgments.ok) return;
      const verdictId = yield* persistSystemOneVerdict(
        {
          db: rt.db,
          cycleId: input.cycleId,
          poolAddress: input.poolAddress,
          statsSource: cached.statsSource,
          feesMeasured: cached.feesMeasured,
          fromCache: true,
          cacheAgeMs: cached.cacheAgeMs,
          judgments: cached.judgments,
          halveApplied: false,
          threshold: cached.threshold,
          cacheKey: cached.cacheKey,
        },
        rt.config,
      );
      if (verdictId === null || rt.db.linkSystemOneVerdictsToPosition === undefined) return;
      yield* rt.db
        .linkSystemOneVerdictsToPosition({
          verdictId,
          positionId,
          ladderPairId: input.ladderPairId ?? null,
        })
        .pipe(Effect.catch(() => Effect.void));
    });
  }

  function recordEnteredPosition(
    rt: LiveProgramRuntime,
    input: EnteredPositionLink,
  ): Effect.Effect<void, never> {
    const enteredPositionId = input.positionIds[0];
    if (enteredPositionId === undefined) return Effect.void;
    const ladderPairId = input.ladderPairId ?? null;
    state.enteredPositions.set(`${input.cycleId}:${input.poolAddress}`, {
      positionId: enteredPositionId,
      ladderPairId,
    });
    if (input.sizingVerdictId !== null) {
      if (rt.db.linkSystemOneVerdictsToPosition === undefined) return Effect.void;
      return rt.db
        .linkSystemOneVerdictsToPosition({
          verdictId: input.sizingVerdictId,
          positionId: enteredPositionId,
          ladderPairId,
        })
        .pipe(
          Effect.map(() => undefined),
          Effect.catch(() => Effect.void),
        );
    }
    return linkEnteredPosition(rt, input);
  }

  function logPendingFailure(
    item: PendingSystemOneConsult,
    judgments: SystemOneJudgments,
    outcome: { readonly provider: string; readonly model: string },
  ): void {
    if (judgments.ok || judgments.providerAttempted !== true) return;
    const failure = judgments.failure ?? "error";
    if (!shouldLogSystemOneFailure(`fresh:${item.poolAddress}:${failure}`)) return;
    logger.info("SystemOne shadow consult skipped/failed", {
      pool: item.poolAddress,
      provider: outcome.provider,
      model: outcome.model,
      failure,
    });
  }

  function persistAndLinkFlushedVerdict(
    rt: LiveProgramRuntime,
    input: {
      readonly cycleId: string;
      readonly item: PendingSystemOneConsult;
      readonly judgments: SystemOneJudgments;
    },
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const savedId = yield* persistSystemOneVerdict(
        {
          db: rt.db,
          cycleId: input.cycleId,
          poolAddress: input.item.poolAddress,
          statsSource: input.item.statsSource,
          feesMeasured: input.item.feesMeasured,
          fromCache: false,
          cacheAgeMs: null,
          judgments: input.judgments,
          halveApplied: false,
          threshold: input.item.threshold,
          cacheKey: input.item.cacheKey,
        },
        rt.config,
      );
      if (
        !input.judgments.ok ||
        savedId === null ||
        rt.db.linkSystemOneVerdictsToPosition === undefined
      ) {
        return;
      }
      const entered = state.enteredPositions.get(`${input.cycleId}:${input.item.poolAddress}`);
      if (entered === undefined) return;
      yield* rt.db
        .linkSystemOneVerdictsToPosition({
          verdictId: savedId,
          positionId: entered.positionId,
          ladderPairId: entered.ladderPairId,
        })
        .pipe(Effect.catch(() => Effect.void));
    });
  }

  function logFlushedSuccess(
    rt: LiveProgramRuntime,
    item: PendingSystemOneConsult,
    judgments: SystemOneJudgments,
  ): Effect.Effect<void, never> {
    if (!judgments.ok) return Effect.void;
    const disagrees = systemOneShadowDisagrees(judgments, item.heuristic);
    logSystemOneShadowVerdict(item.poolAddress, judgments, item.heuristic, item.metrics, disagrees);
    if (!disagrees) return Effect.void;
    return rt.memory
      .upsert({
        category: "pattern",
        content: `SystemOne shadow disagree ${item.poolAddress}: systemOne-deposit=${judgments.depositPick} heuristic-deposit=${item.heuristic.deposit} toxic=${judgments.toxicFlowNoul} stress=${judgments.regimeStressNoul}`,
        poolAddress: item.poolAddress,
      })
      .pipe(Effect.catch(() => Effect.void));
  }

  function flushBatch(rt: LiveProgramRuntime, cycleId: string): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const pending = state.batchQueue;
      state.batchQueue = null;
      if (pending === null || pending.size === 0) return;
      if (
        systemOneGateNeedsHydration(state.hydration, systemOneBreakerStateKeyForConfig(rt.config))
      ) {
        return;
      }
      const items = [...pending.values()];
      const target = resolveSystemOneTarget(rt.config);
      const outcome = yield* Effect.tryPromise(async () => {
        const consultOptions = {
          reserveBudget: (notice: SystemOneBudgetReservationNotice) =>
            reserveSystemOneBudget(rt, notice),
          releaseBudgetReservation: (requestId: string) =>
            discardSystemOneBudgetReservation(rt, requestId),
        };
        if (items.length === 1 && items[0] !== undefined) {
          const single = await consultSystemOneJudgments(
            items[0].state,
            {
              ...rt.config,
              systemOneEnabled: true,
            },
            consultOptions,
          );
          return { results: [single], provider: target.provider, model: target.model };
        }
        return consultSystemOneBatch(
          items.map((item) => item.state),
          { ...rt.config, systemOneEnabled: true },
          consultOptions,
        );
      }).pipe(Effect.catch(() => Effect.succeed(null)));
      if (outcome === null) return;
      // One shared-cache write for the whole flushed batch (coalesced).
      const flushedAtMs = Date.now();
      systemOneStoreVerdicts(
        items.flatMap((item, index) => {
          const judgments = outcome.results[index];
          return judgments === undefined
            ? []
            : [{ key: item.cacheKey, judgments, nowMs: flushedAtMs }];
        }),
        rt.config.systemOneSharedCachePath,
      );
      for (let index = 0; index < items.length; index++) {
        const item = items[index];
        const judgments = outcome.results[index];
        if (item === undefined || judgments === undefined) continue;
        logPendingFailure(item, judgments, outcome);
        yield* persistAndLinkFlushedVerdict(rt, { cycleId, item, judgments });
        yield* logFlushedSuccess(rt, item, judgments);
      }
      yield* persistSystemOneGateStateIfReady(rt);
    });
  }

  const host: AdvisoryHost = {
    id: "systemone",
    resetCycleState(_rt: LiveProgramRuntime): void {
      state.hydration = {
        budgetHydrated: false,
        breakerRestored: false,
        verdictCacheHydrated: false,
      };
      state.batchQueue = null;
      state.enteredPositions = new Map();
      state.cachedConsults = new Map();
    },
    clearCycleBookkeeping(_rt: LiveProgramRuntime): void {
      state.enteredPositions.clear();
      state.cachedConsults.clear();
    },
    hydrate(rt: LiveProgramRuntime): Effect.Effect<void, never> {
      return hydrateSystemOneIfEnabled(
        rt.db,
        state.hydration,
        systemOneTargetReady(rt.config),
        rt.config.systemOneCacheTtlMs ?? 45 * 60_000,
        systemOneBreakerStateKeyForConfig(rt.config),
      );
    },
    needsClosedLedger(rt: LiveProgramRuntime): boolean {
      return systemOneTargetReady(rt.config);
    },
    runShadowLog,
    beginScanCycle(rt: LiveProgramRuntime, poolCount: number): void {
      state.batchQueue = createSystemOneBatchQueue(
        poolCount,
        systemOneSizingConsumesFreshVerdicts(rt.config),
      );
    },
    flushBatch,
    resolveNormalEnter,
    recordEnteredPosition,
    pruneRetention(rt: LiveProgramRuntime, nowForPrune: number): Effect.Effect<void, never> {
      return Effect.gen(function* () {
        const pruneSystemOne = rt.db.pruneSystemOneVerdicts;
        if (pruneSystemOne === undefined) return;
        const systemOneRetentionDays = SYSTEMONE_VERDICT_RETENTION_DAYS;
        const systemOneCutoff = nowForPrune - systemOneRetentionDays * 86_400_000;
        const systemOnePruned = yield* pruneSystemOne(systemOneCutoff).pipe(
          Effect.catch(() => Effect.succeed(0)),
        );
        if (systemOnePruned > 0) {
          logger.info("[systemone-retention] Pruned old System One verdicts", {
            pruned: systemOnePruned,
            retentionDays: systemOneRetentionDays,
          });
        }
        yield* pruneReservationsIfSupported(rt, systemOneCutoff, systemOneRetentionDays);
      });
    },
  };
  stateByHost.set(host, state);
  return host;
}
