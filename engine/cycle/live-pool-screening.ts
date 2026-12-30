/**
 * Pool stats overlay, safety/blacklist/freeze/token-risk screening, metrics
 * pre-filter and quality gating extracted from program.ts.
 */

import { setBoundedMap } from "../bounded-collections.js";
import {} from "../depeg-liquidity-detector.js";
import {} from "../errors.js";
import { positionsForPool } from "../execution-helpers.js";
import {} from "../fee-capture.js";
import {} from "../dexscreener-service.js";
import {} from "../gecko-terminal-service.js";
import {} from "../stock-lookalike.js";
import {
  DEFAULT_RUNNER_MIN_FEE_APR,
  MAX_RUNNER_CONFIRM_CYCLES,
  appendRunnerAprObservation,
  consecutiveAboveFloorObservations,
  runnerObservationMaxGapMs,
} from "../market-runner.js";
import { parseJsonMetadata } from "../paper-ledger.js";
import { isProposalStale } from "../proposal-schema.js";
import {} from "../sol-bid-research.js";
import { LaneId, preFilterFailures } from "../strategy-service.js";
import { volumeAuthFloorMilli, volumeAuthMilliOf } from "../volume-auth-floor.js";
import { binUtilizationThresholdBps } from "../bin-utilization.js";
import { failOpenPromise } from "../promise-seam.js";
import { usdFieldToMicroUsd, usdToMicroUsd } from "../fixed-usd.js";
import {
  binUtilizationRequest,
  runBloodEntryBatch,
  tvlThresholdRequest,
  volumeAuthRequest,
  type BloodEntryKernelRequest,
} from "../blood-entry-kernels.js";
import type { PreFilterKernelDecisions } from "../strategy-service.js";
import {} from "../support-range.js";
import {} from "../token-risk-service.js";
import {} from "./bin-history-stage.js";
import { AgentProposal, PoolMetrics, PoolState, hasMeasuredVolume } from "../types.js";
import { MAX_TRACKED_POOL_STATE, logger } from "./cycle-support.js";
import { resolveRunnerAprOutlier } from "./launch-helpers.js";
import {} from "./snapshot-history.js";
import * as Effect from "effect/Effect";
import type {} from "../contracts/adapter-types.js";
import type {} from "../dexscreener-service.js";

import type {} from "../gecko-terminal-service.js";
import type {} from "../token-risk-service.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { createPoolStatsOverlayHelpers } from "./live-pool-stats-overlay.js";
import { createSafetyScreeningHelpers } from "./live-pool-safety-screening.js";

/** Lookback for the recent-warning-memory gate. */
const RECENT_WARNING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** Lookback for the recent-warning-memory gate. */

type PoolScreeningHelpers = Pick<
  LiveProgramRuntime,
  | "findPendingProposal"
  | "parseAprObsRing"
  | "runnerAprMaxGapMs"
  | "recordRunnerAprObservation"
  | "trackRunnerApr"
  | "shouldPreserveCachedBlacklist"
  | "readDatapiObservation"
  | "resolveDatapiStats"
  | "lowestEnabledLaneTvlFloorUsd"
  | "resolveSecondaryPoolStats"
  | "prefetchColdPathCachesForCycle"
  | "secondaryFeeRateForPool"
  | "resolvePoolStats"
  | "capturePoolSnapshot"
  | "classifyFreezeTrust"
  | "screenPoolSafety"
  | "screenHolderClusters"
  | "recordHolderClusterRejection"
  | "screenFreezeAuthority"
  | "classifyFreezeLegs"
  | "describeFreezeLegs"
  | "resolveUnknownFreezeLegs"
  | "gatePoolQuality"
>;

export function createPoolScreeningHelpers(rt: LiveProgramRuntime): PoolScreeningHelpers {
  const statsOverlay = createPoolStatsOverlayHelpers(rt);
  const safetyScreening = createSafetyScreeningHelpers(rt);
  // ─── Agent check-ins ────────────────────────────────────────────────────────

  /** Latest approved, non-stale proposal for the pool (supervised apply). */
  const findPendingProposal = (
    proposals: ReadonlyArray<AgentProposal>,
    poolAddress: string,
    staleMs: number,
    now: number,
  ): AgentProposal | undefined => {
    for (let i = proposals.length - 1; i >= 0; i--) {
      const p = proposals[i];
      if (!p) continue;
      if (p.poolAddress !== poolAddress) continue;
      if (p.status !== "approved") continue;
      if (isProposalStale(p, staleMs, now)) continue;
      return p;
    }
    return undefined;
  };
  function parseAprObsRing(raw: string | null): Array<{ at: number; apr: number }> {
    if (!raw) return [];
    const parsed = parseJsonMetadata(raw);
    // SAFETY: the array shape is the ring's own writer contract (recordRunnerAprObservation).
    return Array.isArray(parsed) ? (parsed as Array<{ at: number; apr: number }>) : [];
  }
  function runnerAprMaxGapMs(printIntervalMs: number | null): number {
    const scanIntervalMs = rt.config.scanIntervalMs ?? 600_000;
    return runnerObservationMaxGapMs(
      // Null = a fresh detail print per scan; otherwise the source's real
      // print cadence (universe refresh, or the Data API cache TTL).
      printIntervalMs ?? scanIntervalMs,
      scanIntervalMs,
      rt.config.marketScanRunnerConfirmCycles ?? 2,
    );
  }
  /** Record this cycle's fee-APR observation; persistence across the
   * confirm window keeps single-cycle spikes from qualifying a runner. */
  function recordRunnerAprObservation(
    poolAddress: string,
    poolFeeAprPct: number,
    runnerFloorApr: number,
    observedAtMs: number | null,
    printIntervalMs: number | null,
  ): Effect.Effect<{ readonly consecutiveCount: number; readonly priorAprs: number[] }, never> {
    return Effect.gen(function* () {
      // G1: runner admission + rotation superiority must PERSIST across
      // consecutive above-floor observations — a single-cycle fee spike never
      // qualifies. The per-pool observation ring lives in the metadata table
      // (`aprob:<pool>`, newest-first, max 4). Fail-open: a metadata read
      // error yields an empty history, so a cold-start pool builds
      // observations before it can qualify.
      // Wall-clock confirmation (MARKET_SCAN_RUNNER_CONFIRM_MS) derives the
      // effective cycle count against the current cadence; keep at least the
      // legacy 4-slot ring and grow it when a faster cadence needs more prints.
      const requiredConfirmCycles = rt.config.marketScanRunnerConfirmCycles ?? 2;
      const RUNNER_OBS_RING = Math.max(
        MAX_RUNNER_CONFIRM_CYCLES,
        Math.max(1, Math.ceil(requiredConfirmCycles)),
      );
      const aprObsRaw = yield* rt.db
        .getMetadata(`aprob:${poolAddress}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const aprObs = rt.parseAprObsRing(aprObsRaw);
      const obsNow = observedAtMs ?? Date.now();
      // Universe prints follow the refresh cadence; detail prints follow the
      // scan cadence. Include scan-cycle jitter across the supported window
      // so four production refreshes can still confirm a runner.
      const runnerMaxGapMs = rt.runnerAprMaxGapMs(printIntervalMs);
      // BR7 dedupe (BR10 review): a universe print served across cycles
      // carries the same observedAtMs — appending it again fakes
      // persistence. Reject ANY already-seen-or-older timestamp, not just
      // a duplicate head (a detail print can land between two servings of
      // the same universe print; appending the older one would corrupt
      // the newest-first ring and double-count one print).
      const appended = appendRunnerAprObservation({
        ring: aprObs,
        at: obsNow,
        identityAt: observedAtMs,
        apr: poolFeeAprPct,
        maxEntries: RUNNER_OBS_RING,
      });
      if (!appended.appended) {
        return {
          consecutiveCount: consecutiveAboveFloorObservations(
            aprObs,
            runnerFloorApr,
            aprObs[0]?.at ?? obsNow,
            runnerMaxGapMs,
          ),
          priorAprs: aprObs.filter((o) => o.at !== observedAtMs).map((o) => o.apr),
        };
      }
      if (appended.resetOnClockBackstep) {
        // The clock moved behind the persisted head: real time since those
        // prints is unmeasurable, so the streak restarts at this observation.
        logger.warn("[runner-apr-ring] clock reads behind the persisted ring; streak restarted", {
          pool: poolAddress,
          resetFrom: aprObs[0]?.at ?? null,
          observedAt: appended.at,
        });
      }
      yield* rt.db
        .setMetadata(`aprob:${poolAddress}`, JSON.stringify(appended.ring))
        .pipe(Effect.catch(() => Effect.void));
      return {
        consecutiveCount: consecutiveAboveFloorObservations(
          appended.ring,
          runnerFloorApr,
          Math.max(obsNow, appended.at),
          runnerMaxGapMs,
        ),
        priorAprs: aprObs.map((o) => o.apr),
      };
    });
  }
  // Real pool stats, resolved datapi (primary) > dexscreener (300 req/min)
  // > geckoterminal (30 req/min) > the adapter's fabricated heuristic
  // (last-resort safety net). The chosen source is tagged onto the pool so
  // the volume/fee gates skip heuristic fiction instead of acting on it.
  // Data-API-exclusive safety signals are never sourced from DexScreener or
  // gecko: they stay null and the screener fails open on null.
  // Runner APR tracking: map write stays UNCONDITIONAL (rotation reads every
  // incumbent's APR regardless of runner-enabled); only the SQLite ring is gated.
  function trackRunnerApr(
    poolAddress: string,
    poolFeeAprPct: number,
    tvlUsd: number,
    measured: boolean,
    observedAtMs: number | null,
    printIntervalMs: number | null,
  ): Effect.Effect<
    { readonly runnerConsecutiveCount: number; readonly runnerAprOutlier: boolean },
    never
  > {
    return Effect.gen(function* () {
      setBoundedMap(
        rt.poolFeeAprByAddress,
        poolAddress,
        {
          feeAprPct: poolFeeAprPct,
          tvlUsd,
          measured,
          scanCount: rt.scanCount,
        },
        MAX_TRACKED_POOL_STATE,
      );
      // Without runner or rotation no consumer reads these (isMarketRunner checks
      // enabled; mult doubles only on outlier) — stay at fail-closed defaults.
      const runnerTracking =
        rt.config.marketScanRunnerEnabled === true || rt.config.marketScanRotationEnabled === true;
      if (!runnerTracking) return { runnerConsecutiveCount: 0, runnerAprOutlier: false };
      // Measured-only ring: a modeled (gecko) or fabricated (heuristic) APR
      // must never satisfy the persistence proof — classification already
      // requires a datapi print this cycle, so modeled observations would
      // only let a spike qualify one cycle early through a datapi flicker.
      // The gap check on the next measured observation breaks consecutiveness
      // across the modeled stretch.
      if (!measured) return { runnerConsecutiveCount: 0, runnerAprOutlier: false };
      const runnerFloorApr = rt.config.marketScanRunnerMinFeeApr ?? DEFAULT_RUNNER_MIN_FEE_APR;
      const obs = yield* rt.recordRunnerAprObservation(
        poolAddress,
        poolFeeAprPct,
        runnerFloorApr,
        observedAtMs,
        printIntervalMs,
      );
      // Euphoria damper: CURRENT measured APR spiking vs its OWN recent history
      // suppresses runner classification from admission + rotation superiority.
      // Cold-start (<3 prior obs) fail-opens; durable spikes re-classify as
      // history catches up.
      const outlier = resolveRunnerAprOutlier(
        rt.config.runnerAprOutlierEnabled,
        obs.priorAprs,
        poolFeeAprPct,
        rt.config.runnerAprOutlierPercentile,
      );
      return { runnerConsecutiveCount: obs.consecutiveCount, runnerAprOutlier: outlier };
    });
  }
  function gatePoolQuality(
    poolAddress: string,
    pool: PoolState,
    metrics: PoolMetrics,
    hotLaneOwnsPool: boolean,
    prospectiveLane: LaneId,
  ) {
    // oxlint-disable-next-line complexity -- batched pre-filter Blood decisions add a decode branch.
    return Effect.gen(function* () {
      const laneT = rt.laneThresholds[prospectiveLane];
      // Launch/runner pools are admitted under LAUNCH_SCAN_MIN_TVL_USD; gate
      // their pre-filter with that lane floor instead of the normal-lane
      // MIN_POOL_TVL_USD so $5k–$100k launch pools reach the launch gates.
      const minTvlUsd =
        prospectiveLane === "launch"
          ? (rt.config.launchScanMinTvlUsd ?? 5_000)
          : rt.config.minPoolTvlUsd;
      const volumeAuthReq = volumeAuthRequest("volume-auth", [
        {
          name: "prefilter",
          measured: hasMeasuredVolume(metrics),
          authMilli: volumeAuthMilliOf(metrics),
          floorMilli: volumeAuthFloorMilli(laneT.volumeAuthThreshold),
        },
      ]);
      const binUtilReq =
        metrics.binUtilizationActive !== undefined && metrics.binUtilizationTotal !== undefined
          ? binUtilizationRequest("bin-utilization", [
              {
                name: "prefilter",
                binKnown: metrics.binUtilizationKnown !== false,
                activeCount: metrics.binUtilizationActive,
                totalBins: metrics.binUtilizationTotal,
                thresholdBps: binUtilizationThresholdBps(laneT.minBinUtilization),
              },
            ])
          : null;
      const tvlReq = tvlThresholdRequest("tvl-threshold-prefilter", [
        {
          name: "prefilter",
          tvlMicro: usdFieldToMicroUsd(pool.tvlUsd, pool.tvlUsdMicro),
          floorMicro: usdToMicroUsd(minTvlUsd),
        },
      ]);
      const preFilterRequests: Array<BloodEntryKernelRequest<unknown>> = [volumeAuthReq, tvlReq];
      if (binUtilReq !== null) preFilterRequests.push(binUtilReq);
      const preFilterKernelResult = yield* failOpenPromise(
        "cycle.pre-filter-blood",
        () => runBloodEntryBatch(preFilterRequests, { pool: poolAddress }),
        () => null,
      );
      let preFilterKernel: PreFilterKernelDecisions;
      if (preFilterKernelResult !== null) {
        const volume = volumeAuthReq.read(preFilterKernelResult)["prefilter"];
        const bin =
          binUtilReq === null ? undefined : binUtilReq.read(preFilterKernelResult)["prefilter"];
        const tvl = tvlReq.read(preFilterKernelResult)["prefilter"];
        preFilterKernel = {
          volumeAuthRejected: volume?.fires,
          binUtilizationRejected: bin?.below,
          tvlRejected: tvl?.belowFloor ?? true,
        };
      } else {
        // Primary kernels unavailable: fail closed (reject the pool).
        preFilterKernel = {
          volumeAuthRejected: true,
          binUtilizationRejected: binUtilReq === null ? undefined : true,
          tvlRejected: true,
        };
      }
      const entryEligible = rt.strategy.passesPreFilter(
        pool,
        metrics.volumeAuthenticity,
        metrics.binUtilization,
        minTvlUsd,
        laneT.volumeAuthThreshold,
        laneT.minBinUtilization,
        hasMeasuredVolume(metrics),
        metrics.binUtilizationKnown,
        volumeAuthMilliOf(metrics),
        metrics.binUtilizationActive,
        metrics.binUtilizationTotal,
        preFilterKernel,
      );
      if (!entryEligible) {
        logger.debug("Pool failed entry pre-filter", {
          pool: poolAddress,
          reasons: preFilterFailures({
            tvlUsd: pool.tvlUsd,
            authScore: metrics.volumeAuthenticity,
            binUtilization: metrics.binUtilization,
            minTvlUsd,
            minAuthScore: laneT.volumeAuthThreshold,
            minBinUtilization: laneT.minBinUtilization,
            authKnown: hasMeasuredVolume(metrics),
            binUtilizationKnown: metrics.binUtilizationKnown,
            binUtilizationActive: metrics.binUtilizationActive,
            binUtilizationTotal: metrics.binUtilizationTotal,
            kernel: preFilterKernel,
          }),
        });
        // Deteriorating liquidity/volume must not suppress the very exits
        // that protect positions from that deterioration.
        if (!hotLaneOwnsPool && positionsForPool(rt.trackedPositions, poolAddress).length === 0) {
          return null;
        }
      }
      // Check memory for warnings. AX-PERF: the KNN recall (embedding +
      // expanding-window vec0 queries) only fed the deleted sync agent
      // prompt; the deterministic boolean is a SQL existence check and no
      // recall runs. Fail-open to false either way.
      const warnings: Array<{ category: string; createdAt: number }> = [];
      const hasRecentWarning =
        rt.recentWarningPools != null
          ? rt.recentWarningPools.has(poolAddress)
          : yield* rt.db
              .hasRecentPoolWarning(poolAddress, Date.now() - RECENT_WARNING_WINDOW_MS)
              .pipe(Effect.catch(() => Effect.succeed(false)));
      return { metrics, warnings, hasRecentWarning, entryEligible };
    });
  }

  return {
    findPendingProposal,
    parseAprObsRing,
    runnerAprMaxGapMs,
    recordRunnerAprObservation,
    trackRunnerApr,
    gatePoolQuality,
    ...statsOverlay,
    ...safetyScreening,
  };
}

export { needsFreshRunnerPrint } from "./live-pool-stats-overlay.js";
