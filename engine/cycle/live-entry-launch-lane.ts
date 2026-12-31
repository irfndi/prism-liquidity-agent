/** Launch/runner ENTER lane: drift + cap gates, sizing, allocation and ENTER dispatch. */

import { SOL_MINT } from "../constants.js";
import type { DexscreenerPoolStats } from "../contracts/market-and-external.js";
import {
  ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS,
  ENTRY_OVEREXTENSION_WINDOW_MS,
  resolveEntry1hPriceChangePct,
} from "../entry-overextension.js";
import { taggedExitReason } from "../exit-reason.js";
import { rangeActiveShare, resolveModeledBaseFeeRate, runnerNetAprPct } from "../fee-capture.js";
import { isStableOrSol } from "../market-gate.js";
import { getCachedRugCheckReport, type RugCheckReport } from "../rugcheck-service.js";
import type { TokenRiskSignal } from "../token-risk-service.js";
import { applyMintAuthorityRunnerCap, launchEntrySizeUsd } from "../launch-position.js";
import {
  DEFAULT_ROTATION_APR_MULT,
  DEFAULT_RUNNER_MIN_DRIFT_BINS,
  lowestAprHeldPosition,
  resolveRotationRunnerSizeUsd,
  shouldRotate,
} from "../market-runner.js";
import { resolveFrameValuedBins } from "./active-band-depth.js";
import { evaluateLaunchEntryNetGate } from "./entry-economic-gates.js";
import { entryPercentageCeilingUsdKernel } from "../blood-entry-kernels.js";
import {
  evaluatePerPoolAllocationKernel,
  WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
} from "../blood-policy-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import { isKnownFallingKnife } from "../scan-set.js";
import { SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT } from "../sol-bid-research.js";
import { entryConfidenceForMetrics } from "../strategy-service.js";
import { logger } from "./cycle-support.js";
import { resolveRunnerBandGeometry } from "./entry-geometry.js";
import {
  incumbentNetAprByPositionId,
  resolveLegRiskReason,
  resolveRotationAprMult,
  resolveRotationCosts,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import * as Effect from "effect/Effect";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import {
  resolveEmpiricalTimeInRangePct,
  resolvePositionRealizedTimeInRangePct,
} from "./runtime-lane-helpers.js";
import { readPreviousSnapshots } from "./snapshot-history.js";
import {
  effectiveMaxOpenPositions,
  launchPositionMaxSizeUsdFor,
  percentageEntryCeilingPctFor,
  runnerMaxSizeUsdFor,
} from "./runtime-capital.js";
import {
  capLaunchSizeToActiveDepth,
  capitalTicketCeilingUsd,
  consultTokenRisksFailOpen,
  runnerRotationSizeAllowed,
  type EnterLaneContext,
} from "./live-entry-lane-context.js";
import {
  EARLY_TOKEN_8GATE_TAG,
  evaluateLaunchEarlyToken8Gate,
  type EarlyToken8GateMintAuthorityView,
  type LaunchEarlyToken8GateResult,
} from "./early-token-8gate-adapter.js";

type LaunchEarlyToken8GateRejection = Extract<
  LaunchEarlyToken8GateResult,
  { readonly allowed: false; readonly kind: "rejected" }
>;

/** Injectable evaluator seam for the opt-in early-token 8-gate filter. */
export interface LaunchEarlyToken8GateDeps {
  readonly evaluate: typeof evaluateLaunchEarlyToken8Gate;
}

const DEFAULT_EARLY_TOKEN_8GATE_DEPS: LaunchEarlyToken8GateDeps = {
  evaluate: evaluateLaunchEarlyToken8Gate,
};

function readLaunchMintAuthorityFailOpen(
  rt: LiveProgramRuntime,
  mint: string,
): Effect.Effect<EarlyToken8GateMintAuthorityView | null, never> {
  return rt.adapter.getMintAuthorities(mint).pipe(Effect.catch(() => Effect.succeed(null)));
}

type EarlyToken8GateRugCheckMap = ReadonlyMap<string, Pick<RugCheckReport, "top10HolderPct">>;

interface EarlyToken8GateUpstreams {
  readonly riskByMint: ReadonlyMap<string, TokenRiskSignal>;
  readonly authX: EarlyToken8GateMintAuthorityView | null;
  readonly authY: EarlyToken8GateMintAuthorityView | null;
  readonly dexscreenerStats: DexscreenerPoolStats | null;
  readonly rugCheckReports: EarlyToken8GateRugCheckMap;
  readonly snapshotPriceChange1hPct: number | null;
}

/** Non-major legs the 8-gate upstream feeds inspect (SOL/stablecoins skipped). */
function earlyTokenNonMajorMints(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): ReadonlyArray<string> {
  const stablecoins = rt.config.stablecoinMints ?? new Set<string>();
  const mints: string[] = [];
  if (!isStableOrSol(frame.pool.tokenX, stablecoins)) mints.push(frame.pool.tokenX);
  if (!isStableOrSol(frame.pool.tokenY, stablecoins)) mints.push(frame.pool.tokenY);
  return mints;
}

function earlyTokenBaseFeeRate(frame: LivePoolFrame): number {
  return (
    resolveModeledBaseFeeRate({
      baseFeePct: frame.pool.baseFeePct,
      baseFeeRate: frame.pool.baseFeeRate,
      binStep: frame.pool.binStep,
    })?.rate ?? 0
  );
}

function fetchEarlyTokenDexTelemetryFailOpen(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<DexscreenerPoolStats | null, never> {
  if (rt.config.dexscreenerEnabled === false) return Effect.succeed(null);
  if (earlyTokenNonMajorMints(rt, frame).length === 0) return Effect.succeed(null);
  const client =
    rt.dexscreenerOption && rt.dexscreenerOption._tag === "Some"
      ? rt.dexscreenerOption.value
      : undefined;
  if (client === undefined) return Effect.succeed(null);
  return client
    .getPoolStats(frame.poolAddress, earlyTokenBaseFeeRate(frame))
    .pipe(Effect.catchCause(() => Effect.succeed(null)));
}

function fetchEarlyTokenRugCheckReportsFailOpen(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<EarlyToken8GateRugCheckMap, never> {
  return Effect.gen(function* () {
    const mints = earlyTokenNonMajorMints(rt, frame);
    if (mints.length === 0) return new Map();
    const baseUrl = rt.config.rugcheckApiUrl ?? "";
    const reports = yield* Effect.all(
      mints.map((mint) =>
        failOpenPromise(
          "cycle.early-token-8gate-rugcheck",
          () => getCachedRugCheckReport(mint, { baseUrl }),
          () => null,
        ).pipe(Effect.map((report) => ({ mint, report }))),
      ),
      { concurrency: 2 },
    );
    const byMint = new Map<string, Pick<RugCheckReport, "top10HolderPct">>();
    for (const { mint, report } of reports) {
      if (report !== null) byMint.set(mint, { top10HolderPct: report.top10HolderPct });
    }
    return byMint;
  });
}

function resolveEarlyTokenSnapshotGraceMs(scanIntervalMs: number): number {
  const intervalGraceMs =
    Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
      ? Math.min(scanIntervalMs, ENTRY_OVEREXTENSION_WINDOW_MS)
      : 0;
  return Math.max(ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS, intervalGraceMs);
}

type EarlyTokenSnapshotSide = "x" | "y" | null;

function earlyTokenSnapshotOrientation(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): EarlyTokenSnapshotSide {
  const stablecoins = rt.config.stablecoinMints ?? new Set<string>();
  const xNonMajor = !isStableOrSol(frame.pool.tokenX, stablecoins);
  const yNonMajor = !isStableOrSol(frame.pool.tokenY, stablecoins);
  // currentPrice is tokenY per tokenX: unambiguous only when exactly one leg is non-major.
  if (xNonMajor && !yNonMajor) return "x";
  if (yNonMajor && !xNonMajor) return "y";
  return null;
}

function resolveOrientedSnapshot1hChangePct(
  anchors: ReadonlyArray<{ readonly timestamp: number; readonly currentPrice: number }>,
  currentPrice: number,
  nowMs: number,
  graceMs: number,
  side: "x" | "y",
): number | null {
  if (side === "x") {
    return resolveEntry1hPriceChangePct({ anchors, currentPrice, nowMs, graceMs });
  }
  const invertedCurrent = 1 / currentPrice;
  if (!Number.isFinite(invertedCurrent) || !(invertedCurrent > 0)) return null;
  const invertedAnchors = anchors
    .filter((anchor) => Number.isFinite(anchor.currentPrice) && anchor.currentPrice > 0)
    .map((anchor) => ({ ...anchor, currentPrice: 1 / anchor.currentPrice }));
  return resolveEntry1hPriceChangePct({
    anchors: invertedAnchors,
    currentPrice: invertedCurrent,
    nowMs,
    graceMs,
  });
}

function readEarlyTokenSnapshotPriceChange1hPctFailOpen(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<number | null, never> {
  const side = earlyTokenSnapshotOrientation(rt, frame);
  if (side === null) return Effect.succeed(null);
  const db = rt.db;
  if (db === undefined) return Effect.succeed(null);
  if (db.getSnapshotPriceAnchors === undefined && db.getLightSnapshots === undefined) {
    return Effect.succeed(null);
  }
  const nowMs = frame.pool.timestamp;
  if (!Number.isFinite(nowMs) || !(frame.pool.currentPrice > 0)) return Effect.succeed(null);
  const graceMs = resolveEarlyTokenSnapshotGraceMs(rt.config.scanIntervalMs);
  const windowEndMs = nowMs - ENTRY_OVEREXTENSION_WINDOW_MS;
  return readPreviousSnapshots(db, frame.poolAddress, windowEndMs - graceMs, windowEndMs, 1).pipe(
    Effect.map((anchors) =>
      resolveOrientedSnapshot1hChangePct(anchors, frame.pool.currentPrice, nowMs, graceMs, side),
    ),
    Effect.catchCause(() => Effect.succeed(null)),
  );
}

function loadEarlyToken8GateUpstreams(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<EarlyToken8GateUpstreams, never> {
  return Effect.gen(function* () {
    const [riskByMint, authX, authY, dexscreenerStats, rugCheckReports, snapshotPriceChange1hPct] =
      yield* Effect.all(
        [
          consultTokenRisksFailOpen(frame.pool, rt.config),
          readLaunchMintAuthorityFailOpen(rt, frame.pool.tokenX),
          readLaunchMintAuthorityFailOpen(rt, frame.pool.tokenY),
          fetchEarlyTokenDexTelemetryFailOpen(rt, frame),
          fetchEarlyTokenRugCheckReportsFailOpen(rt, frame),
          readEarlyTokenSnapshotPriceChange1hPctFailOpen(rt, frame),
        ],
        { concurrency: 6 },
      );
    return {
      riskByMint,
      authX,
      authY,
      dexscreenerStats,
      rugCheckReports,
      snapshotPriceChange1hPct,
    };
  });
}

function recordEarlyToken8GateRejection(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  verdict: LaunchEarlyToken8GateRejection,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    logger.info(
      `${EARLY_TOKEN_8GATE_TAG} Rejecting launch ENTER ${frame.poolAddress} — ${verdict.reason}`,
    );
    yield* rt.audit
      .recordDecision({
        timestamp: Date.now(),
        cycleId: frame.cycleId,
        poolAddress: frame.poolAddress,
        action: "ENTER",
        confidence: 0,
        reasoning: verdict.reason,
        metrics: frame.metrics,
        riskResult: { approved: false, reason: verdict.reason },
        executed: false,
        paperTrading: rt.config.paperTrading,
      })
      .pipe(Effect.catch(() => Effect.void));
    return true;
  });
}

/**
 * Opt-in paper-only early-token 8-gate discovery filter (Issue #554 Track 1
 * M0). Runs only when `EARLY_TOKEN_8GATE_ENABLED=true`; when disabled it is
 * fully inert. ENTER-only: EXIT/REBALANCE/cooldowns are never touched.
 */
function checkLaunchEarlyToken8Gate(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  deps: LaunchEarlyToken8GateDeps,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    if (rt.config.earlyToken8GateEnabled !== true) return false;
    const discovered =
      rt.launchRankedByAddress.get(frame.poolAddress)?.pool ??
      rt.marketRankedByAddress.get(frame.poolAddress)?.pool ??
      null;
    const upstreams = yield* loadEarlyToken8GateUpstreams(rt, frame);
    const verdict = deps.evaluate({
      pool: frame.pool,
      datapiStats: frame.datapiStats,
      discovered,
      tokenRiskSignals: upstreams.riskByMint,
      mintAuthorities: { tokenX: upstreams.authX, tokenY: upstreams.authY },
      stablecoinMints: rt.config.stablecoinMints ?? new Set<string>(),
      dexscreenerStats: upstreams.dexscreenerStats,
      rugCheckReports: upstreams.rugCheckReports,
      snapshotPriceChange1hPct: upstreams.snapshotPriceChange1hPct,
      nowMs: Date.now(),
    });
    if (verdict.allowed) return false;
    if (verdict.kind === "invalid-config") {
      // Configuration error, not a candidate verdict: fail closed without
      // polluting the ENTER decision audit trail as if the token failed.
      logger.warn(
        `${EARLY_TOKEN_8GATE_TAG} Invalid gate configuration for ${frame.poolAddress} — failing closed without ENTER audit: ${verdict.reason}`,
      );
      return true;
    }
    return yield* recordEarlyToken8GateRejection(rt, frame, verdict);
  });
}

function incumbentTimeInRangeByPositionId(
  rt: LiveProgramRuntime,
): Effect.Effect<Map<string, number>, never> {
  return Effect.gen(function* () {
    const timeInRange = new Map<string, number>();
    for (const incumbent of rt.trackedPositions.values()) {
      const realized = yield* failOpenPromise(
        "cycle.launch-lane-realized-time-in-range",
        () => resolvePositionRealizedTimeInRangePct(rt, incumbent.positionId),
        () => null,
      );
      if (realized !== null) {
        timeInRange.set(incumbent.positionId, realized);
        continue;
      }
      const series = rt.binHistory.get(incumbent.poolAddress) ?? [];
      const halfWidth = Math.max(1, Math.floor((incumbent.upperBinId - incumbent.lowerBinId) / 2));
      timeInRange.set(incumbent.positionId, resolveEmpiricalTimeInRangePct(rt, series, halfWidth));
    }
    return timeInRange;
  });
}

export function runLaunchLaneStage(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
  lane: EnterLaneContext,
  enterGateRejected: boolean,
  deps: LaunchEarlyToken8GateDeps = DEFAULT_EARLY_TOKEN_8GATE_DEPS,
): Effect.Effect<boolean, never> {
  // ── Launch ENTER (Launch Mode v2) ─────────────────────────────
  // Moved intact from the ENTER slot; motivates in code comments below.
  // Rotation (market-runner lane only): the portfolio is full and a much
  // hotter runner is available — exit the LOWEST-APR held position so the
  // freed slot admits the runner next cycle. Fire-and-forget: the ENTER
  // is still consumed this cycle.
  function maybeRotateForRunnerLaunch(portfolioFull: boolean): Effect.Effect<void, never> {
    if (!portfolioFull) return Effect.void;
    return Effect.gen(function* () {
      if (
        portfolioFull &&
        rt.config.marketScanRotationEnabled === true &&
        frame.isMarketRunner(frame.poolAddress)
      ) {
        const rotationCosts = resolveRotationCosts(
          rt.config.feeCaptureHarvestCostUsd,
          rt.config.feeCaptureConversionCostPct,
          rt.config.minYieldExitAgeMs,
        );
        const runnerPoolExposureUsd = Array.from(rt.trackedPositions.values())
          .filter((p) => p.poolAddress === frame.poolAddress)
          .reduce((sum, p) => sum + p.currentValueUsd, 0);
        const rawRunnerSizeUsd = resolveRotationRunnerSizeUsd({
          walletBalanceUsd: frame.walletBalanceUsd,
          poolTvlUsd: frame.pool.tvlUsd,
          maxSizeUsd: yield* failOpenPromise(
            "cycle.launch-lane-cap-blood",
            () => launchPositionMaxSizeUsdFor(rt, frame.portfolioValueUsd),
            () => rt.config.launchPositionMaxSizeUsd ?? 100,
          ),
          portfolioValueUsd: frame.portfolioValueUsd,
          poolExposureUsd: runnerPoolExposureUsd,
          maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
          walletFraction: rt.config.entrySizeWalletFraction,
          tvlFraction: rt.config.entrySizeTvlFraction,
        });
        const runnerSizeUsd =
          lane.depthCapUsd === null
            ? rawRunnerSizeUsd
            : Math.min(rawRunnerSizeUsd, lane.depthCapUsd);
        if (!(yield* runnerRotationSizeAllowed(rt, frame, runnerSizeUsd))) return;
        const harvestCostUsd = rotationCosts.harvestCostUsd;
        const conversionCostPct = rotationCosts.conversionCostPct;

        // Select the incumbent by the same NET fee APR used in the
        // superiority comparison. Gross pool APR can pick the wrong
        // position when fixed harvest costs make a small position's
        // net return worse than a larger position with a higher headline
        // APR. Only Data-API-measured incumbent APRs are eligible.
        const incumbentTimeInRange = yield* incumbentTimeInRangeByPositionId(rt);
        const incumbentNetAprs = incumbentNetAprByPositionId(
          rt.trackedPositions.values(),
          frame.poolAddress,
          rt.poolFeeAprByAddress,
          harvestCostUsd,
          conversionCostPct,
          (incumbent) => incumbentTimeInRange.get(incumbent.positionId) ?? 0,
        );
        const worst = lowestAprHeldPosition(
          Array.from(rt.trackedPositions.values(), (p) => ({
            positionId: p.positionId,
            poolAddress: p.poolAddress,
            openedAt: p.timestamp,
          })),
          rt.poolFeeAprByAddress,
          frame.poolAddress, // never rotate out of the candidate runner
          // Economic-exit maturity gate: a minutes-old entry is
          // never a rotation target (same MIN_YIELD_EXIT_AGE_MS
          // class as the yield-regression exit).
          {
            minAgeMs: rotationCosts.minAgeMs,
            nowMs: Date.now(),
            selectionScoreByPositionId: incumbentNetAprs,
          },
        );
        if (worst) {
          // G3 net-fee comparison: candidate and incumbent both use
          // pool TVL, conversion cost and harvest cost. The candidate
          // share is the measured active-bin share when valued bins are
          // available (capped concentration ≤ 5× otherwise) instead of
          // the flat size/TVL slice that ignored active-bin depth.
          const rotationBand = resolveRunnerBandGeometry(
            rt.config,
            frame.pool.binStep,
            frame.bloodEntryKernels,
          );
          // Infeasible approved band (paper SOL deep-bid research): the
          // challenger entry will be rejected as un-fundable as approved,
          // so never rotate a real incumbent out for it — and never
          // estimate its time-in-range from the normal half-width.
          if (!rotationBand.ok) return;
          const runnerTimeInRangePct = resolveEmpiricalTimeInRangePct(
            rt,
            frame.recentBins,
            rotationBand.halfWidthBins,
          );
          const valuedBins = yield* resolveFrameValuedBins(rt, frame);
          const runnerShareEstimate = rangeActiveShare({
            positionSizeUsd: runnerSizeUsd,
            poolTvlUsd: frame.pool.tvlUsd,
            binStep: frame.pool.binStep,
            activeBinId: frame.pool.activeBinId,
            lowerBinId: frame.pool.activeBinId - rotationBand.halfWidthBins,
            upperBinId: frame.pool.activeBinId + rotationBand.halfWidthBins,
            valuedBins,
          });
          const runnerNetApr = runnerNetAprPct({
            grossAprPct: frame.poolFeeAprPct,
            poolTvlUsd: frame.pool.tvlUsd,
            shareEstimate: runnerShareEstimate,
            harvestCostUsd,
            conversionCostPct,
            positionSizeUsd: runnerSizeUsd,
            timeInRangePct: runnerTimeInRangePct,
          });
          const incumbentNetApr = worst.feeAprPct;
          const rotationAprMult = resolveRotationAprMult(
            frame.runnerAprOutlier,
            rt.config.marketScanRotationAprMult,
          );
          if (
            shouldRotate(
              runnerNetApr,
              {
                positionId: worst.positionId,
                poolAddress: worst.poolAddress,
                feeAprPct: incumbentNetApr,
                tvlUsd: worst.tvlUsd,
              },
              rotationAprMult,
            )
          ) {
            frame.rawDecisions.push({
              action: "EXIT",
              poolAddress: worst.poolAddress,
              positionId: worst.positionId,
              confidence: 1,
              reasoning: taggedExitReason(
                "rotation",
                `runner net ${runnerNetApr.toFixed(0)}% APR >= ${(rotationAprMult ?? DEFAULT_ROTATION_APR_MULT).toFixed(0)}x held net ${incumbentNetApr.toFixed(0)}%`,
              ),
            });
            // G2 rotation arm (TTL): the EXIT executes only while
            // the arm is fresh and the runner still qualifies —
            // cancel-and-preserve when the challenger evaporates.
            yield* rt.db
              .setMetadata(
                `rotarm:${worst.poolAddress}`,
                JSON.stringify({
                  runner: frame.poolAddress,
                  at: Date.now(),
                  apr: frame.poolFeeAprPct,
                  timeInRangePct: runnerTimeInRangePct,
                }),
              )
              .pipe(Effect.catch(() => Effect.void));
          }
        }
      }
    });
  }

  // Launch gates: drift floor + cap (with rotation) for the drift-exempt lane.
  function checkLaunchGates(
    isLaunchPool: boolean,
    openLaunchPositions: number,
    launchMaxOpenPositions: number,
  ): Effect.Effect<boolean, never> {
    if (!isLaunchPool) return Effect.succeed(false);
    return Effect.gen(function* () {
      const totalOpenPositions = rt.trackedPositions.size;
      const portfolioFull = totalOpenPositions >= effectiveMaxOpenPositions(rt);
      // [launch-drift-gate] a launch/runner candidate that is itself
      // a sustained decliner is rejected with an explicit audit row —
      // the same drift floor the normal lane enforces, applied to the
      // drift-exempt launch lane. A young pool can absolutely already
      // be bleeding for hours (the 2026-08 5A15QU field incident: a
      // 24h-old pool at −20 bins tripped the daily drawdown pause),
      // and the launch timebox is not a momentum filter. Unknown
      // drift (cold start, <2 bin snapshots) fails OPEN — a young
      // pool with no history cannot prove a decline — EXCEPT the AX-X
      // falling-knife case: unknown drift but a known ~24h snapshot
      // drop beyond the floor on a non-major pool still rejects.
      function checkLaunchDriftGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          // AX-X falling knife (same narrow rule as the runner gate):
          // unknown bin drift + known ~24h drop beyond the floor on a
          // non-major pool rejects even though drift alone fails open.
          const knownKnife = isKnownFallingKnife({
            driftKnown: frame.recentBins.length >= 2,
            changePct: frame.known24hPriceChangePct,
            hasNonMajorLeg: frame.poolHasNonMajorLeg,
          });
          const driftBreached =
            frame.netDriftBins <
            (rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS);
          if (!(rt.config.launchScanEnabled === true && (driftBreached || knownKnife))) {
            return false;
          }
          const knifeReason =
            frame.known24hPriceChangePct !== null
              ? `known 24h change ${(frame.known24hPriceChangePct * 100).toFixed(1)}%`
              : "unknown";
          logger.info(
            `[launch-drift-gate] Rejecting launch ENTER ${frame.poolAddress} — net drift ${frame.netDriftBins} bins (floor ${rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}), ${knifeReason}`,
          );
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[launch-drift-gate] launch net drift ${frame.netDriftBins} bins below ${rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS} — sustained decliner, not a dip${knownKnife ? `; drift unknown but ${knifeReason} on a non-major pool (falling knife)` : ""}`,
              metrics: frame.metrics,
              riskResult: {
                approved: false,
                reason: `[launch-drift-gate] drift ${frame.netDriftBins} < ${rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS}`,
              },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      if (yield* checkLaunchDriftGate()) return true;
      // The opt-in early-token 8-gate filter runs BEFORE the cap/rotation
      // branch: a challenger the 8-gate filter rejects must NEVER rotate a
      // real incumbent out or write `rotarm:` metadata. When the flag is
      // disabled this is an inert `false` (existing gate order untouched).
      if (yield* checkLaunchEarlyToken8Gate(rt, frame, deps)) return true;
      if (openLaunchPositions >= launchMaxOpenPositions || portfolioFull) {
        // Two triggers share this branch: the launch cap being full,
        // or the portfolio-wide cap being full. The audit row below
        // names WHICH one fired — a bare "0 launch positions >= 2"
        // line when the real trigger was portfolio-full sent the
        // 2026-08-21 forensics down the wrong path.
        const launchCapFull = openLaunchPositions >= launchMaxOpenPositions;
        // Rotation (market-runner lane only): the portfolio is full
        // and a much hotter runner is available — exit the LOWEST-
        // APR held position so the freed slot admits the runner next
        // cycle. This is the "hold high-yield INSTEAD of flat
        // majors" mechanism: rotating existing exposure, never
        // adding. The exit is deterministic (confidence 1) and the
        // ENTER is still consumed this cycle (no exit-and-reenter in
        // one pass).
        yield* maybeRotateForRunnerLaunch(portfolioFull);
        // Launch cap full: reject the ENTER for this pool — it must
        // NOT fall through to the normal lane, which would size it
        // with the uncapped normal entry sizing.
        const launchBlockReason = launchCapFull
          ? `${openLaunchPositions} launch positions >= cap ${launchMaxOpenPositions}`
          : `portfolio full ${totalOpenPositions}/${effectiveMaxOpenPositions(rt)}`;
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[launch-cap] ${launchBlockReason} — no launch slot`,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: `[launch-cap] ${launchBlockReason}`,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      }
      return false;
    });
  }

  // Launch dispatch: sizing + allocation + net-gate + token-risk + ENTER push.
  function recordSolBidResearchEntryReject(
    reason: string,
  ): Effect.Effect<{ readonly rejected: true; readonly tag: string }, never> {
    return Effect.gen(function* () {
      logger.info(reason, { pool: frame.poolAddress });
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning: reason,
          metrics: frame.metrics,
          riskResult: { approved: false, reason },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return { rejected: true, tag: "" } as const;
    });
  }

  function resolveSolBidResearchEntryGate(): Effect.Effect<
    { readonly rejected: boolean; readonly tag: string },
    never
  > {
    if (!frame.solBidResearch) return Effect.succeed({ rejected: false, tag: "" });
    if (frame.pool.tokenY !== SOL_MINT) {
      return recordSolBidResearchEntryReject(
        `[sol-bid-research] ENTER skipped — quote leg ${frame.pool.tokenYSymbol} (${frame.pool.tokenY}) is not SOL; the deep-bid lane is SOL-quoted only`,
      );
    }
    const band = resolveRunnerBandGeometry(rt.config, frame.pool.binStep, frame.bloodEntryKernels);
    if (!band.ok) {
      return recordSolBidResearchEntryReject(`[sol-bid-research] ENTER skipped — ${band.reason}`);
    }
    const researchBand = band.researchBand;
    if (researchBand === null) return Effect.succeed({ rejected: false, tag: "" });
    const depthPct = (
      (rt.config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT) * 100
    ).toFixed(0);
    const feasibility = researchBand.onchainFeasible ? "" : " live-infeasible>70";
    return Effect.succeed({
      rejected: false,
      tag: ` [sol-bid-research depth=${depthPct}% width=${researchBand.binCount} bins${feasibility}]`,
    });
  }

  function dispatchLaunchEnter(): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      const solBidGate = yield* resolveSolBidResearchEntryGate();
      if (solBidGate.rejected) return true;
      const solBidReasonTag = solBidGate.tag;
      const rawLaunchSizeUsd = launchEntrySizeUsd({
        walletUsd: frame.walletBalanceUsd,
        poolTvlUsd: frame.pool.tvlUsd,
        maxSizeUsd: yield* failOpenPromise(
          "cycle.launch-lane-cap-blood",
          () => launchPositionMaxSizeUsdFor(rt, frame.portfolioValueUsd),
          () => rt.config.launchPositionMaxSizeUsd ?? 100,
        ),
        walletFraction: rt.config.entrySizeWalletFraction,
        tvlFraction: rt.config.entrySizeTvlFraction,
      });
      const launchDepth = capLaunchSizeToActiveDepth({
        rawSizeUsd: rawLaunchSizeUsd,
        depthCapUsd: lane.depthCapUsd,
      });
      const depthCappedLaunchSizeUsd = launchDepth.sizeUsd;
      const activeDepthTag = launchDepth.tag;
      // [mint-authority-cap] AX-R: a runner entry exempted past the
      // renounce gate (live mint authority on a non-trusted leg) is
      // size-capped; a zero cap rejects rather than clamping to a
      // zero-size entry. Non-exempt pools are untouched. Null = the
      // rejection was audited and the slot is consumed.
      function checkMintAuthorityCap(
        rawSizeUsd: number,
      ): Effect.Effect<{ sizeUsd: number; tag: string } | null, never> {
        return Effect.gen(function* () {
          const capUsd = yield* failOpenPromise(
            "cycle.runner-lane-cap-blood",
            () => runnerMaxSizeUsdFor(rt, frame.portfolioValueUsd),
            () => rt.config.marketScanMintAuthorityRunnerMaxSizeUsd ?? 25,
          );
          const mintCap = applyMintAuthorityRunnerCap(
            rawSizeUsd,
            frame.mintAuthorityRunnerExempt,
            capUsd,
          );
          if (mintCap.rejected) {
            logger.info(
              `[mint-authority-cap] Rejecting mint-authority-exempt runner ENTER ${frame.poolAddress} — cap is ${capUsd} (0 disables the exemption)`,
            );
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning:
                  "[mint-authority-cap] Mint-authority-exempt runner entry rejected — MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD is 0",
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: "[mint-authority-cap] cap 0 disables the mint-authority runner exemption",
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return null;
          }
          if (mintCap.clamped) {
            logger.info(
              `[mint-authority-cap] Clamping mint-authority-exempt runner entry ${frame.poolAddress} $${rawSizeUsd.toFixed(0)} -> $${mintCap.sizeUsd.toFixed(0)}`,
            );
          }
          return {
            sizeUsd: mintCap.sizeUsd,
            tag: mintCap.clamped ? " [mint-authority-cap]" : "",
          };
        });
      }

      const mintCapResult = yield* checkMintAuthorityCap(depthCappedLaunchSizeUsd);
      if (mintCapResult === null) return true;
      const launchSizeUsd = mintCapResult.sizeUsd;
      if (launchSizeUsd <= 0) {
        // Degenerate sizing (zero TVL or wallet) — no entry.
        // Consume the slot so the normal lane cannot substitute
        // its own sizing for a launch-gated pool.
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: "[launch-size] Launch entry size rounds to zero",
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: "[launch-size] Launch entry size rounds to zero",
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      } else {
        const launchAllocationInput = {
          proposedDepositUsd: launchSizeUsd,
          portfolioValueUsd: frame.portfolioValueUsd,
          openPositions: frame.openPositions,
          maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
          maxOpenPositions: effectiveMaxOpenPositions(rt),
          poolAddress: frame.poolAddress,
          maxPositionsPerPool: rt.config.maxPositionsPerPool,
        };
        const launchAllocation = yield* failOpenPromise(
          "live-entry.launch-allocation-blood",
          () =>
            evaluatePerPoolAllocationKernel(launchAllocationInput, {
              pool: frame.poolAddress,
            }),
          () => WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
        );
        if (!launchAllocation.approved) {
          logger.info(
            `[launch-alloc-gate] Skipping launch ENTER ${frame.poolAddress} — ${launchAllocation.reason}`,
          );
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[launch-alloc-gate] ${launchAllocation.reason}`,
              metrics: frame.metrics,
              riskResult: {
                approved: false,
                reason: `[launch-alloc-gate] ${launchAllocation.reason}`,
              },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        } else {
          // [entry-net-gate] ENTER-side feasibility for the
          // runner/hot lane: a candidate must clear its net-daily
          // yield floor AFTER churn/IL/swap cost BEFORE entering —
          // otherwise we spend an entry+exit round-trip to discover
          // the pool doesn't pay for its own churn (the deep-but-slow
          // pool thrash). This is the mirror of the [net-bleed] EXIT
          // guard: measured fees only (runner pools are datapi-only
          // via `statsSource === "datapi"`); fails open does not
          // block when the fees are unmeasured or the runner lane is
          // off, so legacy/non-runner entries are unaffected.
          // Evaluate the net-yield floor against the FINAL launch size:
          // allocation headroom plus the global MAX_ENTRY_SIZE_PCT cap
          // applied in the shared execution tail. Fixed harvest costs
          // make a percentage-scaled-down entry less economical than
          // the pre-cap proposal, so gating on the uncapped size could
          // admit a negative-net-yield entry.
          // AX-CAP: the derived ticket belongs in that FINAL size too. It
          // is applied HERE, before the net gate, because the shared tail
          // clamp runs after this point — gating on a size the clamp would
          // then shrink would approve an entry at a ticket that never gets
          // funded, and net yield per dollar falls with size (the harvest
          // cost is fixed). Clamping first keeps the floor evaluated
          // against the size that is actually deployed.
          const launchCeilingPct = percentageEntryCeilingPctFor(rt, frame.portfolioValueUsd);
          const launchSizeCappedUsd = yield* failOpenPromise(
            "launch.percentage-ceiling-blood",
            () =>
              entryPercentageCeilingUsdKernel(
                launchAllocation.adjustedDepositUsd,
                frame.portfolioValueUsd,
                launchCeilingPct,
              ),
            () => launchAllocation.adjustedDepositUsd,
          );
          const finalLaunchSizeUsd = Math.min(
            launchSizeCappedUsd,
            capitalTicketCeilingUsd(rt, frame.portfolioValueUsd),
          );
          if ((yield* evaluateLaunchEntryNetGate(rt, frame, finalLaunchSizeUsd)).blocked) {
            return true;
          }

          // [token-risk] launch ENTER gate — the same advisory overlay
          // as the normal lane: blocks when either leg carries a hard
          // risk signal; unknown/disabled/failed signals never block.
          function checkLaunchTokenRisk(): Effect.Effect<boolean, never> {
            return Effect.gen(function* () {
              if (!tokenRiskScreeningEnabled(rt.config)) return false;
              const launchRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
              const launchRiskReasons = [
                resolveLegRiskReason(launchRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
                resolveLegRiskReason(launchRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
              ].filter((reason): reason is string => reason !== null);
              if (launchRiskReasons.length === 0) return false;
              yield* rt.audit
                .recordDecision({
                  timestamp: Date.now(),
                  cycleId: frame.cycleId,
                  poolAddress: frame.poolAddress,
                  action: "ENTER",
                  confidence: 0,
                  reasoning: `[token-risk] ${launchRiskReasons.join("; ")} — launch ENTER blocked`,
                  metrics: frame.metrics,
                  riskResult: {
                    approved: false,
                    reason: `[token-risk] ${launchRiskReasons.join("; ")}`,
                  },
                  executed: false,
                  paperTrading: rt.config.paperTrading,
                })
                .pipe(Effect.catch(() => Effect.void));
              return true;
            });
          }

          if (yield* checkLaunchTokenRisk()) return true;
          const launchEntryStrategySpec = frame.solBidResearch
            ? "spot"
            : yield* failOpenPromise(
                "cycle.launch-entry-strategy-blood",
                () =>
                  rt.resolveEntryStrategySpec(
                    rt.config.launchEntryStrategyType ?? rt.config.entryStrategyType,
                    frame.volatilityStddev,
                    rt.config.volatilityExitStddev,
                    frame.netDriftBins,
                    undefined,
                    undefined,
                    frame.pool.binStep,
                    rt.config.volatilityExitPriceBps,
                    rt.config.volatilityExitStddev,
                  ),
                () => "spot" as const,
              );
          frame.rawDecisions.push({
            action: "ENTER",
            poolAddress: frame.poolAddress,
            // Static formula (confBoost 0 — launch keeps no momentum
            // vote), but provenance-aware: launch pools are datapi in
            // practice, yet a modeled ratio must never vote here.
            confidence: entryConfidenceForMetrics(frame.metrics, { confBoost: 0 }),
            reasoning: `Launch: launch-gated hot pool — time-boxed entry, $${finalLaunchSizeUsd.toFixed(0)}${mintCapResult.tag}${activeDepthTag}${solBidReasonTag}`,
            positionSizeUsd: finalLaunchSizeUsd,
            positionMode: "launch",
            // Lane-local deposit shape (LAUNCH_ENTRY_STRATEGY_TYPE,
            // defaulting to the global ENTRY_STRATEGY_TYPE): the
            // execution tail honors per-decision specs, so launch
            // runners can run a different curve than the normal lane
            // in the same process. Research lane forces flat spot.
            entryStrategySpec: launchEntryStrategySpec,
          });
          // Consume the ENTER slot: the launch branch pushed the
          // decision, so the normal ENTER below must not duplicate.
          return true;
        }
      }
    });
  }

  function evaluateLaunchEnter(
    enterGateRejected: boolean,
    isLaunchPool: boolean,
    openLaunchPositions: number,
    launchMaxOpenPositions: number,
  ): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    return Effect.gen(function* () {
      const gatesRejected = yield* checkLaunchGates(
        isLaunchPool,
        openLaunchPositions,
        launchMaxOpenPositions,
      );
      if (gatesRejected) return true;
      if (!isLaunchPool) return false;
      return yield* dispatchLaunchEnter();
    });
  }

  const openLaunchPositions = Array.from(rt.trackedPositions.values()).filter(
    (p) => p.positionMode === "launch",
  ).length;
  const launchMaxOpenPositions = rt.config.launchMaxOpenPositions ?? 3;
  const isLaunchPool =
    (rt.config.launchScanEnabled === true &&
      rt.config.launchExecutionEnabled === true &&
      rt.launchScanPools.has(frame.poolAddress)) ||
    frame.isMarketRunner(frame.poolAddress);
  return evaluateLaunchEnter(
    enterGateRejected,
    isLaunchPool,
    openLaunchPositions,
    launchMaxOpenPositions,
  );
}
