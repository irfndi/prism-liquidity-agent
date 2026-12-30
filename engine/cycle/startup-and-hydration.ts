/**
 * Boot, hydration, recovery and shutdown wiring for the live engine.
 * Extracted move-only from engine/program.ts.
 */

import {
  applyEmptyReapBaselineCorrection,
  loadDailyBaselineSeedContributions,
  loadDailyEquityBaseline,
  persistDailyEquityBaseline,
} from "../autonomous-runtime.js";
import { setBoundedMap } from "../bounded-collections.js";
import {
  type CapitalFixedOverhead,
  type CapitalPolicy,
  deriveCapitalPolicy,
  openExposureUsd,
  resolvePolicyEntryCeilingUsd,
} from "../capital-policy.js";
import { PositionRecord } from "../db-service.js";
import { dynamicMinEntrySizeUsd, effectiveMinEntrySizeUsd } from "../entry-sizing.js";
import { laneMaxSizeUsdKernel, maxEntrySizeUsdKernel } from "../blood-ticket-cap-kernels.js";
import { SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS } from "../constants.js";
import { classifyMarketStage } from "../market-stage.js";
import { closeCostKnobsFromConfig } from "../close-costs.js";
import { resolveExpectedProfitHoldingDays } from "./paper-economics.js";
import {
  deriveExpectedProfitMinNetUsd,
  harvestGateFloorUsd,
  type DerivedNumber,
} from "../derived-money-path.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { errorReporter } from "../error-reporter.js";
import { interruptOrcaPaperRefreshLoop } from "../orca-paper-refresh-loop.js";
import { parseJsonMetadata } from "../paper-ledger.js";
import { tokenBlockRowBlocksEnter } from "../execution-helpers.js";
import { routeProbeNegativeTtlMs, routeProbePositiveTtlMs } from "../route-probe.js";
import {
  DEFAULT_COLD_START_IN_RANGE_PCT,
  DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
  estimateEmpiricalTimeInRange,
} from "../range-stats.js";
import { resolvePositionRealizedTimeInRangePrimary } from "../blood-range-stats-kernels.js";
import {
  SHUTDOWN_DRAIN_DEADLINE_MS,
  interruptEngineFibers,
  runGracefulShutdown,
} from "../shutdown-drain.js";
import { usdToSol } from "../sol-equity.js";
import { StalePositionReadTracker } from "../stale-position-read.js";
import { FallingKnifeHysteresisTracker } from "../falling-knife.js";
import { EquityPeakSpikeCorroborator } from "../pnl.js";
import { TremorTracker } from "../tremor-exit.js";
import { initialAgentPolicyFromConfig } from "../state-service.js";
import { EVOLVED_LANE_THRESHOLD_PREFIX, THRESHOLD_EVOLUTION_COUNT_KEY } from "../db/signals.js";
import {
  EvolvableThresholds,
  LANE_IDS,
  LaneId,
  LaneOutcomeRecord,
  clampEvolvedThresholds,
  computeSignalWeights,
  evolveThresholds,
  hydrateThresholds,
  laneIdOfMode,
  prospectiveLaneId,
  refreshConfigBackedThresholds,
  thresholdOverrideWarning,
  type ThresholdOverride,
} from "../strategy-service.js";
import { PoolState, SignalWeights } from "../types.js";
import { MAX_TRACKED_POOL_STATE, logger } from "./cycle-support.js";
import { loadPaperCashLedger } from "./paper-execution.js";
import {
  buildPositionSnapshots,
  cleanupLegacyPaperPositions,
  runPriceScaleBackfill,
} from "./pool-state-hydration.js";
import { reconcilePositions } from "./position-reconcile.js";
import { initPostCycleState } from "./post-cycle-state.js";
import { refreshDerivedMoney } from "./derived-money-audit.js";
import {
  baselineFigureOrNull,
  computeCycleUnrealizedPnl,
  isSolFundedEntryMode,
  resolveCandidateWallet,
} from "./program-policy.js";
import { postEngineStatus } from "./proposal-dispatch.js";
import { initScanUniverseState } from "./scan-universe.js";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { DailyBaselineSeedContributions } from "../autonomous-runtime.js";
import type { AppConfig } from "../config-service.js";
import type { EntryFailureBackoff } from "../entry-backoff.js";
import type { PositionRangeStats } from "../range-stats.js";
import type { LaneThresholdsRecord, SignalWeightsRecord } from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

/** Boot/hydration, daily-baseline state, shutdown wiring and threshold/signal-weight helpers extracted from program.ts. */

/** Micro-capital SOL-budget values resolved once from config (defaults = constants). */
function resolveMicroSolConfig(cfg: AppConfig) {
  return {
    minEntryLamports: BigInt(cfg.solMinEntryLamports ?? 180_000_000),
    gasReserveLamports: BigInt(cfg.solGasReserveLamports ?? 20_000_000),
    wrapBufferLamports: BigInt(cfg.solWrapBufferLamports ?? 50_000_000),
  };
}

const LAMPORTS_PER_SOL = 1_000_000_000;

/**
 * AX-CAP: measure the fixed per-entry overhead from the engine's own executor
 * budgets rather than a magic constant. Rent lock and wrap buffer are the
 * configured lamport reservations; the entry transaction buffer is the base +
 * priority fee allowance the live executor already requires. Every lamport
 * figure is priced at the cycle's validated SOL price — when no live price is
 * available the overhead is UNMEASURED and the policy refuses, rather than
 * pricing a zero overhead and admitting dust.
 */
function measureFixedEntryOverheadUsd(rt: LiveProgramRuntime): CapitalFixedOverhead {
  // Same price precedence as every other money path: a dynamic cycle price
  // first, and — in PAPER only — the explicit fixture. Live with no dynamic
  // price yields 0 and the components come back null, so the policy refuses
  // instead of pricing overhead the executor would not actually charge.
  const solPriceUsd = resolveCycleSolPriceUsd({
    paperTrading: rt.config.paperTrading,
    entrySolPriceUsd: rt.entrySolPriceUsd,
    liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
    paperFallbackSolPriceUsd: rt.config.solPriceUsd,
  });
  const toUsd = (lamports: number): number | null =>
    solPriceUsd !== null && Number.isFinite(solPriceUsd) && solPriceUsd > 0
      ? (lamports / LAMPORTS_PER_SOL) * solPriceUsd
      : null;
  return {
    rentUsd: toUsd(rt.config.paperRentLockLamports ?? 45_000_000),
    entryTxUsd: toUsd(Number(SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS)),
    wrapUsd: toUsd(rt.config.solWrapBufferLamports ?? 50_000_000),
    prepSlippagePct: rt.config.capitalPrepSlippagePct ?? 0.005,
  };
}

function deriveCycleCapitalPolicy(rt: LiveProgramRuntime, equityUsd: number): CapitalPolicy {
  return deriveCapitalPolicy({
    // The switch is passed SEPARATELY from the percentages: an enabled policy
    // with a missing or non-numeric percentage must refuse, not quietly fall
    // back to the static limits.
    enabled: rt.config.capitalPolicyEnabled === true,
    equityUsd,
    perPositionPct: rt.config.capitalPerPositionPct,
    deployedPct: rt.config.capitalDeployedPct,
    overhead: measureFixedEntryOverheadUsd(rt),
    overheadMultiple: rt.config.capitalOverheadMultiple,
    staticMinTicketUsd: Math.max(rt.entryFloorUsd(), rt.config.minEntrySizeUsd ?? 0),
    staticTicketCeilingUsd: rt.config.maxEntrySizeUsd,
    staticMaxPositions: rt.config.maxOpenPositions,
  });
}

type StartupHelpers = Pick<
  LiveProgramRuntime,
  | "entryFloorUsd"
  | "derivedMoney"
  | "derivedMoneySnapshot"
  | "refreshDerivedMoney"
  | "derivedHoldingDays"
  | "expectedProfitMinNetUsdFor"
  | "capitalPolicyFor"
  | "currentEquityUsd"
  | "capitalPolicyForCycle"
  | "effectiveMaxOpenPositions"
  | "capitalMinTicketUsd"
  | "minEntrySizeUsdFor"
  | "maxEntrySizeUsdFor"
  | "percentageEntryCeilingPctFor"
  | "launchPositionMaxSizeUsdFor"
  | "runnerMaxSizeUsdFor"
  | "handleShutdownSignal"
  | "onSigint"
  | "onSigterm"
  | "removeShutdownListeners"
  | "coldStartInRangePrior"
  | "resolveEmpiricalTimeInRangePct"
  | "resolvePositionRealizedTimeInRangePct"
  | "correctDailyBaselineForEmptyReap"
  | "recordExecutionOutcome"
  | "findBlockedToken"
  | "readRouteProbeCache"
  | "pruneRouteProbeCache"
  | "writeRouteProbeCache"
  | "pushBinHistory"
  | "todayIso"
  | "configThresholdsFrom"
  | "evolveLaneThresholds"
  | "evolveLaneSignalWeights"
  | "flushPendingDailyBaselineWrite"
  | "queueDailyBaselinePersist"
  | "buildDailySeedContributions"
  | "solBaselineAfterEmptyReapCorrection"
  | "laneIdOf"
  | "prospectiveLaneFor"
  | "refreshThresholdsAfterReload"
  | "thresholdsFor"
  | "readFiniteLaneNumber"
  | "parseLaneThresholdsJson"
  | "parseSignalWeightsJson"
>;

export function createStartupHelpers(rt: LiveProgramRuntime): StartupHelpers {
  // Read per call: a SIGHUP hot reload may change these at a cycle boundary.
  const entryFloorUsd = () => rt.config.entrySizeFloorUsd;
  // AX-DERIVE: the ENTER floor is one modeled round trip on the candidate
  // ticket (read live, like every other config accessor here), so a SIGHUP
  // reload moves it at the next call. Read per call, never memoized: the
  // derivation is a few multiplications.
  // AX-DERIVE: the cycle's derived money-path inputs and snapshot. Seeded here
  // so a read before the first refresh (startup, doctor, harnesses) sees the
  // static fallbacks rather than undefined; `refreshDerivedMoney` republishes
  // them with measurements at cycle start and when the SOL price lands.
  const staticGateFloorUsd = harvestGateFloorUsd({
    harvestMinNetUsd: rt.config.harvestMinNetUsd,
    harvestMaxCostPct: rt.config.harvestMaxCostPct,
    harvestTxCostUsdEst: rt.config.harvestTxCostUsdEst,
  });
  const derivedMoney = {
    costs: closeCostKnobsFromConfig(rt.config),
    gateFloorUsd: staticGateFloorUsd,
    holdingDays: 0,
  };
  const seedStatic = (value: number, reason: string): DerivedNumber => ({
    value,
    binding: "static-fallback",
    detail: `static ${value}`,
    reason,
  });
  const derivedMoneySnapshot = {
    claimInterval: seedStatic(
      rt.config.feeClaimIntervalMs,
      "not refreshed yet — the configured cadence stands",
    ),
    expectedProfitMinNet: seedStatic(
      rt.config.expectedProfitMinNetUsd ?? 0,
      "not refreshed yet — the configured allowance stands",
    ),
    rebalanceInterval: seedStatic(
      rt.config.minRebalanceIntervalMs,
      "not refreshed yet — the configured dwell stands",
    ),
    solMinEntry: seedStatic(rt.config.solMinEntryLamports ?? 0, "not refreshed yet"),
    solGasReserve: seedStatic(rt.config.solGasReserveLamports ?? 0, "not refreshed yet"),
  };
  const refreshDerivedMoneyHelper = () => refreshDerivedMoney(rt);
  // ONE holding-days identity: the ENTER gate and the audit row must price the
  // same window, so both call `resolveExpectedProfitHoldingDays`.
  const derivedHoldingDays = () => resolveExpectedProfitHoldingDays(rt.config);
  const expectedProfitMinNetUsdFor = (input: {
    readonly sizeUsd: number;
    readonly holdingDays: number;
  }) =>
    deriveExpectedProfitMinNetUsd({
      positionSizeUsd: input.sizeUsd,
      holdingDays: input.holdingDays,
      costs: closeCostKnobsFromConfig(rt.config),
      configuredUsd: rt.config.expectedProfitMinNetUsd ?? 0,
    });
  // AX-CAP: derived fresh on every call, deliberately NOT memoized. Equity
  // alone does not identify a policy — the measured overhead depends on the
  // cycle SOL price (populated after the first wallet reconcile) and a SIGHUP
  // hot reload can change any of the knobs at a cycle boundary. Caching on
  // equity pins an "overhead-unmeasured" refusal for the whole cycle after the
  // price lands, and pins stale tickets across a reload. The derivation is a
  // handful of arithmetic operations, so recomputing is the cheap correct
  // answer.
  const capitalPolicyFor = (equityUsd: number): CapitalPolicy =>
    deriveCycleCapitalPolicy(rt, equityUsd);
  /** Equity for the slot gates: cash ledger + open marks, exactly as the risk
   *  gates compute their portfolio value. */
  const currentEquityUsd = (): number =>
    (rt.config.paperTrading
      ? Math.max(rt.paperCashUsd, 0) + rt.paperRentLockedUsd
      : rt.lastWalletBalanceUsd) + openExposureUsd(rt.trackedPositions.values());
  const capitalPolicyForCycle = (): CapitalPolicy => rt.capitalPolicyFor(currentEquityUsd());
  const effectiveMaxOpenPositions = (): number =>
    rt.capitalPolicyForCycle().maxPositions ?? rt.config.maxOpenPositions;
  const capitalMinTicketUsd = (): number => rt.capitalPolicyForCycle().minTicketUsd ?? 0;
  // AX-X min ticket (0/absent = off): finalized sizes below this are skipped,
  // never raised. The static floor can be raised dynamically by a percentage
  // of current equity; the dust floor still wins. Effective floor also bounds
  // SOL-budget resizes below. AX-CAP raises it again to the measured-overhead
  // floor when the derived policy is live (a clamp: never lowers the floor).
  const minEntrySizeUsdFor = (equityUsd: number): number =>
    Math.max(
      effectiveMinEntrySizeUsd(
        rt.entryFloorUsd(),
        dynamicMinEntrySizeUsd({
          equityUsd,
          minEntrySizeUsd: rt.config.minEntrySizeUsd,
          minEntrySizePct: rt.config.minEntrySizePct,
        }),
      ),
      rt.capitalPolicyFor(equityUsd).minTicketUsd ?? 0,
    );
  // AX-CAP ticket ceiling: a DERIVED policy supplies the ticket itself (its
  // per-position percentage against its measured-overhead floor), because the
  // static percentage ceiling is a fixed fraction that falls below that floor on
  // a small book and then refuses every entry. Off/refused keeps the percentage
  // ceiling exactly as before.
  const maxEntrySizeUsdFor = async (equityUsd: number): Promise<number> =>
    resolvePolicyEntryCeilingUsd({
      policy: rt.capitalPolicyFor(equityUsd),
      percentageCeilingUsd: await maxEntrySizeUsdKernel({
        equityUsd,
        maxEntrySizeUsd: rt.config.maxEntrySizeUsd,
        maxEntrySizePct: rt.config.maxEntrySizePct,
      }),
    });
  // GLOBAL percentage ceiling: the un-derived growth control. A DERIVED policy
  // already owns per-position sizing — its `perPositionPct` IS that percentage
  // and its `minTicketUsd` is the measured-overhead floor — so re-applying the
  // static percentage afterwards re-imposed the exact contradiction the derived
  // ticket resolves: on a $127 book the shared execution tail clamped a $43.72
  // policy ticket down to 5 % of equity ($6.35) and the capital-policy gate then
  // refused that size as below its own floor, refusing every ENTER for the whole
  // arm (HOME-363: 0 entries in 22 minutes).
  const percentageEntryCeilingPctFor = (equityUsd: number): number | undefined =>
    rt.capitalPolicyFor(equityUsd).status === "derived" ? undefined : rt.config.maxEntrySizePct;
  // AX-CAP stage 2: lane ceilings get the same treatment as the ticket — a
  // fraction of equity where configured. They stay the operator's deliberate
  // choice of bet size, so the static dollar cap is the default and the
  // percentage only replaces it when set.
  //
  // Deliberately NOT clamped by the derived ticket here: every lane ENTER and
  // every scale-in top-up already passes the shared capital-policy gate, which
  // owns the ticket and the deployment headroom.
  const laneCeiling = (
    equityUsd: number,
    staticUsd: number | null | undefined,
    pct: number | null | undefined,
  ): Promise<number> => laneMaxSizeUsdKernel({ equityUsd, staticUsd, pct });
  // The `?? default` terms are the exact fallbacks each lane used at its own
  // call site before, kept here so an unset optional key still means "the
  // documented default" and never "a zero cap".
  const launchPositionMaxSizeUsdFor = (equityUsd: number): Promise<number> =>
    laneCeiling(
      equityUsd,
      rt.config.launchPositionMaxSizeUsd ?? 100,
      rt.config.launchPositionMaxSizePct,
    );
  const runnerMaxSizeUsdFor = (equityUsd: number): Promise<number> =>
    laneCeiling(
      equityUsd,
      rt.config.marketScanMintAuthorityRunnerMaxSizeUsd ?? 25,
      rt.config.marketScanMintAuthorityRunnerMaxSizePct,
    );
  const handleShutdownSignal = (signal: string): void => {
    rt.shutdownSignalCount += 1;
    if (rt.shutdownStarted) {
      logger.warn("Second shutdown signal — forcing immediate exit", {
        signal,
        signalCount: rt.shutdownSignalCount,
      });
      process.exit(1);
    }
    rt.shutdownStarted = true;
    rt.shuttingDown = true;
    logger.warn("Received shutdown signal — draining active cycle", {
      signal,
      deadlineMs: SHUTDOWN_DRAIN_DEADLINE_MS,
      cycleInFlight: rt.cycleInFlight,
    });
    Effect.runFork(
      runGracefulShutdown({
        signal,
        isCycleInFlight: () => rt.cycleInFlight,
        deadlineMs: SHUTDOWN_DRAIN_DEADLINE_MS,
        pollIntervalMs: 100,
        log: (message, data) => logger.warn(message, data ?? {}),
        // The startup wallet reconcile runs in its own fiber (tracked from
        // signal install): include it so a SIGTERM during RPC startup either
        // drains or is interrupted + joined before resources close.
        interruptScheduler: () =>
          interruptEngineFibers([
            rt.startupReconcileFiber,
            rt.initialCycleFiber,
            rt.schedulerFiber,
          ]),
        interruptOrca: () =>
          Effect.gen(function* () {
            yield* interruptOrcaPaperRefreshLoop(rt.raydiumPaperRefreshFiber);
            yield* interruptOrcaPaperRefreshLoop(rt.orcaPaperRefreshFiber);
            yield* interruptOrcaPaperRefreshLoop(rt.dlmmProPaperRefreshFiber);
            yield* interruptOrcaPaperRefreshLoop(rt.raydiumPaperRefreshTaskFiber);
            yield* interruptOrcaPaperRefreshLoop(rt.orcaPaperRefreshTaskFiber);
            yield* interruptOrcaPaperRefreshLoop(rt.dlmmProPaperRefreshTaskFiber);
          }),
        // Compute the status INSIDE the callback: the drain may have closed a
        // position after this handler was installed, so both the count and the
        // unrealized PnL must be read post-interrupt.
        postStoppedStatus: () =>
          Effect.sync(() => ({
            count: rt.trackedPositions.size,
            pnl: computeCycleUnrealizedPnl(rt.trackedPositions),
          })).pipe(
            Effect.flatMap(({ count, pnl: stoppedPnl }) =>
              postEngineStatus("stopped", count, stoppedPnl, {
                apiBaseUrl: rt.config.prismApiUrl,
                credentialsFile: rt.config.prismCredentialsFile,
                mode: rt.config.paperTrading ? "paper" : "live",
              }),
            ),
            Effect.timeout("4 seconds"),
            Effect.asVoid,
            Effect.catchCause(() => Effect.void),
          ),
        stopHttp: () => rt.httpStatusServer.stop().pipe(Effect.catch(() => Effect.void)),
        stopErrorReporter: () =>
          errorReporter.disposeEffect().pipe(
            Effect.timeout("2 seconds"),
            Effect.asVoid,
            Effect.catchCause(() => Effect.void),
          ),
        closeDb: () => (rt.db.closeCleanly !== undefined ? rt.db.closeCleanly() : Effect.void),
        exit: (code) => process.exit(code),
      }),
    );
  };
  const onSigint = (): void => rt.handleShutdownSignal("SIGINT");
  const onSigterm = (): void => rt.handleShutdownSignal("SIGTERM");
  const removeShutdownListeners = (): void => {
    process.off("SIGINT", rt.onSigint);
    process.off("SIGTERM", rt.onSigterm);
  };
  const coldStartInRangePrior = (): number => {
    const configured = rt.config.expectedProfitColdStartInRangePct;
    return configured !== undefined && Number.isFinite(configured)
      ? configured
      : DEFAULT_COLD_START_IN_RANGE_PCT;
  };
  const resolveEmpiricalTimeInRangePct = (
    activeBinSeries: ReadonlyArray<number>,
    halfWidthBins: number,
  ): number =>
    estimateEmpiricalTimeInRange({
      activeBinSeries,
      halfWidthBins,
      coldStartPrior: rt.coldStartInRangePrior(),
    }).timeInRangePct;
  const resolvePositionRealizedTimeInRangePct = async (
    positionId: string,
  ): Promise<number | null> => {
    const resolved = await resolvePositionRealizedTimeInRangePrimary(
      {
        scanIntervalMs: rt.config.scanIntervalMs,
        defaultFloorMs: DEFAULT_REALIZED_TIME_IN_RANGE_MIN_TRACKED_MS,
        overrideMs: rt.config.minYieldExitAgeMs,
      },
      rt.positionRangeStatsCache.get(positionId),
    );
    return resolved.fraction;
  };
  /** Retry the latest absolute baseline snapshot until metadata persistence succeeds. */
  function flushPendingDailyBaselineWrite(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const pending = rt.pendingDailyBaselineWrite;
      if (pending === null) return;
      const persisted = yield* persistDailyEquityBaseline(
        rt.db,
        rt.dailyBaselineScope,
        pending.baseline,
        pending.seedContributions,
      );
      if (persisted && rt.pendingDailyBaselineWrite === pending) {
        rt.pendingDailyBaselineWrite = null;
      }
    });
  }
  /** Queue the current in-memory baseline as the absolute write to persist/retry. */
  function queueDailyBaselinePersist(
    seedContributions: DailyBaselineSeedContributions | null,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      rt.pendingDailyBaselineWrite = {
        baseline: {
          day: rt.dailyBaselineDay,
          equityUsd: rt.dailyBaselineEquityUsd,
          equitySol: rt.dailyBaselineEquitySol,
          solPriceUsd: rt.dailyBaselineSolPriceUsd,
        },
        ...(seedContributions !== null ? { seedContributions } : undefined),
      };
      yield* rt.flushPendingDailyBaselineWrite();
    });
  }
  /** Per-position marks included in the currently seeded baseline equity. */
  function buildDailySeedContributions(day: string): DailyBaselineSeedContributions {
    const contributions: Record<string, number> = {};
    for (const pos of rt.trackedPositions.values()) {
      contributions[pos.positionId] =
        Number.isFinite(pos.currentValueUsd) && pos.currentValueUsd > 0 ? pos.currentValueUsd : 0;
    }
    return { day, contributions };
  }
  /**
   * SOL twin of the empty-reap baseline correction: the seeded USD
   * contribution converted at the seed-time SOL price is the position's SOL
   * baseline contribution. Returns the corrected SOL baseline, or null when
   * the SOL side is unknown / no correction applies.
   */
  function solBaselineAfterEmptyReapCorrection(input: {
    readonly seededContributionUsd: number | undefined;
    readonly reapDay: string;
    readonly positionTimestampMs: number;
  }): number | null {
    if (rt.dailyBaselineEquitySol === null || input.seededContributionUsd === undefined)
      return null;
    const solContribution = usdToSol(input.seededContributionUsd, rt.dailyBaselineSolPriceUsd);
    if (solContribution === null) return null;
    const correctedSol = applyEmptyReapBaselineCorrection({
      baselineDay: rt.dailyBaselineDay,
      baselineEquityUsd: rt.dailyBaselineEquitySol,
      reapDay: input.reapDay,
      reapMarkUsd: solContribution,
      isEmptyReap: true,
      positionTimestampMs: input.positionTimestampMs,
      seededContributionUsd: solContribution,
    });
    return correctedSol.adjusted ? correctedSol.equityUsd : null;
  }
  // Empty-reap baseline correction: subtract the position's SEED-TIME
  // contribution (persisted with the baseline) from today's baseline, once,
  // on the matching baseline day. The position's latest fallback mark can
  // change during the day, so subtracting it would over/under-correct the
  // baseline. Legacy baselines without a persisted contribution map fall back
  // to the previous mark + seed-instant timestamp guard. Metadata persistence
  // failures retain the absolute in-memory snapshot and retry later without
  // reapplying the subtraction.
  const correctDailyBaselineForEmptyReap = (input: {
    readonly markUsd: number;
    readonly positionTimestampMs: number;
    readonly positionId: string;
  }): Effect.Effect<void, never> =>
    Effect.gen(function* () {
      const reapDayStart = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
      const reapDay = new Date(reapDayStart).toISOString().slice(0, 10);
      if (reapDay !== rt.dailyBaselineDay) return;
      const seedState =
        rt.dailyBaselineSeedContributions !== null &&
        rt.dailyBaselineSeedContributions.day === rt.dailyBaselineDay
          ? rt.dailyBaselineSeedContributions
          : null;
      if (seedState !== null) {
        if (!Object.prototype.hasOwnProperty.call(seedState.contributions, input.positionId)) {
          return;
        }
        const seededContributionUsd = seedState.contributions[input.positionId];
        const nextContributions = { ...seedState.contributions };
        delete nextContributions[input.positionId];
        rt.dailyBaselineSeedContributions = {
          day: seedState.day,
          contributions: nextContributions,
        };
        const corrected = applyEmptyReapBaselineCorrection({
          baselineDay: rt.dailyBaselineDay,
          baselineEquityUsd: rt.dailyBaselineEquityUsd,
          reapDay,
          reapMarkUsd: input.markUsd,
          isEmptyReap: true,
          positionTimestampMs: input.positionTimestampMs,
          seededContributionUsd,
        });
        if (corrected.adjusted) rt.dailyBaselineEquityUsd = corrected.equityUsd;
        if (corrected.adjusted) {
          const nextSolBaseline = rt.solBaselineAfterEmptyReapCorrection({
            seededContributionUsd,
            reapDay,
            positionTimestampMs: input.positionTimestampMs,
          });
          if (nextSolBaseline !== null) rt.dailyBaselineEquitySol = nextSolBaseline;
        }
        yield* rt.queueDailyBaselinePersist(rt.dailyBaselineSeedContributions);
        return;
      }
      const corrected = applyEmptyReapBaselineCorrection({
        baselineDay: rt.dailyBaselineDay,
        baselineEquityUsd: rt.dailyBaselineEquityUsd,
        reapDay,
        reapMarkUsd: input.markUsd,
        isEmptyReap: true,
        positionTimestampMs: input.positionTimestampMs,
      });
      if (!corrected.adjusted) return;
      rt.dailyBaselineEquityUsd = corrected.equityUsd;
      yield* rt.queueDailyBaselinePersist(null);
    });
  const recordExecutionOutcome = (executed: boolean): void => {
    rt.consecutiveExecutionFailures = executed ? 0 : rt.consecutiveExecutionFailures + 1;
    if (!executed) rt.executionFailuresThisCycle++;
  };
  // Token-level breaker: a genuine live EXIT failure arms `token_block:<mint>`
  // and a catastrophic realized loss (rug/drain) arms `token_rug_block:<mint>`.
  // Every ENTER gate checks both legs against active blocks, so a broken exit
  // route or a drained token blocks new deployment into that TOKEN (any pool
  // holding it), not just into the pool that failed/rugged. Both keys store an
  // EXPIRY timestamp (now + window) so each block reason can carry its own
  // window (failure = tokenFailureBlockMs, rug = rugTokenBlockMs). Reads fail
  // open (null on error) — a broken read must never freeze entry; a set block
  // fails closed. Base legs (SOL + allowlisted stablecoins) are skipped on
  // READ as well as write: a stale/legacy token_block or token_rug_block row
  // on USDC/USDT/PYUSD/SOL (e.g. written under STABLECOIN_MINTS="" before the
  // operator restored defaults) must never freeze every pool holding it.
  const findBlockedToken = (pool: {
    readonly tokenX: string;
    readonly tokenY: string;
  }): Effect.Effect<{ mint: string; kind: "execution-failure" | "rug" } | null, never> =>
    Effect.gen(function* () {
      const now = Date.now();
      // One point-read query serves both legs' block + rug keys (same keys,
      // same freshness); legacy mocks fall back to per-key reads.
      const keys = [
        `token_block:${pool.tokenX}`,
        `token_rug_block:${pool.tokenX}`,
        `token_block:${pool.tokenY}`,
        `token_rug_block:${pool.tokenY}`,
      ];
      const many = rt.db.getMetadataMany;
      const batch =
        many === undefined
          ? null
          : yield* many.call(rt.db, keys).pipe(Effect.catch(() => Effect.succeed(null)));
      for (const mint of [pool.tokenX, pool.tokenY]) {
        const failureRaw =
          batch !== null
            ? (batch.get(`token_block:${mint}`) ?? null)
            : yield* rt.db
                .getMetadata(`token_block:${mint}`)
                .pipe(Effect.catch(() => Effect.succeed(null)));
        if (tokenBlockRowBlocksEnter(mint, failureRaw, now, rt.config.stablecoinMints)) {
          return { mint, kind: "execution-failure" };
        }
        const rugRaw =
          batch !== null
            ? (batch.get(`token_rug_block:${mint}`) ?? null)
            : yield* rt.db
                .getMetadata(`token_rug_block:${mint}`)
                .pipe(Effect.catch(() => Effect.succeed(null)));
        if (tokenBlockRowBlocksEnter(mint, rugRaw, now, rt.config.stablecoinMints)) {
          return { mint, kind: "rug" };
        }
      }
      return null;
    });
  const readRouteProbeCache = (key: string): boolean | null => {
    const entry = rt.routeProbeResults.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt > Date.now()) return entry.available;
    rt.routeProbeResults.delete(key);
    return null;
  };
  const pruneRouteProbeCache = (): void => {
    // Discovery keeps finding new mints; without a sweep, expired entries for
    // old mints would accumulate for the process lifetime.
    const now = Date.now();
    for (const [key, entry] of rt.routeProbeResults) {
      if (entry.expiresAt <= now) rt.routeProbeResults.delete(key);
    }
  };
  const writeRouteProbeCache = (key: string, available: boolean): void => {
    // Positive routes cache for the full scan TTL; negative results cache for
    // the shorter bounded negative TTL. Callers only write definitive verdicts
    // here — transient quote failures skip the cache so healthy mints recover
    // on the very next cycle.
    const ttlMs = available ? rt.routeProbeCacheTtlMs : rt.routeProbeNegativeTtlMs;
    setBoundedMap(rt.routeProbeResults, key, { available, expiresAt: Date.now() + ttlMs }, 5000);
  };
  const pushBinHistory = (poolAddress: string, activeBinId: number): void => {
    const now = Date.now();
    const arr = rt.binHistory.get(poolAddress) ?? [];
    // A long gap between successful pool-state reads (RPC 429 outage) must
    // not splice stale pre-outage bins into a fresh sigma window — reset the
    // ring so the next observation is a cold start instead of false volatility.
    const maxGapMs = Math.max(15 * 60_000, (rt.config.scanIntervalMs ?? 600_000) * 3);
    const lastPushAt = rt.binHistoryLastPushAt.get(poolAddress);
    if (lastPushAt !== undefined && now - lastPushAt > maxGapMs) arr.length = 0;
    arr.push(activeBinId);
    while (arr.length > rt.binHistoryCap) arr.shift();
    setBoundedMap(rt.binHistory, poolAddress, arr, MAX_TRACKED_POOL_STATE);
    setBoundedMap(rt.binHistoryLastPushAt, poolAddress, now, MAX_TRACKED_POOL_STATE);
  };
  const todayIso = (): string => new Date().toISOString().slice(0, 10);
  const configThresholdsFrom = (): EvolvableThresholds => ({
    minFeeIlRatio: rt.config.minFeeIlRatio,
    volumeAuthThreshold: rt.config.volumeAuthThreshold,
    minBinUtilization: rt.config.minBinUtilization,
  });
  // ─── Per-lane evolved thresholds + signal weights (AX-I, AX-L) ─────────
  // Outcomes carry the producing lane (signal_snapshots.position_mode);
  // each lane evolves its own thresholds/weights so launch-runner outcomes
  // cannot tighten the normal lane's gates (and vice versa). Consumed at
  // position-known sites (thresholdsFor) and at ENTER/pre-filter sites via
  // the prospective lane (branch precedence classifier). The hard fee/IL
  // ENTER floor stays on the static config minimum by design.
  function laneIdOf(mode: string | null | undefined): LaneId {
    return laneIdOfMode(mode);
  }
  function prospectiveLaneFor(
    poolAddress: string,
    hotLaneOwnsPool: boolean,
    isLaunchPool: boolean,
  ): LaneId {
    return prospectiveLaneId({
      hotLaneOwnsPool,
      isFallenAngel: rt.fallenAngelCandidatePools.has(poolAddress),
      isLaunch: isLaunchPool || rt.launchScanPools.has(poolAddress),
    });
  }
  /**
   * Rebase config-backed thresholds after a cycle-boundary config reload.
   * The screener reads `config` live, but these copies do not: without this a
   * reloaded VOLUME_AUTH_THRESHOLD/MIN_BIN_UTILIZATION would admit a pool in
   * the screener and then gate it out in `gatePoolQuality`. Provenance-marked
   * values (persisted rows or an evolution pass) are preserved.
   */
  function refreshThresholdsAfterReload(): void {
    const refreshed = refreshConfigBackedThresholds(
      { global: rt.evolvedThresholds, lanes: rt.laneThresholds },
      { globalEvolved: rt.globalThresholdsEvolved, evolvedLanes: rt.evolvedLaneThresholds },
      rt.configThresholdsFrom(),
    );
    rt.evolvedThresholds = refreshed.global;
    for (const lane of LANE_IDS) rt.laneThresholds[lane] = refreshed.lanes[lane];
  }
  function thresholdsFor(pos: PositionRecord): EvolvableThresholds {
    return rt.laneThresholds[rt.laneIdOf(pos.positionMode)];
  }
  function readFiniteLaneNumber<T>(value: T): number | null {
    if (Object.prototype.toString.call(value) !== "[object Number]") return null;
    // SAFETY: The preceding runtime branch establishes the asserted primitive type.
    const number = value as number;
    return Number.isFinite(number) ? number : null;
  }
  function parseLaneThresholdsJson(raw: string): EvolvableThresholds | null {
    const parsed = parseJsonMetadata(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The tag check above establishes a plain object; fields are re-validated below.
    const rec = parsed as LaneThresholdsRecord;
    const minFeeIlRatio = rt.readFiniteLaneNumber(rec.minFeeIlRatio);
    const volumeAuthThreshold = rt.readFiniteLaneNumber(rec.volumeAuthThreshold);
    const minBinUtilization = rt.readFiniteLaneNumber(rec.minBinUtilization);
    if (minFeeIlRatio === null || volumeAuthThreshold === null || minBinUtilization === null) {
      return null;
    }
    return clampEvolvedThresholds({ minFeeIlRatio, volumeAuthThreshold, minBinUtilization });
  }
  /** Per-lane evolution pass over the same outcome window as the global one. */
  const evolveLaneThresholds = (outcomes: ReadonlyArray<LaneOutcomeRecord>) =>
    Effect.gen(function* () {
      for (const lane of LANE_IDS) {
        const laneOutcomes = outcomes.filter((o) => rt.laneIdOf(o.positionMode) === lane);
        const laneResult = evolveThresholds(laneOutcomes, rt.laneThresholds[lane], {
          maxChangePct: rt.config.evolutionMaxChangePct,
          minOutcomes: rt.config.evolutionInterval,
        });
        if (!laneResult.changed) continue;
        rt.laneThresholds[lane] = laneResult.thresholds;
        rt.evolvedLaneThresholds.add(lane);
        yield* rt.db
          .setMetadata(
            `${EVOLVED_LANE_THRESHOLD_PREFIX}${lane}`,
            JSON.stringify(laneResult.thresholds),
          )
          .pipe(Effect.catch(() => Effect.void));
        logger.info("[threshold-evolution] Evolved lane thresholds", {
          lane,
          minFeeIlRatio: laneResult.thresholds.minFeeIlRatio.toFixed(3),
          volumeAuthThreshold: laneResult.thresholds.volumeAuthThreshold.toFixed(3),
          minBinUtilization: laneResult.thresholds.minBinUtilization.toFixed(3),
        });
      }
    });
  function parseSignalWeightsJson(raw: string): SignalWeights | null {
    const parsed = parseJsonMetadata(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The tag check above establishes a plain object; fields are re-validated below.
    const rec = parsed as SignalWeightsRecord;
    const feeIlRatio = rt.readFiniteLaneNumber(rec.feeIlRatio);
    const volumeAuthenticity = rt.readFiniteLaneNumber(rec.volumeAuthenticity);
    const binUtilization = rt.readFiniteLaneNumber(rec.binUtilization);
    const tvlUsd = rt.readFiniteLaneNumber(rec.tvlUsd);
    const tvlVelocity = rt.readFiniteLaneNumber(rec.tvlVelocity);
    const updatedAt = rt.readFiniteLaneNumber(rec.updatedAt);
    if (
      feeIlRatio === null ||
      volumeAuthenticity === null ||
      binUtilization === null ||
      tvlUsd === null ||
      tvlVelocity === null ||
      updatedAt === null
    ) {
      return null;
    }
    return { feeIlRatio, volumeAuthenticity, binUtilization, tvlUsd, tvlVelocity, updatedAt };
  }
  const evolveLaneSignalWeights = (outcomes: ReadonlyArray<LaneOutcomeRecord>) =>
    Effect.gen(function* () {
      for (const lane of LANE_IDS) {
        const laneOutcomes = outcomes.filter((o) => rt.laneIdOf(o.positionMode) === lane);
        const laneWeights = computeSignalWeights(laneOutcomes, rt.laneSignalWeights[lane], {
          windowDays: rt.config.signalWeightWindowDays,
          minOutcomes: rt.config.signalWeightMinOutcomes,
          boostFactor: rt.config.signalWeightBoostFactor,
          decayFactor: rt.config.signalWeightDecayFactor,
          weightFloor: rt.config.signalWeightFloor,
          weightCeiling: rt.config.signalWeightCeiling,
        });
        if (laneWeights.updatedAt === rt.laneSignalWeights[lane].updatedAt) continue;
        rt.laneSignalWeights[lane] = laneWeights;
        yield* rt.db
          .setMetadata(`signal_weights:${lane}`, JSON.stringify(laneWeights))
          .pipe(Effect.catch(() => Effect.void));
      }
    });
  return {
    entryFloorUsd,
    derivedMoney,
    derivedMoneySnapshot,
    refreshDerivedMoney: refreshDerivedMoneyHelper,
    derivedHoldingDays,
    expectedProfitMinNetUsdFor,
    capitalPolicyFor,
    currentEquityUsd,
    capitalPolicyForCycle,
    effectiveMaxOpenPositions,
    capitalMinTicketUsd,
    minEntrySizeUsdFor,
    maxEntrySizeUsdFor,
    percentageEntryCeilingPctFor,
    launchPositionMaxSizeUsdFor,
    runnerMaxSizeUsdFor,
    handleShutdownSignal,
    onSigint,
    onSigterm,
    removeShutdownListeners,
    coldStartInRangePrior,
    resolveEmpiricalTimeInRangePct,
    resolvePositionRealizedTimeInRangePct,
    correctDailyBaselineForEmptyReap,
    recordExecutionOutcome,
    findBlockedToken,
    readRouteProbeCache,
    pruneRouteProbeCache,
    writeRouteProbeCache,
    pushBinHistory,
    todayIso,
    configThresholdsFrom,
    evolveLaneThresholds,
    evolveLaneSignalWeights,
    flushPendingDailyBaselineWrite,
    queueDailyBaselinePersist,
    buildDailySeedContributions,
    solBaselineAfterEmptyReapCorrection,
    laneIdOf,
    prospectiveLaneFor,
    refreshThresholdsAfterReload,
    thresholdsFor,
    readFiniteLaneNumber,
    parseLaneThresholdsJson,
    parseSignalWeightsJson,
  };
}

function logThresholdOverrides(
  configured: EvolvableThresholds,
  overrides: ReadonlyArray<ThresholdOverride>,
): boolean {
  const warning = thresholdOverrideWarning(configured, overrides);
  if (warning === null) return false;
  logger.warn(warning.message, warning.data);
  return true;
}

function startupCore(rt: LiveProgramRuntime): Effect.Effect<void, Error> {
  // oxlint-disable-next-line complexity -- boot/hydration sequence preserved from program.ts.
  return Effect.gen(function* () {
    // Micro-capital SOL-budget overrides (defaults preserve the constants).
    rt.microSol = resolveMicroSolConfig(rt.config);
    // AX-DERIVE: the lamport reserves are seeded from the static floors
    // (microSol) and then DERIVED from measured on-chain cost per cycle — see
    // `refreshDerivedMoney`. The static value survives as the floor, so seeding
    // from it here can never publish a reserve below the audited minimum.
    rt.solMinEntryLamports = rt.microSol.minEntryLamports;
    rt.solGasReserveLamports = rt.microSol.gasReserveLamports;
    rt.solWrapBufferLamports = rt.microSol.wrapBufferLamports;
    // Rescale legacy raw prices to real units exactly once BEFORE positions are
    // loaded into memory, so trackedPositions sees the same real prices the DB
    // now holds (idempotent, all-or-nothing; see runPriceScaleBackfill).
    yield* runPriceScaleBackfill(rt.db, rt.adapter);
    // Load persisted positions at startup (keyed by position identity — a pool
    // may hold several positions). A read failure is NEVER an empty book: paper
    // positions cannot be recovered by chain reconciliation, and starting empty
    // would seed paper cash without the deployed positions. Fail startup instead.
    rt.allPositions = yield* rt.db.getAllPositions();
    rt.trackedPositions = new Map<string, PositionRecord>();
    for (const pos of rt.allPositions) {
      rt.trackedPositions.set(pos.positionId, pos);
    }
    // Unknown closes stay exposed until an authoritative chain read resolves them.
    // They are excluded from getAllPositions, so restore them explicitly at startup.
    rt.pendingCloseIds = yield* rt.db.getPendingCloseVerificationPositions();
    for (const positionId of rt.pendingCloseIds) {
      const pos = yield* rt.db.getPosition(positionId);
      if (pos !== null) rt.trackedPositions.set(positionId, pos);
    }
    // ─── Lifecycle / graceful shutdown state ──────────────────────────────────
    // Signal handlers are installed BEFORE the initial scan cycle so a startup
    // SIGTERM drains the active cycle/tx confirmation instead of hard-killing
    // the process. First signal: drain ≤90s, stop resources, checkpoint + close
    // DB, exit(0). Second signal: forced immediate exit(1).
    rt.shuttingDown = false;
    rt.shutdownStarted = false;
    rt.shutdownSignalCount = 0;
    rt.cycleInFlight = false;
    rt.startupReconcileFiber = null;
    rt.initialCycleFiber = null;
    rt.schedulerFiber = null;
    rt.raydiumPaperRefreshFiber = null;
    rt.orcaPaperRefreshFiber = null;
    rt.dlmmProPaperRefreshFiber = null;
    rt.raydiumPaperRefreshTaskFiber = null;
    rt.orcaPaperRefreshTaskFiber = null;
    rt.dlmmProPaperRefreshTaskFiber = null;
    process.on("SIGINT", rt.onSigint);
    process.on("SIGTERM", rt.onSigterm);
    // Realized lifetime time-in-range counters (metadata-persisted); hydrated
    // lazily from the DB on each position's first trackPositionRange cycle.
    rt.positionRangeStatsCache = new Map<string, PositionRangeStats>();
    rt.entryFailureBackoff = new Map<string, EntryFailureBackoff>();
    rt.entryMintBackoff = new Map<string, EntryFailureBackoff>();
    rt.fallingKnifeHysteresis = new FallingKnifeHysteresisTracker();
    // Repeated-tremor bounce-exit memory (in-process only, bounded): shared by
    // the full scan cycle and the fast held-position risk watchdog.
    rt.tremorTracker = new TremorTracker();
    // Implausible-equity-peak corroboration (in-process only, bounded): a
    // single >5× mark spike must be re-observed by a genuinely fresh read
    // before it may enter currentValueUsd / highestValueUsd.
    rt.equityPeakSpikeCorroborator = new EquityPeakSpikeCorroborator();
    // Normal-lane maker-unwind windows (opt-in, default OFF): in-process only;
    // the policy timeout/time-box owns a restart (a lost window simply
    // re-qualifies the position's placement path on the next cycle).
    rt.makerUnwindStartedAtMs = new Map<string, number>();
    // Stale-read guard (2026-12-14): last successful live position-value read
    // per position, in-memory only. `refreshPositionValue` records every live
    // chain read; evaluatePool derives the per-cycle stale set from it.
    // In-memory by design: a restart re-anchors on its first observed failure,
    // so a boot during an RPC outage gets the full grace instead of a mass
    // forced exit on positions whose pre-restart reads were healthy.
    rt.stalePositionReads = new StalePositionReadTracker();
    // Last successfully assembled pool state per pool: fallback context for
    // held-position EXIT evaluation when the entry-gate RPC/bin-array read
    // fails. Bounded like other pool-keyed maps.
    rt.lastKnownPoolStates = new Map<string, PoolState>();
    rt.safetyRejectedAtByPool = new Map<string, number>();
    // Cross-lane DLMM Pro exposure starts UNKNOWN (null), not empty: the
    // persisted book has not been read yet. The live-cycle hook publishes a
    // verified snapshot (an unreadable read publishes nothing, keeping the
    // previous value); until one exists, the classic MAX_POSITIONS_PER_TOKEN
    // gate refuses ENTER fail-closed while DLMM_PRO_LIVE_ENABLED is on.
    rt.dlmmProLiveOpenLegs = null;
    // Open live DLMM Pro equity is 0 until the hook's first verified book read;
    // the hook refreshes it at the top of every cycle, BEFORE wallet reconcile
    // and pool evaluation, so a funded position never reads as a wallet drop.
    rt.dlmmProLiveOpenEquityUsd = 0;
    rt.staleReadThresholds = {
      staleMs: rt.config.positionStaleReadMs ?? 300_000,
      staleExitMs: rt.config.positionStaleExitMs ?? 1_800_000,
    };
    rt.activeSafetyPause =
      rt.autonomousExecution === null
        ? null
        : yield* rt.db
            .getSafetyPause(
              rt.autonomousExecution.walletAddress,
              rt.autonomousExecution.agentInstanceId,
            )
            .pipe(Effect.catch(() => Effect.succeed(null)));
    rt.consecutiveCoreDataFailures = 0;
    rt.consecutiveExecutionFailures = 0;
    // Execution failures recorded in the CURRENT scan cycle (reset at cycle
    // start) — the recovery signal for the issue #182 execution_failures
    // pause auto-resolution: while the pause blocks ENTER/REBALANCE the
    // consecutive counter cannot decay on its own, so a quiet cycle is what
    // proves the spike passed.
    rt.executionFailuresThisCycle = 0;
    rt.coreDataFailuresThisCycle = 0;
    // Proposal ids already applied THIS cycle (in-slot tail or redeploy):
    // a retained-after-failure proposal must not re-apply to a second
    // decision (e.g. another position on the same pool) in the same cycle.
    rt.cycleAppliedProposalIds = new Set<string>();
    // Applied proposals blocked from re-dispatch because their consumption
    // could not be made durable last cycle (see proposal-dispatch.ts).
    rt.unconsumedAppliedProposalIds = new Set<string>();
    // Regime-gate verdict for the CURRENT cycle, recomputed at the top of
    // runScanCycle (module scope: the ENTER gate chain lives in a sibling
    // function). Advisory-only — see the runScanCycle block for semantics.
    rt.cycleHerdingBlock = false;
    rt.cycleHerdingAssessment = null;
    rt.marketStageResult = classifyMarketStage();
    rt.dailyBaselineScope = {
      walletAddress: resolveCandidateWallet(rt.executionWalletAddress),
      agentInstanceId: rt.config.agentInstanceId,
    };
    rt.dailyBaseline = yield* loadDailyEquityBaseline(rt.db, rt.dailyBaselineScope);
    rt.loadedSeedContributions = yield* loadDailyBaselineSeedContributions(
      rt.db,
      rt.dailyBaselineScope,
    );
    rt.dailyBaselineDay = rt.dailyBaseline.day;
    rt.dailyBaselineEquityUsd = rt.dailyBaseline.equityUsd;
    // SOL-denominated twin baseline: null = unknown that day (no live SOL price or no
    // SOL realized sum at seed time); the SOL gate stays quiet while unknown
    // and the USD baseline/drawdown above are completely unaffected.
    rt.dailyBaselineEquitySol = baselineFigureOrNull(rt.dailyBaseline.equitySol);
    rt.dailyBaselineSolPriceUsd = baselineFigureOrNull(rt.dailyBaseline.solPriceUsd);
    rt.dailyDrawdownPctSol = null;
    // Live SOL price resolved once per cycle for SOL-equity conversion (null
    // = unknown this cycle). Only fetched when SOL telemetry or the SOL gate
    // is enabled; the config SOL_PRICE_USD fallback is never used here.
    rt.cycleSolPriceUsdForEquity = null;
    // True only when this cycle's liquid wallet value came from a successful
    // measurement (live chain read or paper cash ledger) whose SOL price was
    // captured in the same coherent observation. Unmeasured fallbacks never seed
    // or compute the SOL baseline/drawdown.
    rt.cycleWalletValuationMeasured = false;
    rt.dailyBaselineSeedContributions =
      rt.loadedSeedContributions !== null && rt.loadedSeedContributions.day === rt.dailyBaseline.day
        ? rt.loadedSeedContributions
        : null;
    rt.pendingDailyBaselineWrite = null;
    rt.dailyDrawdownPct = 0;
    rt.scanCount = 0;
    rt.lastWalletBalanceUsd = rt.config.paperPortfolioUsd;
    // Latch for the once-per-distinct-state entry-cap config diagnostic.
    rt.lastEntryCapWarningKey = null;
    // Paper-cash ledger: the single paper equity source. Seeded from
    // config.paperPortfolioUsd, then debited per paper ENTER and credited per
    // paper EXIT settlement via the executor hooks below. Sizing,
    // idle-capital, allocation and drawdown read cash + open marks — never
    // seed + open marks (the old double-count inflated a 40% cap to 52%).
    rt.paperCashUsd = rt.config.paperPortfolioUsd;
    rt.paperRentLockedUsd = 0;
    if (rt.config.paperTrading) {
      const ledger = yield* loadPaperCashLedger(
        rt.db,
        rt.config.paperPortfolioUsd,
        rt.allPositions,
      );
      rt.paperCashUsd = ledger.cashUsd;
      rt.paperRentLockedUsd = ledger.lockedRentUsd;
    }
    // AX-DERIVE: derive the money-path fields now that the book, the paper cash
    // ledger and the wallet seed are all in place. Running it earlier left
    // `trackedPositions` undefined (the refresh reads equity through it) and the
    // snapshot unpublished until the first cycle — a silent no-op for a whole
    // startup. The cycle-start refresh still supersedes this one.
    yield* rt.refreshDerivedMoney();
    // False until the first SUCCESSFUL live chain wallet read. The session-local
    // seed (config.paperPortfolioUsd, default $10,000) is fictional for live mode;
    // this flag keeps it from ever authorizing a live entry during an RPC outage
    // before any real balance is known.
    rt.walletEverReadSuccessfully = false;
    // Set when a post-transaction wallet re-read FAILS after a successful LIVE
    // ENTER: trackedPositions already holds the new position while the cycle-top
    // balance still includes the deployed capital, so the next pool would
    // double-count (wallet + position) and could authorize exposure above the
    // allocation cap. Blocks all further entries for the rest of the cycle;
    // reset at the top wallet read every cycle. EXIT-origin failures do NOT set
    // it (a stale balance under-counts → gates tighten → the safe direction).
    rt.liveEntriesBlockedRestOfCycle = false;
    // Issue #170: per-cycle native-SOL budget for SOL-funded (autonomous
    // canary/live) entries. Read once at cycle start; each live ENTER commits
    // its estimated SOL cost and is refreshed from chain after every live
    // ENTER/EXIT attempt. When unknown (read failed), the gate skips entries
    // fail-closed — never commit SOL the engine cannot confirm exists.
    rt.entrySolBudgetLamports = 0n;
    rt.entrySolBudgetKnown = false;
    // Live SOL price the estimate keys off (0 = unknown → budget unknown →
    // entries skipped fail-closed). Set together with the budget at cycle start.
    rt.entrySolPriceUsd = 0;
    // Full validated live SOL price for SOL-denominated realized PnL (null =
    // unknown this cycle → realizedPnlSol stays NULL). Refreshed at cycle
    // start from the live price read, independent of the budget price above.
    rt.liveCycleSolPriceUsd = null;
    // SOL-funded entries (autonomous canary/live) buy pool-token deficits with
    // SOL swaps; plain live entries are USDC-funded and only need SOL for gas,
    // which the top-up mechanism handles per entry. The batch reserve gate
    // applies only to the SOL-funded mode (the issue #170 drain scenario).
    rt.solFundedEntryMode = isSolFundedEntryMode(rt.config.autonomousTokenMode);
    rt.lastSnapshotPruneAt = 0;
    // BR5: status-heartbeat throttle. The 46 B report body is trivial, but a
    // per-cycle POST at fast cadence pays full request/TLS overhead per cycle
    // (~1 MB/day at 60 s for registered installs; handshakes dominate). A
    // 15-min cadence keeps liveness semantics with ~99% fewer requests. The
    // shutdown report bypasses the throttle (separate call site).
    rt.lastHeartbeatAtMs = 0;
    rt.HEARTBEAT_MIN_INTERVAL_MS = 900_000;
    // AX-PERF: fallen-angel discovery previously fetched a fresh discovery
    // page EVERY cycle (1,440 fetches/day at 60 s cadence, each followed by
    // per-pool signal consults). A 30-min cadence matches the market
    // universe refresh; qualified candidates persist in the scan set
    // between refreshes. Page rotation uses its OWN ordinal advancing by 1
    // per refresh (review M3): reusing scanOrdinal would sample every ~30th
    // ordinal, aliasing forever to one page whenever pageCount divides the
    // stride. The throttle stamps only on a successful (non-empty) fetch,
    // so a discovery outage retries next cycle instead of burning 30 min.
    rt.lastFallenAngelRefreshAtMs = 0;
    rt.fallenAngelPageOrdinal = 0;
    rt.FALLEN_ANGEL_REFRESH_INTERVAL_MS = 30 * 60_000;
    // Lower bound (epoch ms) of the next per-cycle PnL audit window. Advances
    // after every completed audit so closes from cycles that never reach
    // finalizeScanCycle (empty scan set after the settlement phase) are still
    // audited by the next finalizing cycle instead of falling between windows.
    rt.lastPnlAuditAt = 0;
    // The first cycle's start, captured once: if that cycle (or several) return
    // early before any audit completes, the opening window must still begin
    // here — not at the first finalizing cycle's own start.
    rt.firstPnlAuditBoundary = 0;
    // F2: per-pool recent active-bin history (in-memory ring buffer; resets on restart)
    rt.binHistoryCap = Math.max(
      rt.config.volatilityLookbackSnapshots,
      rt.config.oorRecoveryLookbackCycles,
      2,
    );
    rt.binHistory = new Map<string, number[]>();
    rt.binHistoryLastPushAt = new Map<string, number>();
    // Latest bin step per pool (regime-gate needs it to convert bin deltas into
    // price-return space; refreshed alongside the bin history).
    rt.binStepByAddress = new Map<string, number>();
    // Issue #196 follow-up: route-probe results cache. The autonomous-candidate
    // refresh probes non-SOL candidate mints in both directions (SOL→token and
    // token→SOL) with FIXED probe amounts — identical requests that used to
    // repeat every cycle, up to ~80 quote calls per cycle (the dominant Jupiter
    // traffic term and the live scan-cycle starvation source). Successful
    // probes cache for a bounded positive TTL (6 scan intervals, 30-60 min) so
    // a healthy mint survives a full rotation; definitive negative results
    // cache for a shorter bounded negative TTL (5-10 min) so unroutable/dead
    // mints are not re-quoted every cycle, while transient failures are not
    // cached. A per-cycle fresh-probe cap bounds worst-case cold-cache delay
    // and a per-mint freshness map rotates deferred mints fairly regardless of
    // candidate ordering.
    rt.sentinelAuditLastRows = new Map<string, { signature: string; writtenAt: number }>();
    rt.routeProbeResults = new Map<string, { available: boolean; expiresAt: number }>();
    rt.routeProbeCacheTtlMs = routeProbePositiveTtlMs(rt.config.scanIntervalMs);
    rt.routeProbeNegativeTtlMs = routeProbeNegativeTtlMs(rt.config.scanIntervalMs);
    rt.routeProbeLastSelectedSequence = new Map<string, number>();
    rt.routeProbeSelectionSequence = 0;
    rt.recentWarningPools = null;
    // F6: paper-trading day counter — persisted in metadata table so it
    // survives restarts. Increments when the day boundary rolls over.
    rt.PAPER_DAYS_KEY = "paperTradingDaysAccumulated";
    rt.PAPER_DAYS_LAST_KEY = "paperTradingLastDayIso";
    rt.tickPaperDays = Effect.gen(function* () {
      if (!rt.config.paperTrading) return 0;
      const lastDay = yield* rt.db
        .getMetadata(rt.PAPER_DAYS_LAST_KEY)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const today = rt.todayIso();
      if (lastDay === today) return 0;
      const stored = yield* rt.db
        .getMetadata(rt.PAPER_DAYS_KEY)
        .pipe(Effect.catch(() => Effect.succeed("0")));
      const current = Number(stored) || 0;
      const next = current + 1;
      yield* rt.db
        .setMetadataBatch([
          { key: rt.PAPER_DAYS_KEY, value: String(next) },
          { key: rt.PAPER_DAYS_LAST_KEY, value: today },
        ])
        .pipe(Effect.catch(() => Effect.void));
      if (next % 7 === 0) {
        logger.info(`[paper-validation] ${next} paper days accumulated`);
      }
      return next;
    });
    rt.readPaperDays = Effect.gen(function* () {
      const stored = yield* rt.db
        .getMetadata(rt.PAPER_DAYS_KEY)
        .pipe(Effect.catch(() => Effect.succeed("0")));
      return Number(stored) || 0;
    });
    // ─── Threshold evolution state ────────────────────────────────────────
    rt.EVOLUTION_COUNT_KEY = THRESHOLD_EVOLUTION_COUNT_KEY;
    // Provenance: true once the global (or a lane's) thresholds came from the DB
    // or an evolution pass. Config reloads only rebase the values that are still
    // config-backed, so independently evolved thresholds are never overwritten.
    rt.globalThresholdsEvolved = false;
    rt.evolvedThresholds = rt.configThresholdsFrom();
    let persistedGlobal: EvolvableThresholds | null = null;
    const persistedLanes: Partial<Record<LaneId, EvolvableThresholds>> = {};
    rt.loadEvolvedThresholds = Effect.gen(function* () {
      persistedGlobal = yield* rt.db
        .getEvolvedThresholds()
        .pipe(Effect.catch(() => Effect.succeed(null)));
    });
    yield* rt.loadEvolvedThresholds;
    rt.loadLaneThresholds = Effect.gen(function* () {
      for (const lane of LANE_IDS) {
        const raw = yield* rt.db
          .getMetadata(`${EVOLVED_LANE_THRESHOLD_PREFIX}${lane}`)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (raw === null) continue;
        const parsed = rt.parseLaneThresholdsJson(raw);
        if (parsed !== null) persistedLanes[lane] = parsed;
      }
    });
    yield* rt.loadLaneThresholds;
    // Pure hydration: cleared rows (prism config reset-thresholds) seed the
    // global and every lane straight from config; persisted rows (clamped into
    // their Lean-pinned bands) win and are logged when they override config.
    const hydrated = hydrateThresholds({
      configured: rt.configThresholdsFrom(),
      persistedGlobal,
      persistedLanes,
    });
    rt.globalThresholdsEvolved = hydrated.globalEvolved;
    rt.evolvedThresholds = hydrated.global;
    rt.laneThresholds = {
      normal: hydrated.lanes.normal,
      launch: hydrated.lanes.launch,
      "fallen-angel": hydrated.lanes["fallen-angel"],
      "hot-window": hydrated.lanes["hot-window"],
    };
    // Lanes seeded from a persisted GLOBAL row are evolved too (their initial
    // value is the evolved global, not config); per-lane rows/evolution add more.
    rt.evolvedLaneThresholds = new Set<LaneId>(hydrated.evolvedLanes);
    if (hydrated.globalRepaired && persistedGlobal !== null) {
      yield* rt.db.saveEvolvedThresholds(hydrated.global).pipe(Effect.catch(() => Effect.void));
      logger.warn("[threshold-evolution] Repaired out-of-band persisted thresholds", {
        stored: persistedGlobal,
        repaired: hydrated.global,
      });
    }
    logThresholdOverrides(rt.configThresholdsFrom(), hydrated.overrides);
    rt.tryEvolveThresholds = Effect.gen(function* () {
      const countStr = yield* rt.db
        .getMetadata(rt.EVOLUTION_COUNT_KEY)
        .pipe(Effect.catch(() => Effect.succeed("0")));
      const count = Number(countStr) || 0;

      if (count < rt.config.evolutionInterval) return;

      const outcomes = yield* rt.db
        .getClosedPositionOutcomes(1000)
        .pipe(Effect.catch(() => Effect.succeed([])));

      const result = evolveThresholds(outcomes, rt.evolvedThresholds, {
        maxChangePct: rt.config.evolutionMaxChangePct,
        minOutcomes: rt.config.evolutionInterval,
      });

      if (result.changed) {
        rt.evolvedThresholds = result.thresholds;
        rt.globalThresholdsEvolved = true;
        yield* rt.db.saveEvolvedThresholds(result.thresholds).pipe(Effect.catch(() => Effect.void));
        logger.info("[threshold-evolution] Evolved thresholds", {
          minFeeIlRatio: result.thresholds.minFeeIlRatio.toFixed(3),
          volumeAuthThreshold: result.thresholds.volumeAuthThreshold.toFixed(3),
          minBinUtilization: result.thresholds.minBinUtilization.toFixed(3),
        });

        const newWeights = computeSignalWeights(outcomes, rt.signalWeights, {
          windowDays: rt.config.signalWeightWindowDays,
          minOutcomes: rt.config.signalWeightMinOutcomes,
          boostFactor: rt.config.signalWeightBoostFactor,
          decayFactor: rt.config.signalWeightDecayFactor,
          weightFloor: rt.config.signalWeightFloor,
          weightCeiling: rt.config.signalWeightCeiling,
        });
        if (newWeights.updatedAt !== rt.signalWeights.updatedAt) {
          rt.signalWeights = newWeights;
          yield* rt.db.saveSignalWeights(newWeights).pipe(Effect.catch(() => Effect.void));
          logger.info("[signal-weights] Recomputed weights", {
            feeIlRatio: newWeights.feeIlRatio.toFixed(3),
            volumeAuthenticity: newWeights.volumeAuthenticity.toFixed(3),
            binUtilization: newWeights.binUtilization.toFixed(3),
            tvlUsd: newWeights.tvlUsd.toFixed(3),
            tvlVelocity: newWeights.tvlVelocity.toFixed(3),
          });
        }
      }
      yield* rt.evolveLaneThresholds(outcomes);
      yield* rt.evolveLaneSignalWeights(outcomes);
      yield* rt.db.setMetadata(rt.EVOLUTION_COUNT_KEY, "0").pipe(Effect.catch(() => Effect.void));
    });
    rt.incrementEvolutionCount = Effect.gen(function* () {
      const countStr = yield* rt.db
        .getMetadata(rt.EVOLUTION_COUNT_KEY)
        .pipe(Effect.catch(() => Effect.succeed("0")));
      const count = Number(countStr) || 0;
      yield* rt.db
        .setMetadata(rt.EVOLUTION_COUNT_KEY, String(count + 1))
        .pipe(Effect.catch(() => Effect.void));
    });
    // ─── Signal weights state ─────────────────────────────────────────────
    rt.DEFAULT_SIGNAL_WEIGHTS = {
      feeIlRatio: 1.0,
      volumeAuthenticity: 1.0,
      binUtilization: 1.0,
      tvlUsd: 1.0,
      tvlVelocity: 1.0,
      updatedAt: Date.now(),
    };
    rt.signalWeights = rt.DEFAULT_SIGNAL_WEIGHTS;
    rt.loadSignalWeights = Effect.gen(function* () {
      const stored = yield* rt.db.getSignalWeights().pipe(Effect.catch(() => Effect.succeed(null)));
      if (stored) {
        rt.signalWeights = stored;
      }
    });
    yield* rt.loadSignalWeights;
    // Per-lane signal weights (AX-L): seeded from the global row, evolved per
    // lane from lane outcomes, persisted as signal_weights:<lane>. Global
    // weights remain the fallback/seed and keep evolving as before.
    rt.laneSignalWeights = {
      normal: rt.signalWeights,
      launch: rt.signalWeights,
      "fallen-angel": rt.signalWeights,
      "hot-window": rt.signalWeights,
    };
    rt.loadLaneSignalWeights = Effect.gen(function* () {
      for (const lane of LANE_IDS) {
        const raw = yield* rt.db
          .getMetadata(`signal_weights:${lane}`)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        if (raw === null) continue;
        const parsed = rt.parseSignalWeightsJson(raw);
        if (parsed !== null) rt.laneSignalWeights[lane] = parsed;
      }
    });
    yield* rt.loadLaneSignalWeights;
    yield* cleanupLegacyPaperPositions(rt.config, rt.db, rt.trackedPositions);
  });
}

function startupReconcileAndExpose(rt: LiveProgramRuntime): Effect.Effect<boolean, Error> {
  return Effect.gen(function* () {
    // Startup reconcile runs in a tracked fiber so a SIGTERM arriving while it
    // waits on RPC drains (cycleInFlight) or interrupts + joins it before any
    // shared resource is closed. Without the fiber the handler saw
    // cycleInFlight=false and no interruptible startup work.
    rt.cycleInFlight = true;
    rt.startupReconcile = yield* Effect.forkChild(
      reconcilePositions(
        rt.adapter,
        rt.db,
        rt.memory,
        rt.trackedPositions,
        [
          ...new Set([
            ...rt.approvedPoolAddresses,
            ...rt.marketScanPools,
            ...rt.autonomousCandidatePools,
          ]),
        ],
        rt.config.reconcileAdoptExternalPositions !== false,
        // Paper books never adopt chain positions (even scan-set pools): a paper
        // profile that happens to carry a wallet key would otherwise book the
        // live wallet's positions as $0-basis shadow rows (2026-12-12).
        rt.config.paperTrading === true,
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            rt.cycleInFlight = false;
          }),
        ),
      ),
    );
    rt.startupReconcileFiber = rt.startupReconcile;
    rt.initialReconcileResult = yield* Fiber.join(rt.startupReconcile);
    rt.startupReconcileFiber = null;
    // A SIGTERM during startup reconcile may have finished draining while this
    // fiber resumed; never start the HTTP server (or anything else) on the way
    // down. Mirrors the post-initial-scan guard below.
    if (rt.shuttingDown) return false;
    const refreshPools = rt.refreshPoolsToScan(rt.initialReconcileResult);
    yield* Effect.tryPromise(() => refreshPools).pipe(Effect.catch(() => Effect.void));
    // Seed the HTTP read snapshot so held pools are visible immediately after
    // startup (not just after the first scan cycle).
    yield* rt.agentState
      .updateSnapshot({ positions: buildPositionSnapshots(rt.trackedPositions.values()) })
      .pipe(Effect.catch(() => Effect.void));
    // Seed the resolved policy BEFORE exposing the HTTP API so /agent-policy
    // never reports initialSnapshot defaults on a non-default config.
    yield* rt.agentState
      .setAgentPolicy(initialAgentPolicyFromConfig(rt.config))
      .pipe(Effect.catch(() => Effect.void));
    // Start the read-only HTTP status server (proposals go through the
    // DB queue via `prism propose|approve` / `prism mcp`, not HTTP).
    yield* rt.httpStatusServer.start().pipe(Effect.catch(() => Effect.void));
    return true;
  });
}

export function startupLiveRuntime(rt: LiveProgramRuntime): Effect.Effect<boolean, Error> {
  return Effect.gen(function* () {
    yield* startupCore(rt);
    yield* initScanUniverseState(rt);
    const shouldContinue = yield* startupReconcileAndExpose(rt);
    if (!shouldContinue) return false;
    yield* initPostCycleState(rt);
    return true;
  });
}
