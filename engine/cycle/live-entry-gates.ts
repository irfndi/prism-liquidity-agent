/**
 * ENTER-slot eligibility, wallet/backoff/cooldown/churn/token/wash gates,
 * fallen-angel ENTER and enter quality gates extracted from program.ts.
 */

import { feesMeasuredOf } from "../fee-known-replay.js";
import {
  evaluateChurnGuard,
  resolveEffectiveDailyChurnCap,
  selectLatestClosedPnl,
  utcDayStart,
} from "../churn-guard.js";
import { resolveMarketStagePosture } from "../market-stage-policy.js";
import {
  checkUtcSessionWindow,
  formatUtcClock,
  formatUtcSessionWindow,
} from "../entry-session-gate.js";
import { computeEntrySizeUsd, resolveEntrySizeActiveBinDepthFraction } from "../entry-sizing.js";
import { activeDepthCapUsdKernel } from "../blood-policy-gates.js";
import { resolveLpEntrySizingCaps } from "../lp-position-sizing.js";
import { tokenFailureBlockMints } from "../execution-helpers.js";
import {
  DEFAULT_RUNNER_MIN_DRIFT_BINS,
  runnerDriftGateRejects,
  runnerDriftRejectionText,
} from "../market-runner.js";
import {
  evaluatePerPoolAllocationKernel,
  laneCapAllowsKernel,
  WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
} from "../blood-policy-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  feeVolatilityVerdict,
  type FeeVolatilityInput,
  type FeeVolatilityVerdict,
} from "../fee-volatility.js";
import { FALLING_KNIFE_DROP_PCT, isKnownFallingKnife } from "../scan-set.js";
import {
  ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS,
  ENTRY_OVEREXTENSION_WINDOW_MS,
  evaluateEntryOverextension,
  resolveEntry1hPriceChangePct,
} from "../entry-overextension.js";
import { readPreviousSnapshots } from "./snapshot-history.js";
import {
  FALLING_KNIFE_COOLDOWN_MS,
  FALLING_KNIFE_HYSTERESIS_PCT,
  formatFallingKnifeGateMessage,
  type FallingKnifeGateMessage,
} from "../falling-knife.js";
import {
  evaluateFallingKnifeHysteresisKernel,
  type FallingKnifeGateOutcome,
} from "./falling-knife-kernels.js";
import {
  CANDIDATE_BIN_UTILIZATION_THRESHOLD_BPS,
  DEFAULT_MAX_NEGATIVE_DRIFT_BINS,
  computeConcentrationMultiplier,
} from "../strategy-service.js";
import {
  driftEnterGateRejected,
  evaluateEnterCandidateVerdict,
  feeIlEnterFloorRejected,
  type EnterCandidateKernelDecisions,
} from "./decide-pool.js";
import { resolveTaEntryDip } from "../ta-signals.js";
import { serializeTpLadder } from "../tp-ladder.js";
import { resolveActiveBandDepthUsd } from "./active-band-depth.js";
import { findBlockedToken } from "./token-block-stage.js";
import {
  resolveSolBidBand,
  solBidBandCandidate,
  SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
} from "../sol-bid-research.js";
import { evaluateTaEnterBlocked } from "./blood-ta-enter-guard.js";
import {
  resolveBloodOrchestratorCandidateGate,
  resolveBloodOrchestratorEnterQuality,
  resolveBloodOrchestratorWeightedScore,
} from "./blood-orchestrator-shadow.js";
import { candidateGateInputFromContext } from "../blood-candidate-gates.js";
import { evaluateWeightedScoreOracle } from "../blood-weighted-score.js";
import {
  emptyEnterQualityGates,
  evaluateEnterQualityOracle,
  type EnterQualityGates,
} from "../blood-enter-quality.js";
import {
  evaluateFeeIlCandidateLegKernel,
  evaluateFeeIlEnterBlockedKernel,
} from "../blood-fee-il-kernels.js";
import {
  binUtilizationRequest,
  entryBandRequest,
  runnerProvenanceRequest,
  runBloodEntryBatch,
  solBidEntryRequest,
  solBidLaneRequest,
  tvlThresholdRequest,
  volumeAuthRequest,
  type BinUtilizationDecision,
  type BloodEntryKernelRequest,
  type TvlThresholdDecision,
  type VolumeAuthDecision,
} from "../blood-entry-kernels.js";
import { solBidWidthOkKernel } from "../blood-entry-subkernels.js";
import { clampRunnerHalfWidth, resolveRunnerDipOffset } from "./entry-geometry.js";
import { logger, poolCooldownKernelFailures, poolCooldownWriteFailures } from "./cycle-support.js";
import { evaluateLvrFeeHurdleGate } from "./entry-economic-gates.js";
import { consultTokenRisksFailOpen } from "./live-entry-lane-context.js";
import {
  resolveFallenAngelLadder,
  resolveLegRiskReason,
  resolveNormalEntryConfidence,
  tokenRiskScreeningEnabled,
} from "./program-policy.js";
import * as Effect from "effect/Effect";
import type { ChurnEntry } from "../churn-guard.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { poolHasStaleRead } from "./pool-frame-helpers.js";
import { effectiveMaxOpenPositions, entryFloorUsd, maxEntrySizeUsdFor } from "./runtime-capital.js";

/**
 * True when this pool-cycle can consume the runner-lane geometry decisions:
 * either a runner/sol-bid entry feature is configured or a held launch/runner
 * position may need rebalance/chase/relist geometry. Pools outside those lanes
 * skip the primary batch entirely so the common normal-lane cycle pays no
 * worker round-trip.
 */
export function needsBloodEntryGeometry(rt: LiveProgramRuntime, frame: LivePoolFrame): boolean {
  return (
    rt.config.launchRunnerModeEnabled === true ||
    rt.config.solBidResearchEnabled === true ||
    rt.config.marketScanRunnerEnabled === true ||
    frame.poolPositions.some(
      (position) => position.launchRunner === true || position.positionMode === "launch",
    )
  );
}

/**
 * Blood-primary entry-geometry decisions (`runner-guards` provenance,
 * `sol-bid` research-lane active, `entry-band` fit). Loaded once per
 * pool-cycle before Phase 2 so runner rebalance/chase/relist geometry and the
 * ENTER dispatch share the same kernel verdicts. The three families fail
 * closed to their policy values when the worker is absent.
 */
export function loadBloodEntryGeometryKernelDecisions(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const runnerReq = runnerProvenanceRequest("runner-provenance", [
      {
        name: "launch",
        modeEnabled: rt.config.launchRunnerModeEnabled === true,
        isLaunch: true,
        inLaunchScan: rt.launchScanPools.has(frame.poolAddress),
        runner: frame.isMarketRunner(frame.poolAddress),
      },
      {
        name: "not-launch",
        modeEnabled: rt.config.launchRunnerModeEnabled === true,
        isLaunch: false,
        inLaunchScan: rt.launchScanPools.has(frame.poolAddress),
        runner: frame.isMarketRunner(frame.poolAddress),
      },
    ]);
    const solBidReq = solBidLaneRequest("sol-bid", [
      {
        name: "lane",
        enabled: rt.config.solBidResearchEnabled === true,
        paper: rt.config.paperTrading === true,
      },
    ]);
    const solBidConfigEnabled =
      rt.config.solBidResearchEnabled === true && rt.config.paperTrading === true;
    const solBidInput = {
      binStep: frame.pool.binStep,
      depthPct: rt.config.solBidResearchDepthPct ?? SOL_BID_RESEARCH_DEFAULT_DEPTH_PCT,
      maxWidthBins: Math.max(3, Math.floor(rt.config.maxRebalanceRangeBins ?? 200) + 1),
    };
    const solBidCandidate = solBidConfigEnabled ? solBidBandCandidate(solBidInput) : null;
    const solBidWidthOk =
      solBidCandidate === null
        ? false
        : yield* failOpenPromise(
            "cycle.sol-bid-width-blood",
            () => solBidWidthOkKernel(solBidCandidate.binCount, solBidCandidate.maxWidthBins),
            () => false,
          );
    const solBidBand = solBidConfigEnabled
      ? resolveSolBidBand(
          solBidInput,
          (requiredBinCount, cap) =>
            solBidCandidate !== null &&
            solBidCandidate.binCount === requiredBinCount &&
            solBidCandidate.maxWidthBins === cap &&
            solBidWidthOk,
        )
      : null;
    const solBidEntryReq = solBidEntryRequest("sol-bid-entry", [
      {
        name: "entry",
        researchActive: solBidConfigEnabled,
        bandOk: solBidBand === null ? true : solBidBand.feasible,
      },
    ]);
    const runnerDipOffset = resolveRunnerDipOffset(
      frame.pool.binStep,
      rt.config.launchRunnerDipPct,
    );
    const runnerHalfWidth = clampRunnerHalfWidth(
      runnerDipOffset,
      rt.config.launchRunnerHalfWidthBins,
      rt.config.maxRebalanceRangeBins,
    );
    const bandReq = entryBandRequest("entry-band", [
      { name: "runner-band", dipOffset: runnerDipOffset, halfWidth: runnerHalfWidth },
    ]);
    const batchResult = yield* failOpenPromise(
      "cycle.entry-geometry-blood",
      () =>
        runBloodEntryBatch([runnerReq, solBidReq, solBidEntryReq, bandReq], {
          pool: frame.poolAddress,
        }),
      () => null,
    );
    if (batchResult === null) return;
    const runner = runnerReq.read(batchResult);
    const solBid = solBidReq.read(batchResult);
    const solBidEntry = solBidEntryReq.read(batchResult);
    const band = bandReq.read(batchResult);
    frame.bloodEntryKernels = {
      runnerProvenance: {
        launch: runner["launch"] === true,
        notLaunch: runner["not-launch"] === true,
      },
      solBidResearchActive: solBid["lane"] === true,
      solBidEntryAdmitted: solBidEntry["entry"] === true,
      solBidWidth:
        solBidCandidate === null
          ? undefined
          : {
              binCount: solBidCandidate.binCount,
              maxWidthBins: solBidCandidate.maxWidthBins,
              ok: solBidWidthOk,
            },
      entryBand: {
        dipOffset: runnerDipOffset,
        halfWidth: runnerHalfWidth,
        fits: band["runner-band"] === true,
      },
    };
  });
}

function formatFallingKnifeOutcomeMessage(
  outcome: FallingKnifeGateOutcome,
  args: {
    readonly verdict: Parameters<typeof formatFallingKnifeGateMessage>[0]["verdict"];
    readonly changePct: number | null;
    readonly dropFloorPct: number;
    readonly hysteresisPct: number;
    readonly cooldownMs: number;
    readonly nowMs: number;
  },
): FallingKnifeGateMessage {
  if (outcome.available) return formatFallingKnifeGateMessage(args);
  return {
    detail: "Blood falling-knife kernel unavailable — failing closed (no entry)",
    riskReason: "[falling-knife-gate] Blood kernel unavailable",
  };
}

type EntryGateHelpers = Pick<
  LivePoolFrame,
  | "normalLaneEntryEligible"
  | "checkEnterPoolEligibility"
  | "checkEnterWalletReadGate"
  | "checkEnterWalletRefreshGate"
  | "checkEnterBackoffGate"
  | "checkEnterCooldownGate"
  | "checkEnterUtcSessionGate"
  | "checkEnterPoolLossMemoryGate"
  | "checkEnterChurnGate"
  | "checkEnterTokenBlockGate"
  | "checkEnterWashGate"
  | "removeRawEnterDecisions"
  | "gateHotWindowEntry"
  | "evaluateFallenAngelEnter"
  | "checkEnterQualityGates"
  | "evaluateEnterCandidate"
>;

export function createEntryGateHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): EntryGateHelpers {
  // Quality-gate inputs a redeploy dispatcher re-runs before it
  // spends idle capital (sibling route/vamp, dynamic-fee regime, bin
  // crowding). The pass executes outside this pool's cycle scope, so the
  // verdicts and the bin array captured here are the SAME observations the
  // in-slot ENTER gates saw this cycle.
  /** ENTER-slot pool eligibility: no same-cycle exit, cap headroom, managed pool. */
  function normalLaneEntryEligible(): boolean {
    return frame.entryEligible && frame.hotLane === null;
  }
  function checkEnterPoolEligibility(hotEntry: boolean): boolean {
    if (!hotEntry && !frame.normalLaneEntryEligible()) return false;
    // A pool already exiting this cycle never re-enters in the same cycle;
    // the count cap (MAX_POSITIONS_PER_POOL) bounds stacked positions while
    // the allocation gate bounds their aggregate exposure.
    if (frame.poolExitFired || frame.poolPositions.length >= rt.config.maxPositionsPerPool)
      return false;
    if (rt.unresolvedPoolAddresses.has(frame.poolAddress)) {
      logger.warn("Skipping ENTER for unresolved pool", { pool: frame.poolAddress });
      return false;
    }
    // Stale-read add block: never stack new capital on a pool whose held
    // position's mark is blind (capacity-style skip — re-qualifies on
    // recovery; exits stay free).
    if (poolHasStaleRead(frame)) return false;
    if (!frame.isManagedPoolForEnter()) {
      logger.info("Skipping ENTER for unmanaged pool", { pool: frame.poolAddress });
      return false;
    }
    return true;
  }
  // Fail-closed live-entry gate: until the first SUCCESSFUL chain wallet
  // read lands, the session seed (config.paperPortfolioUsd) is fiction
  // and must not size/authorize a live entry (e.g. during an RPC outage
  // at startup). EXIT is never gated here — capital protection is free.
  function checkEnterWalletReadGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    if (rt.config.paperTrading || rt.walletEverReadSuccessfully) return Effect.succeed(false);
    return Effect.gen(function* () {
      frame.cycle.poolsDecided++;
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning:
            "[wallet-read] No successful wallet balance read yet — live entries blocked until chain balance is known",
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: "[wallet-read] No successful wallet balance read yet",
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // Fail-closed live-entry gate: a failed wallet re-read or an unknown close
  // makes wallet-plus-position equity uncertain. Block further entries until
  // the next cycle reconciles chain state; capital-protection exits stay free.
  function checkEnterWalletRefreshGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    if (rt.config.paperTrading || !rt.liveEntriesBlockedRestOfCycle) return Effect.succeed(false);
    return Effect.gen(function* () {
      frame.cycle.poolsDecided++;
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning:
            "[wallet-refresh] Wallet state is uncertain after an earlier live attempt — further entries blocked until the next cycle keeps allocation caps honest",
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: "[wallet-refresh] Wallet state is uncertain after an earlier live attempt",
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // P2 entry backoff: a pool whose normal ENTER failed with an
  // insufficient-token-balance error retries on backoff, not immediately.
  // A quote failure on a specific non-major mint also backs off sibling
  // pools sharing that mint until the same window expires.
  function checkEnterBackoffGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    const now = Date.now();
    const entryBackoff = rt.entryFailureBackoff.get(frame.poolAddress);
    let retryAt = entryBackoff && entryBackoff.nextAttemptAt > now ? entryBackoff.nextAttemptAt : 0;
    let mintReason: string | null = null;
    for (const mint of tokenFailureBlockMints({
      tokenX: frame.pool.tokenX,
      tokenY: frame.pool.tokenY,
      stablecoinMints: rt.config.stablecoinMints,
    })) {
      const mintBackoff = rt.entryMintBackoff.get(mint);
      if (mintBackoff && mintBackoff.nextAttemptAt > now && mintBackoff.nextAttemptAt > retryAt) {
        retryAt = mintBackoff.nextAttemptAt;
        mintReason = `token ${mint} quote failure`;
      }
    }
    if (retryAt <= now) return Effect.succeed(false);
    const reason =
      mintReason !== null
        ? `[entry-backoff] ${mintReason}; retry in ${Math.ceil((retryAt - now) / 60_000)} minutes`
        : `[entry-backoff] entry funding condition; retry in ${Math.ceil((retryAt - now) / 60_000)} minutes`;
    return Effect.gen(function* () {
      frame.cycle.poolsDecided++;
      yield* rt.audit
        .recordDecision({
          timestamp: now,
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning: reason,
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason:
              mintReason !== null
                ? `Entry suppressed after ${mintReason}`
                : "Entry suppressed after entry funding condition",
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Entry suppressed for ${frame.poolAddress} after entry funding condition; retry in ${Math.ceil((retryAt - now) / 60_000)} minutes.`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // F7: pool cooldown check — skip ENTER if this pool is on cooldown.
  // Fail CLOSED on a cooldown read error: an unread active cooldown must
  // block new ENTERs (a DB read outage cannot safely admit them).
  function checkEnterCooldownGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    if (
      poolCooldownWriteFailures.has(frame.poolAddress) ||
      poolCooldownKernelFailures.has(frame.poolAddress)
    ) {
      // The arm write failed this process: the persisted read would look
      // off-cooldown, so reject the ENTER rather than re-enter a tripped pool.
      return rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning:
            "[cooldown-gate] cooldown write failed — ENTER rejected fail-closed for this process",
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: "[cooldown-gate] cooldown write failed",
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(
          Effect.catch(() => Effect.void),
          Effect.map(() => true),
        );
    }
    return Effect.gen(function* () {
      const cooldownRead = yield* rt.db.getPoolCooldown(frame.poolAddress).pipe(
        Effect.map((cooldown) => ({ ok: true as const, cooldown })),
        Effect.catch((error) => {
          logger.warn("[cooldown-gate] cooldown read failed — ENTER rejected fail-closed", {
            pool: frame.poolAddress,
            error: error instanceof Error ? error.message : String(error),
          });
          return Effect.succeed({ ok: false as const, cooldown: null });
        }),
      );
      if (!cooldownRead.ok) {
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: "[cooldown-gate] cooldown ledger unreadable — ENTER rejected fail-closed",
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: "[cooldown-gate] cooldown ledger unavailable",
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      }
      const cooldown = cooldownRead.cooldown;
      if (cooldown && Date.now() < cooldown.cooldownUntil) {
        const remainingH = ((cooldown.cooldownUntil - Date.now()) / 3_600_000).toFixed(1);
        logger.info(
          `[cooldown-gate] Skipping ENTER ${frame.poolAddress} — on cooldown for ${remainingH}h (reason: ${cooldown.reason})`,
        );
        yield* rt.memory
          .upsert({
            category: "warning",
            content: `Pool cooldown blocked ENTER on ${frame.poolAddress}: ${cooldown.reason} (cooldown for ${remainingH}h more)`,
            poolAddress: frame.poolAddress,
          })
          .pipe(Effect.catch(() => Effect.void));
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[cooldown-gate] ${cooldown.reason} — cooldown active for ${remainingH}h`,
            metrics: frame.metrics,
            riskResult: { approved: false, reason: `[cooldown-gate] ${cooldown.reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      }
      return false;
    });
  }
  // PRIS-18 UTC session gate (ENTRY_UTC_SESSION_GATE_ENABLED, default off):
  // refuse new ENTERs opened inside the configured UTC hour window. Audit row
  // names the window and the pool so blocked counts are queryable.
  function checkEnterUtcSessionGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    if (rt.config.entryUtcSessionGateEnabled !== true) return Effect.succeed(false);
    const window = {
      startHourUtc: rt.config.entryUtcSessionStartHour ?? 0,
      endHourUtc: rt.config.entryUtcSessionEndHour ?? 8,
    };
    const now = Date.now();
    return Effect.gen(function* () {
      // Fail closed: an unavailable kernel blocks ENTER (fallback true), but
      // the audit/memory text must not claim a verified in-window match.
      const verdict = yield* failOpenPromise(
        "cycle.enter-utc-session-blood",
        () => checkUtcSessionWindow(now, window),
        () => ({ available: false, inWindow: true }),
      );
      if (!verdict.inWindow) return false;
      const windowText = formatUtcSessionWindow(window);
      const clockText = formatUtcClock(now);
      const detail = verdict.available
        ? `${clockText} inside ${windowText} window`
        : `${clockText} session window unavailable (fail-closed)`;
      const riskReason = verdict.available
        ? `${windowText} window`
        : "session window unavailable (fail-closed)";
      logger.info(`[utc-session-gate] Skipping ENTER ${frame.poolAddress} — ${detail}`);
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `UTC session gate blocked ENTER on ${frame.poolAddress}: ${detail}`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      yield* rt.audit
        .recordDecision({
          timestamp: now,
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning: `[utc-session-gate] ENTER blocked for ${frame.poolAddress} — ${detail}`,
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: `[utc-session-gate] ${riskReason}`,
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // PRIS-18 pool realized-loss memory gate (POOL_LOSS_MEMORY_GATE_ENABLED,
  // default off): refuse an ENTER on a pool that has ANY prior PRICED losing
  // close, persisting past the existing cooldown. NULL realized never counts.
  function checkEnterPoolLossMemoryGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    if (rt.config.poolLossMemoryGateEnabled !== true) return Effect.succeed(false);
    const read = rt.db.getLatestPoolLosingClose;
    if (read === undefined) return Effect.succeed(false);
    return Effect.gen(function* () {
      const result = yield* read(frame.poolAddress).pipe(
        Effect.map((prior) => ({ ok: true as const, prior })),
        Effect.catch((error) => {
          logger.warn("[pool-loss-memory] prior-loss read failed — ENTER allowed fail-open", {
            pool: frame.poolAddress,
            error: error instanceof Error ? error.message : String(error),
          });
          return Effect.succeed({ ok: false as const, prior: null });
        }),
      );
      if (!result.ok || result.prior === null) return false;
      const prior = result.prior;
      const closedAt = new Date(prior.closedAt).toISOString();
      logger.info(
        `[pool-loss-memory] Skipping ENTER ${frame.poolAddress} — prior losing close ${prior.positionId} (realized $${prior.realizedPnlUsd.toFixed(2)})`,
      );
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Pool loss memory blocked ENTER on ${frame.poolAddress}: prior losing close ${prior.positionId} (realized $${prior.realizedPnlUsd.toFixed(2)})`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning: `[pool-loss-memory] ENTER refused for ${frame.poolAddress} — prior losing close ${prior.positionId} (realized $${prior.realizedPnlUsd.toFixed(2)}, closed ${closedAt})`,
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: `[pool-loss-memory] prior loss row ${prior.positionId}`,
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // Churn circuit breaker (CHURN_MAX_ENTRIES_PER_POOL_PER_DAY): cap
  // same-pool re-entries per UTC day BEFORE losses accumulate. Exits are
  // never restricted; hot-window positions are exempt. Fail-open when
  // the cap is 0 or history is unreadable.
  // Optional win-aware ceiling (CHURN_WIN_MAX_ENTRIES_PER_POOL_PER_DAY):
  // when the pool's most recent closed position is a measured win, the cap
  // elevates for that pool; losing/scratch/unpriced/never-closed pools stay
  // strictly at the base cap.
  function readLatestClosedPnlForWinCap(
    poolAddress: string,
    baseCap: number,
  ): Effect.Effect<{ readonly realizedPnlUsd: number | null } | null, never> {
    return Effect.gen(function* () {
      const projected = rt.db.getClosedPnlObservations;
      if (projected !== undefined) {
        return yield* projected({
          poolAddresses: [poolAddress],
          perPoolLimit: 1,
        }).pipe(
          Effect.map((rows) => rows.find((row) => row.poolAddress === poolAddress) ?? null),
          Effect.catch((error) => {
            logger.warn(
              `[churn-guard] closed-PnL observation read failed for ${poolAddress} — staying at base cap ${baseCap}`,
              { error: error instanceof Error ? error.message : String(error) },
            );
            return Effect.succeed(null);
          }),
        );
      }
      return yield* rt.db.getClosedPositions().pipe(
        Effect.map((rows) => selectLatestClosedPnl(rows, poolAddress)),
        Effect.catch((error) => {
          logger.warn(
            `[churn-guard] closed-position fallback read failed for ${poolAddress} — staying at base cap ${baseCap}`,
            { error: error instanceof Error ? error.message : String(error) },
          );
          return Effect.succeed(null);
        }),
      );
    });
  }

  function checkEnterChurnGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    const baseCap = rt.config.churnMaxEntriesPerPoolPerDay;
    const configuredWinCap = rt.config.churnWinMaxEntriesPerPoolPerDay ?? 0;
    // Market-stage posture A/B: the elevated win-aware churn ceiling is
    // eligible only in a confirmed growth regime (disabled posture keeps
    // legacy behavior byte-identical).
    const posture =
      rt.config.marketStagePostureEnabled === true
        ? resolveMarketStagePosture({
            enabled: true,
            stage: rt.marketStageResult.stage,
            thinFeeFloorMult: rt.config.marketStageThinFeeFloorMult,
            thinSizeMult: rt.config.marketStageThinSizeMult,
          })
        : null;
    const winCap = posture !== null && !posture.winChurnEligible ? baseCap : configuredWinCap;
    if (rt.launchScanPools.has(frame.poolAddress) || baseCap <= 0) {
      return Effect.succeed(false);
    }
    return Effect.gen(function* () {
      // AX-PERF: today's closed-entry count from SQL (one pool, one day)
      // instead of materializing the whole closed ledger per ENTER check.
      // The guard only counts entries opened today, so closed rows are
      // represented by their count at today's day-start.
      const dayStartMs = utcDayStart(Date.now());
      const closedTodayCount = yield* rt.db
        .countPoolClosedEntriesOpenedOnDay(frame.poolAddress, dayStartMs)
        .pipe(Effect.catch(() => Effect.succeed(0)));
      // Win-aware ceiling: only when opted in (winCap > baseCap) read the
      // pool's newest closed row (open rows are excluded by both reads).
      // Missing/unreadable history fails closed to the strict base cap.
      const latestClose =
        winCap > baseCap ? yield* readLatestClosedPnlForWinCap(frame.poolAddress, baseCap) : null;
      const winCapEnabled = winCap > baseCap;
      const effectiveCap = resolveEffectiveDailyChurnCap({ baseCap, winCap, latestClose });
      const winBonusApplied = effectiveCap > baseCap;
      // Count BOTH closed rows and currently-open tracked positions on
      // this pool — an ENTER made earlier today that is still open must
      // consume the daily budget too.
      const churnHistory: Array<ChurnEntry> = Array.from({ length: closedTodayCount }, () => ({
        openedAt: dayStartMs,
        closed: true,
      }));
      for (const p of rt.trackedPositions.values()) {
        if (p.poolAddress === frame.poolAddress && p.positionMode !== "hot-window") {
          churnHistory.push({ openedAt: p.timestamp, closed: false });
        }
      }
      const churnVerdict = evaluateChurnGuard({
        history: churnHistory,
        maxEntriesPerPoolPerDay: effectiveCap,
        nowMs: Date.now(),
      });
      // Default-off (winCap <= baseCap) keeps the legacy log/audit text
      // byte-identical; the win-aware suffix appears only when opted in.
      const capDetail = winCapEnabled
        ? `cap ${effectiveCap} (base cap ${baseCap}, win-bonus ${winBonusApplied ? "applied" : "not applied"})`
        : `cap ${baseCap}`;
      if (!churnVerdict.blocked) {
        if (winBonusApplied && churnVerdict.todayCount >= baseCap) {
          logger.info(
            `[churn-guard] Allowing ENTER ${frame.poolAddress} — ${churnVerdict.todayCount} entries today < ${capDetail}`,
          );
        }
        return false;
      }
      logger.info(
        `[churn-guard] Skipping ENTER ${frame.poolAddress} — ${churnVerdict.todayCount} entries today >= ${capDetail}`,
      );
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Churn guard blocked ENTER on ${frame.poolAddress}: ${churnVerdict.todayCount} entries today >= daily ${capDetail}`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning: `[churn-guard] ${churnVerdict.todayCount} entries today >= ${capDetail} — re-entry rationed`,
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: `[churn-guard] daily ${capDetail}`,
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // Token-level execution-failure breaker (Robinhood rule 12): a
  // genuine live EXIT failure on ANY pool armed `token_block:<mint>`
  // for its legs — new deployment into a blocked token is rejected
  // here, before every specialized ENTER branch. Fail-closed on a set
  // block; fail-open on metadata read errors.
  function checkEnterTokenBlockGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    return Effect.gen(function* () {
      const blockedToken = yield* findBlockedToken(rt, frame.pool);
      if (blockedToken === null) return false;
      frame.cycle.poolsDecided++;
      const reason =
        blockedToken.kind === "rug"
          ? `[token-block] token ${blockedToken.mint} under rug/drain block — ENTER rejected (prior catastrophic loss on a pool holding this leg)`
          : `[token-block] token ${blockedToken.mint} under execution-failure block — ENTER rejected (failed EXIT route on a pool holding this leg)`;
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
      const blockKindLabel =
        blockedToken.kind === "rug" ? "rug/drain block" : "execution-failure block";
      yield* rt.memory
        .upsert({
          category: "warning",
          content: `Entry blocked for ${frame.poolAddress}: leg token ${blockedToken.mint} is under a ${blockKindLabel}.`,
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // [wash-forensics] launch ENTER gate — egregious wash evidence
  // rejects before capital enters a honeypot's volume. Advisory by
  // default; null (fetch failed, switch off, no sample) fails open.
  // Runs BEFORE every specialized ENTER branch, only for launch pools.
  function checkEnterWashGate(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    const washEvidence = rt.washEvidenceByPool.get(frame.poolAddress);
    if (
      rt.config.launchWashForensicsEnabled !== true ||
      rt.config.launchScanEnabled !== true ||
      rt.config.launchExecutionEnabled !== true ||
      !rt.launchScanPools.has(frame.poolAddress) ||
      washEvidence === undefined ||
      !washEvidence.suspicious
    ) {
      return Effect.succeed(false);
    }
    return Effect.gen(function* () {
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning: `[wash-forensics] ${washEvidence.reason}`,
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: `[wash-forensics] ${washEvidence.reason}`,
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // [regime-gate] herding ENTER damper — ORCA's crash signature:
  // scanned pools moving in lockstep (high pairwise correlation /
  // edge density) marks systemic stress, exactly when rugs cluster
  // and freshly opened LP positions bleed. Blocks NEW entries for
  // THIS cycle only, every lane (a rotation executed under herding
  // churns capital twice inside the danger window); EXIT/REBALANCE
  // are untouched. Fail-open: unknown regime never blocks.
  function checkRegimeEnterGate(): Effect.Effect<boolean, never> {
    return Effect.gen(function* () {
      if (!rt.cycleHerdingBlock) return false;
      logger.info(
        `[regime-gate] Blocking ENTER ${frame.poolAddress} — cross-pool herding above threshold`,
      );
      yield* rt.audit
        .recordDecision({
          timestamp: Date.now(),
          cycleId: frame.cycleId,
          poolAddress: frame.poolAddress,
          action: "ENTER",
          confidence: 0,
          reasoning:
            "[regime-gate] cross-pool herding above threshold — systemic-stress window, no new capital",
          metrics: frame.metrics,
          riskResult: {
            approved: false,
            reason: "[regime-gate] herding",
          },
          executed: false,
          paperTrading: rt.config.paperTrading,
        })
        .pipe(Effect.catch(() => Effect.void));
      return true;
    });
  }
  // ── ENTER slot: one per pool per cycle, under the per-pool cap ──────
  // A pool already exiting this cycle never re-enters in the same cycle;
  // the count cap (MAX_POSITIONS_PER_POOL) bounds stacked positions while
  // the allocation gate bounds their aggregate exposure.
  // The hot lane uses its own fee/depth admission, but must share wallet,
  // cooldown, token failure and regime guards before it can reach execution.
  function removeRawEnterDecisions(): void {
    for (let i = frame.rawDecisions.length - 1; i >= 0; i--) {
      if (frame.rawDecisions[i]?.action === "ENTER") frame.rawDecisions.splice(i, 1);
    }
  }
  function gateHotWindowEntry(): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      // Research isolation: hot-window entries never mix into the SOL
      // deep-bid research book.
      if (frame.solBidResearch) {
        frame.removeRawEnterDecisions();
        return;
      }
      if (!frame.hotLane?.some((decision) => decision.action === "ENTER")) return;
      let rejected = !frame.checkEnterPoolEligibility(true);
      rejected = yield* frame.checkEnterWalletReadGate(rejected);
      rejected = yield* frame.checkEnterTokenBlockGate(rejected);
      rejected = yield* frame.checkEnterWalletRefreshGate(rejected);
      rejected = yield* frame.checkEnterBackoffGate(rejected);
      rejected = yield* frame.checkEnterCooldownGate(rejected);
      rejected = yield* frame.checkEnterUtcSessionGate(rejected);
      rejected = yield* frame.checkEnterPoolLossMemoryGate(rejected);
      rejected = yield* frame.checkEnterWashGate(rejected);
      if (!rejected) rejected = yield* checkRegimeEnterGate();
      if (rejected) frame.removeRawEnterDecisions();
    });
  }
  // ── Fallen-angel ENTER (Wave 19) ───────────────────────────────
  // A pool that cleared the fallen-angel gate enters on the MEAN-REVERSION
  // thesis: the fee-harvesting quality gates below do not apply — a deeply
  // drawn-down token has thin fee/IL by construction. Allocation,
  // token-risk and the risk tail still run verbatim. The decision
  // carries the FA lifecycle (ladder + invalidation) so execution
  // stamps the position row.
  function currentFallenAngelSignal() {
    if (rt.config.fallenAngelEnabled !== true || frame.solBidResearch) return null;
    const faSignal = rt.fallenAngelSignals.get(frame.poolAddress);
    if (faSignal === undefined) return null;
    const openFaPositions = Array.from(rt.trackedPositions.values()).filter(
      (p) => p.positionMode === "fallen-angel",
    ).length;
    return openFaPositions >= (rt.config.fallenAngelMaxPositions ?? 2) ? null : faSignal;
  }
  function evaluateFallenAngelEnter(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    // oxlint-disable-next-line complexity -- fallen-angel gate chain + Blood kernel projections.
    return Effect.gen(function* () {
      const faSignal = currentFallenAngelSignal();
      if (faSignal === null) return false;
      // The FA branch consumes the ENTER slot before the shared quality
      // gates run, so it must consult the regime gate itself (every lane).
      if (yield* checkRegimeEnterGate()) return true;
      const faLadder = resolveFallenAngelLadder(
        frame.pool.currentPrice,
        rt.config.fallenAngelTpRungs,
        rt.config.fallenAngelTpFractions,
        rt.config.fallenAngelInvalidationStopPct,
      );
      const entrySizeActiveBinDepthFraction = resolveEntrySizeActiveBinDepthFraction(
        rt.config.entrySizeActiveBinDepthFraction,
      );
      const activeBandDepthUsd =
        entrySizeActiveBinDepthFraction > 0
          ? yield* resolveActiveBandDepthUsd(rt, frame, frame.rangeHalfWidth)
          : null;
      const depthCapUsd =
        activeBandDepthUsd !== null && entrySizeActiveBinDepthFraction > 0
          ? yield* failOpenPromise(
              "cycle.active-depth-cap-blood",
              () => activeDepthCapUsdKernel(activeBandDepthUsd, entrySizeActiveBinDepthFraction),
              () => null,
            )
          : null;
      const lpSizingCaps = resolveLpEntrySizingCaps({
        config: rt.config,
        equityUsd: frame.portfolioValueUsd,
        kellyInputs: frame.cycle.kellySizeInputs ?? null,
      });
      const ticketCapUsd = yield* failOpenPromise(
        "cycle.entry-cap-blood",
        () => maxEntrySizeUsdFor(rt, frame.portfolioValueUsd),
        () => rt.config.maxEntrySizeUsd,
      );
      const faProposedSizeUsd = computeEntrySizeUsd({
        walletBalanceUsd: frame.walletBalanceUsd,
        tvlUsd: frame.pool.tvlUsd,
        maxSizeUsd: depthCapUsd === null ? ticketCapUsd : Math.min(ticketCapUsd, depthCapUsd),
        floorUsd: entryFloorUsd(rt),
        walletFraction: rt.config.entrySizeWalletFraction,
        tvlFraction: rt.config.entrySizeTvlFraction,
        riskBudget: lpSizingCaps.riskBudget,
        fractionalKelly: lpSizingCaps.fractionalKelly,
      });
      if (faProposedSizeUsd < entryFloorUsd(rt)) {
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[entry-size] FA proposed size $${faProposedSizeUsd.toFixed(2)} below $${entryFloorUsd(rt)} floor`,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: `[entry-size] FA proposed $${faProposedSizeUsd.toFixed(2)} < floor $${entryFloorUsd(rt)}`,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      }
      const faAllocationInput = {
        proposedDepositUsd: faProposedSizeUsd,
        portfolioValueUsd: frame.portfolioValueUsd,
        openPositions: frame.openPositions,
        maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
        maxOpenPositions: effectiveMaxOpenPositions(rt),
        poolAddress: frame.poolAddress,
        maxPositionsPerPool: rt.config.maxPositionsPerPool,
      };
      const faAllocation = yield* failOpenPromise(
        "live-entry.fa-allocation-blood",
        () => evaluatePerPoolAllocationKernel(faAllocationInput, { pool: frame.poolAddress }),
        () => WALLET_RESERVE_FAIL_CLOSED_ALLOCATION,
      );
      if (!faAllocation.approved) {
        logger.info(
          `[fa-alloc-gate] Skipping FA ENTER ${frame.poolAddress} — ${faAllocation.reason}`,
        );
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[fa-alloc-gate] ${faAllocation.reason}`,
            metrics: frame.metrics,
            riskResult: { approved: false, reason: `[fa-alloc-gate] ${faAllocation.reason}` },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return true;
      }
      if (faLadder === null) return false;
      // [token-risk] fallen-angel ENTER gate — the same advisory overlay as
      // normal/launch/hot-window: blocks when either leg carries a hard-risk
      // signal; unknown/disabled/failed signals never block.
      function checkFallenAngelTokenRisk(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (!tokenRiskScreeningEnabled(rt.config)) return false;
          const faRisk = yield* consultTokenRisksFailOpen(frame.pool, rt.config);
          const faRiskReasons = [
            resolveLegRiskReason(faRisk, frame.pool.tokenX, frame.pool.tokenXSymbol),
            resolveLegRiskReason(faRisk, frame.pool.tokenY, frame.pool.tokenYSymbol),
          ].filter((reason): reason is string => reason !== null);
          if (faRiskReasons.length === 0) return false;
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[token-risk] ${faRiskReasons.join("; ")} — fallen-angel ENTER blocked`,
              metrics: frame.metrics,
              riskResult: {
                approved: false,
                reason: `[token-risk] ${faRiskReasons.join("; ")}`,
              },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }
      if (yield* checkFallenAngelTokenRisk()) return true;
      frame.rawDecisions.push({
        action: "ENTER",
        poolAddress: frame.poolAddress,
        confidence: 0.75,
        reasoning: `Fallen-angel: ${faSignal.assetMint} down ${(faSignal.drawdownPct * 100).toFixed(0)}% from ATH, RugCheck-clean, TVL $${frame.pool.tvlUsd.toFixed(0)}`,
        positionSizeUsd: faAllocation.adjustedDepositUsd,
        positionMode: "fallen-angel",
        tpLadderJson: serializeTpLadder(faLadder.ladder) ?? undefined,
        invalidationStopPrice: faLadder.invalidationPrice,
      });
      // Consume the ENTER slot: the FA branch already pushed the
      // decision, so the quality gates below must not run and push a
      // duplicate ENTER for the same pool this cycle.
      return true;
    });
  }
  // Runner-drift / regime / drift / fee-IL quality gates for ENTER.
  function checkEnterQualityGates(enterGateRejected: boolean): Effect.Effect<boolean, never> {
    if (enterGateRejected) return Effect.succeed(true);
    return Effect.gen(function* () {
      // The per-gate firing verdicts are handed to the Blood enter-quality
      // assembly: primary mode applies the Blood verdict
      // (PRISM_BLOOD_ORCHESTRATOR=primary, canary paper only), shadow mode
      // compares it, off leaves the TS verdict. A Blood error or mismatch
      // falls back to the TS verdict with a warning and a counter.
      const firedGates = emptyEnterQualityGates();
      const rejectOn = (gate: keyof EnterQualityGates): Effect.Effect<boolean, never> =>
        Effect.gen(function* () {
          firedGates[gate] = true;
          const tsVerdict = evaluateEnterQualityOracle(firedGates);
          const applied = yield* failOpenPromise(
            "cycle.enter-quality-blood-primary",
            () => resolveBloodOrchestratorEnterQuality({ input: firedGates, tsVerdict }),
            () => tsVerdict,
          );
          return applied.action === "REJECT";
        });
      // [runner-drift-gate] a drift-exempt market-runner candidate that is
      // itself a sustained decliner is rejected with an explicit audit row.
      // The runner lane's dip-ladder premise is buying the shakeout WITHIN
      // a healthy rising pool, not buying a pool already bleeding for
      // hours. This mirrors the normal-lane drift gate's signal so the
      // rejection is attributable instead of the pool silently falling
      // through to the generic gate. Both floors are passed: the row fires
      // only when the normal lane's gate would reject the pool too, so a
      // runner-only floor can never override an operator-loosened normal
      // floor (`runnerDriftGateRejects`).
      function checkRunnerDriftGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          // AX-X falling knife: drift UNKNOWN (cold bin ring) but the
          // known ~24h snapshot change is a hard drop on a non-major
          // pool — the fail-open cold-start path must not admit a pool
          // already proven to be bleeding over the last day.
          const knownKnife = isKnownFallingKnife({
            driftKnown: frame.recentBins.length >= 2,
            changePct: frame.known24hPriceChangePct,
            hasNonMajorLeg: frame.poolHasNonMajorLeg,
          });
          const runnerFloor =
            rt.config.marketScanRunnerMinDriftBins ?? DEFAULT_RUNNER_MIN_DRIFT_BINS;
          const normalFloor =
            rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS;
          if (
            !runnerDriftGateRejects({
              runnerCandidate: frame.isMarketRunnerCandidate(frame.poolAddress),
              netDriftBins: frame.netDriftBins,
              runnerMinDriftBins: runnerFloor,
              normalMinDriftBins: normalFloor,
              knownKnife,
            })
          ) {
            return false;
          }
          const knifeReason =
            frame.known24hPriceChangePct !== null
              ? `known 24h change ${(frame.known24hPriceChangePct * 100).toFixed(1)}%`
              : "unknown";
          // Distinct wording per cause: a falling knife (drift unknown) must
          // not be reported as a floor breach it was never measured against.
          const text = runnerDriftRejectionText({
            netDriftBins: frame.netDriftBins,
            runnerMinDriftBins: runnerFloor,
            normalMinDriftBins: normalFloor,
            knownKnife,
            knifeReason,
          });
          logger.info(
            `[runner-drift-gate] Rejecting runner ENTER ${frame.poolAddress} — ${text.logDetail}`,
          );
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: text.reasoning,
              metrics: frame.metrics,
              riskResult: {
                approved: false,
                reason: text.riskReason,
              },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      if (yield* checkRunnerDriftGate()) return yield* rejectOn("runner-drift-gate");

      if (yield* checkRegimeEnterGate()) return yield* rejectOn("regime-gate");

      // [ta-gate] bear-lane ENTER damper (ta-signals.ts): a known
      // extended top (Bollinger %B>=1 + Supertrend down) or broken Fib
      // support rejects the entry before capital commits. Normal lane
      // only — runner/launch dip premises are exempt (their own drift
      // floors bind). Fail-open on cold/junk history. On pass with
      // support proximity, stash the dip plan (support-spot shift or
      // low-volume limit proxy) for the ENTER push below.
      // Cap-full normal entries are alloc-dead: the allocation gate later
      // rejects them regardless (global MAX_OPEN_POSITIONS or the normal-lane
      // sub-cap, both snapshot mirrors of the lanes below), so the Gecko OHLCV
      // fetch that only feeds the normal lane is skipped. Rotation-enabled
      // configs keep the signal because the rotation path reuses the
      // normal-lane vetting.
      function normalEntryCapBlocked(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (frame.openPositions.length >= effectiveMaxOpenPositions(rt)) return true;
          const normalLaneCap = rt.config.normalLaneMaxOpenPositions ?? 0;
          if (normalLaneCap <= 0) return false;
          const openNormal = Array.from(rt.trackedPositions.values()).filter(
            (position) => !position.positionMode,
          ).length;
          const laneAllowed = yield* failOpenPromise(
            "live-entry.lane-cap-blood",
            () => laneCapAllowsKernel(openNormal, normalLaneCap, { pool: frame.poolAddress }),
            () => true,
          );
          return !laneAllowed;
        });
      }
      function skipTaSignalFetch(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (
            frame.isMarketRunner(frame.poolAddress) ||
            rt.launchScanPools.has(frame.poolAddress)
          ) {
            return true;
          }
          if (rt.config.normalLaneRotationEnabled === true) return false;
          return yield* normalEntryCapBlocked();
        });
      }
      function checkTaEnterGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (rt.config.taGateEnabled === false) return false;
          if (yield* skipTaSignalFetch()) return false;
          frame.poolTaSignal = yield* frame.loadTaSignal();
          const taSignal = frame.poolTaSignal;
          const taEnterBlocked = yield* failOpenPromise(
            "cycle.ta-enter-guard",
            () => evaluateTaEnterBlocked(true, taSignal, { pool: frame.poolAddress }),
            () => true,
          );
          if (taEnterBlocked && taSignal !== null) {
            const s = taSignal;
            logger.info(
              `[ta-gate] Rejecting ENTER ${frame.poolAddress} — extendedTop=${s.extendedTop} brokenSupport=${s.brokenSupport}`,
            );
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "ENTER",
                confidence: 0,
                reasoning: `[ta-gate] ${s.extendedTop ? "extended top (Bollinger %B>=1, Supertrend down)" : "broken support (below deepest Fib level)"} — chasing the top / falling through support, no entry`,
                metrics: frame.metrics,
                riskResult: {
                  approved: false,
                  reason: `[ta-gate] extendedTop=${s.extendedTop} brokenSupport=${s.brokenSupport}`,
                },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            return true;
          }
          if (frame.poolTaSignal !== null) {
            frame.poolTaDip = resolveTaEntryDip({
              signal: frame.poolTaSignal,
              currentPrice: frame.pool.currentPrice,
              turnover: frame.pool.tvlUsd > 0 ? frame.pool.volume24hUsd / frame.pool.tvlUsd : null,
              binStep: frame.pool.binStep,
              halfWidthBins: frame.rangeHalfWidth,
              config: {
                limitProxyEnabled: rt.config.taLimitProxyEnabled !== false,
                limitDipPct: rt.config.taLimitDipPct ?? 0.03,
                maxTurnover: rt.config.taLimitProxyMaxTurnover ?? 0.1,
              },
            });
          }
          return false;
        });
      }

      if (yield* checkTaEnterGate()) return yield* rejectOn("ta-gate");

      // [drift-gate] negative-drift ENTER rejection — a pool trending DOWN
      // hard (net active-bin drift below MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS
      // over the recent-bin window) is not a momentum entry; reject BEFORE
      // the candidate conditions so a falling pool cannot clear the
      // fee/IL quality gates on fees earned before the slide. EXEMPT:
      // market-runner entries — the dip-ladder fills ON dips by design —
      // BUT the runner lane enforces its own drift floor in
      // `isMarketRunnerPool` (MARKET_SCAN_RUNNER_MIN_DRIFT_BINS), so a
      // runner below that floor is never classified as a runner and this
      // gate judges it on the normal lane (`[runner-drift-gate]` above
      // rejects it first only when THIS floor rejects it too). Launch-lane
      // entries (young pools have no bin history to drift) stay exempt;
      // fallen-angel consumed the slot above — its thesis IS post-drawdown
      // entry. Applies to the NORMAL/market lane only.
      function checkDriftEnterGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (!(
            !frame.isMarketRunner(frame.poolAddress) &&
            !rt.launchScanPools.has(frame.poolAddress) &&
            driftEnterGateRejected(frame.quantized)
          )) {
            return false;
          }
          logger.info(
            `[drift-gate] Rejecting ENTER ${frame.poolAddress} — net drift ${frame.netDriftBins} bins < ${rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS}`,
          );
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[drift-gate] net drift ${frame.netDriftBins} bins below ${rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS} — falling price, no momentum entry`,
              metrics: frame.metrics,
              riskResult: {
                approved: false,
                reason: `[drift-gate] drift ${frame.netDriftBins} < ${rt.config.marketScanMaxNegativeDriftBins ?? DEFAULT_MAX_NEGATIVE_DRIFT_BINS}`,
              },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      if (yield* checkDriftEnterGate()) return yield* rejectOn("drift-gate");

      // [falling-knife-gate] NORMAL-lane cold-ring guard. The drift gate above
      // needs the recent-bin ring; on a cold ring it fails OPEN, so a pool
      // already proven to be bleeding over the last ~24h (the DB snapshot
      // anchor) could still be admitted. Reject it when the known 24h snapshot
      // change is a hard drop on a non-major pool — the same predicate the
      // runner lane uses, applied to the normal lane. Field basis
      // (2026-12-23): Cheese/SOL re-entered 12-23 05:16, ~24h after a
      // loss-cap close and with the token −36% on the day, for −$4.70 — the
      // entry a 12h pool cooldown cannot reach. Runner/launch lanes are
      // exempt (their own drift floors own that decision).
      function checkNormalFallingKnifeGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (rt.config.normalLaneFallingKnifeBlockEnabled === false) return false;
          if (
            frame.isMarketRunner(frame.poolAddress) ||
            rt.launchScanPools.has(frame.poolAddress)
          ) {
            return false;
          }
          const dropFloorPct = rt.config.normalLaneFallingKnifeDropPct ?? FALLING_KNIFE_DROP_PCT;
          const hysteresisPct = rt.config.fallingKnifeHysteresisPct ?? FALLING_KNIFE_HYSTERESIS_PCT;
          const cooldownMs = rt.config.fallingKnifeCooldownMs ?? FALLING_KNIFE_COOLDOWN_MS;
          const nowMs = Date.now();
          const outcome = yield* evaluateFallingKnifeHysteresisKernel(
            {
              driftKnown: frame.recentBins.length >= 2,
              changePct: frame.known24hPriceChangePct,
              hasNonMajorLeg: frame.poolHasNonMajorLeg,
              dropFloorPct,
              hysteresisPct,
              cooldownMs,
              nowMs,
              lastTripAtMs: rt.fallingKnifeHysteresis.get(frame.poolAddress),
            },
            { pool: frame.poolAddress },
          );
          const verdict = outcome.verdict;
          if (outcome.available) {
            if (verdict.trippedAtMs !== null) {
              rt.fallingKnifeHysteresis.record(frame.poolAddress, verdict.trippedAtMs);
            } else {
              rt.fallingKnifeHysteresis.clear(frame.poolAddress);
            }
          }
          if (!verdict.blocked) return false;
          const message = formatFallingKnifeOutcomeMessage(outcome, {
            verdict,
            changePct: frame.known24hPriceChangePct,
            dropFloorPct,
            hysteresisPct,
            cooldownMs,
            nowMs,
          });
          logger.info(
            `[falling-knife-gate] Rejecting ENTER ${frame.poolAddress} — ${message.detail}`,
          );
          yield* rt.audit
            .recordDecision({
              timestamp: nowMs,
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[falling-knife-gate] ${message.detail} — falling knife, no entry`,
              metrics: frame.metrics,
              riskResult: { approved: false, reason: message.riskReason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      if (yield* checkNormalFallingKnifeGate()) return yield* rejectOn("falling-knife-gate");

      // [overextension-gate] opt-in 1h vertical-pump ENTER guard
      // (`ENTRY_MAX_1H_PUMP_PCT`, default 0 = inert). The DB snapshot series
      // knows the measured ~1h price change; a pool that just ran vertically
      // (+25.7% Cheese, +17.3% TAPP, +14.9% SOLC in the prism-new audit) is
      // not a fee-farming entry at the top. Unknown 1h history (cold/young
      // pool) fails OPEN, exactly like [falling-knife-gate]. ENTER-only: the
      // gate has no EXIT or REBALANCE authority, and it applies across every
      // ENTER lane that reaches these shared quality gates.
      function checkEntryOverextensionGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          const max1hPumpPct = rt.config.entryMax1hPumpPct ?? 0;
          if (!Number.isFinite(max1hPumpPct) || max1hPumpPct <= 0) return false;
          const nowMs = frame.pool.timestamp;
          if (!Number.isFinite(nowMs)) return false;
          // Snapshots are written once per scan interval; allow one interval
          // (capped at the 1h window) on top of the fixed grace so a slower
          // cadence still finds its ~1h anchor instead of silently failing open.
          const scanIntervalMs = rt.config.scanIntervalMs;
          const intervalGraceMs =
            Number.isFinite(scanIntervalMs) && scanIntervalMs > 0
              ? Math.min(scanIntervalMs, ENTRY_OVEREXTENSION_WINDOW_MS)
              : 0;
          const graceMs = Math.max(ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS, intervalGraceMs);
          const windowEndMs = nowMs - ENTRY_OVEREXTENSION_WINDOW_MS;
          const anchors = yield* readPreviousSnapshots(
            rt.db,
            frame.poolAddress,
            windowEndMs - graceMs,
            windowEndMs,
            1,
          );
          const priceChange1hPct = resolveEntry1hPriceChangePct({
            anchors,
            currentPrice: frame.pool.currentPrice,
            nowMs,
            graceMs,
          });
          const verdict = evaluateEntryOverextension({ priceChange1hPct, max1hPumpPct });
          if (!verdict.blocked || verdict.reason === null) return false;
          logger.info(`Rejecting ENTER ${frame.poolAddress} — ${verdict.reason}`);
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `${verdict.reason} — vertical 1h pump, no chase`,
              metrics: frame.metrics,
              riskResult: { approved: false, reason: verdict.reason },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      if (yield* checkEntryOverextensionGate()) return yield* rejectOn("overextension-gate");

      // [fee-il-gate] hard ENTER floor — expected fees must beat IL. Active
      // only when IL protection is enabled. feeIlRatio is never null
      // (0-20, strategy-service.ts) so the numeric compare is fail-closed
      // on 0 for REAL stats; a pool whose fees cannot cover estimated IL
      // never enters. FULL PRINCIPLE — modeled/fabricated fee/IL is EXCLUDED
      // from EVERY ENTER gate when feeIlRatioKnown=false (datapi-only).
      function checkFeeIlEnterGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          const pool = frame.quantized.pool;
          const policy = frame.quantized.policy;
          if (
            !policy.ilProtectionEnabled ||
            !pool.known.feesMeasured ||
            pool.feeIlRatioPpm === null ||
            policy.feeIlHardFloorPpm === null
          ) {
            return false;
          }
          const minFeeIlRatioPpb = BigInt(policy.feeIlHardFloorPpm) * 1000n;
          const blocked = yield* failOpenPromise(
            "cycle.fee-il-enter-floor-blood",
            () =>
              evaluateFeeIlEnterBlockedKernel({
                model: pool.feeIlModel,
                feesMeasured: true,
                mature: false,
                binUtilizationKnown: pool.known.binUtilization,
                ilProtectionEnabled: true,
                minFeeIlRatioPpb,
                candidateThresholdPpb: BigInt(policy.minFeeIlRatioPpm ?? 0) * 1500n,
                label: frame.poolAddress,
              }),
            () => true,
          );
          if (!feeIlEnterFloorRejected(frame.quantized, blocked)) return false;
          yield* rt.audit
            .recordDecision({
              timestamp: Date.now(),
              cycleId: frame.cycleId,
              poolAddress: frame.poolAddress,
              action: "ENTER",
              confidence: 0,
              reasoning: `[fee-il-gate] Fee/IL ratio ${frame.feeIlRatio.toFixed(2)} below minimum ${rt.config.minFeeIlRatio} — would-be conf ${resolveNormalEntryConfidence(frame.momentumMetrics, rt.config.entryMomentumReferenceBins, rt.config.entryMomentumConfBoost).toFixed(2)}`,
              metrics: frame.metrics,
              riskResult: {
                approved: false,
                reason: `[fee-il-gate] Fee/IL ${frame.feeIlRatio.toFixed(2)} < ${rt.config.minFeeIlRatio}`,
              },
              executed: false,
              paperTrading: rt.config.paperTrading,
            })
            .pipe(Effect.catch(() => Effect.void));
          return true;
        });
      }

      if (yield* checkFeeIlEnterGate()) return yield* rejectOn("fee-il-gate");

      // [fee-volatility-gate] fee yield vs the IL of a one-sigma adverse move
      // at the pool's OBSERVED per-cycle volatility, priced over the expected
      // hold. `feeIlRatio` only sees recent DRIFT, so a pool that is violent
      // but ended the window flat reads cheap. SHIPS DISABLED (default off =
      // today's behaviour): no calibrated floor exists yet — the 60-day ledger
      // carries no entry-time fee APR or σ — so the ratio is measured and
      // logged now and a floor is set only from forward data. Measured
      // (datapi) fees only; unusable inputs fail open.
      function feeVolatilityInput(): FeeVolatilityInput | null {
        if (!feesMeasuredOf(frame.metrics)) return null;
        const tvlUsd = frame.pool.tvlUsd;
        return {
          binIds: frame.recentBins,
          binStep: frame.pool.binStep,
          stepMs: rt.config.scanIntervalMs,
          holdMs: rt.config.feeVolatilityHoldMs ?? 3_600_000,
          feeYieldPerDay: tvlUsd > 0 ? frame.pool.fees24hUsd / tvlUsd : 0,
          concentration: computeConcentrationMultiplier(frame.metrics.binArray),
          minRatio: rt.config.feeVolatilityMinRatio ?? 1,
        };
      }

      function recordFeeVolatilityRejection(
        input: FeeVolatilityInput,
        verdict: FeeVolatilityVerdict,
      ): Effect.Effect<void, never> {
        const ratioText = (verdict.ratio ?? 0).toFixed(2);
        const sigmaText = ((verdict.sigmaHold ?? 0) * 100).toFixed(2);
        const holdText = (input.holdMs / 3_600_000).toFixed(1);
        logger.info(
          `[fee-volatility-gate] Rejecting ENTER ${frame.poolAddress} — fee/IL-vol ratio ${ratioText} < ${input.minRatio}`,
        );
        return rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: `[fee-volatility-gate] measured fees cover ${ratioText}× the IL of a one-sigma ${sigmaText}% move over ${holdText}h (floor ${input.minRatio}×) — volatility outruns the fee yield`,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: `[fee-volatility-gate] ratio ${ratioText} < ${input.minRatio}`,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
      }

      function checkFeeVolatilityGate(): Effect.Effect<boolean, never> {
        return Effect.gen(function* () {
          if (rt.config.feeVolatilityGateEnabled !== true) return false;
          const input = feeVolatilityInput();
          if (input === null) return false;
          const verdict = feeVolatilityVerdict(input);
          if (verdict.ratio !== null) {
            logger.info(
              `[fee-volatility] ${frame.poolAddress} fee/IL-vol ratio ${verdict.ratio.toFixed(2)} (σ hold ${((verdict.sigmaHold ?? 0) * 100).toFixed(2)}%, hold ${(input.holdMs / 3_600_000).toFixed(1)}h)`,
            );
          }
          if (!verdict.rejects) return false;
          yield* recordFeeVolatilityRejection(input, verdict);
          return true;
        });
      }

      if (yield* checkFeeVolatilityGate()) return yield* rejectOn("fee-volatility-gate");

      // [lvr-gate] continuous concentrated-liquidity LVR hurdle: a tight band's
      // curvature makes continuous arbitrage bleed σ²/8 × the concentration
      // factor per day even on a flat window. Rejects only when the MEASURED
      // (datapi) fee yield cannot cover that LVR at MIN_FEE_TO_LVR_RATIO.
      // Shipped default 0 returns before measuring; modeled fees / unknown
      // volatility / unusable model inputs fail open.
      if ((yield* evaluateLvrFeeHurdleGate(rt, frame)).blocked) {
        return yield* rejectOn("lvr-gate");
      }
      const tsVerdict = evaluateEnterQualityOracle(firedGates);
      const applied = yield* failOpenPromise(
        "cycle.enter-quality-blood-primary",
        () => resolveBloodOrchestratorEnterQuality({ input: firedGates, tsVerdict }),
        () => tsVerdict,
      );
      return applied.action === "REJECT";
    });
  }
  // Modeled/fabricated fee/IL (feeIlRatioKnown=false — gecko's binStep
  // base-rate model, or heuristic) never gates the candidate in EITHER
  // direction: the Data API exposes per-pool baseFeePct, so the generic
  // model can OVERSTATE a pool's base fee and the modeled ratio can
  // OVERSTATE economics — a modeled number gets no vote here. The fee/IL
  // conjunct is therefore conditional (true when the ratio is unknown) and
  // the pool is admitted on the MEASURED conditions only — real volume
  // authenticity, on-chain bin utilization, and TVL. This matches the
  // [fee-il-gate] floor and the weightedEntryScore fee term above/below,
  // which also skip the modeled ratio. A heuristic pool still cannot enter:
  // it fails volumeAuthenticityKnown below.
  // Measured-candidate + weighted-score gate: admitted on MEASURED conditions only.
  function evaluateEnterCandidate(enterGateRejected: boolean): Effect.Effect<
    {
      readonly rejected: boolean;
      readonly qualified: boolean;
      readonly entryScore: number | null;
    },
    never
  > {
    // oxlint-disable-next-line complexity -- one batched Blood round-trip plus the existing candidate audit path.
    return Effect.gen(function* () {
      // Blood-primary entry-geometry decisions are loaded before Phase 2;
      // load them here too when a degraded/early path skipped that pass.
      if (frame.bloodEntryKernels === undefined && needsBloodEntryGeometry(rt, frame)) {
        yield* loadBloodEntryGeometryKernelDecisions(rt, frame);
      }
      if (enterGateRejected) return { rejected: true, qualified: false, entryScore: null };
      // One batched Blood round-trip for this pool-cycle's candidate legs. The
      // remaining families fall back to the exact TypeScript oracle without
      // spawning a worker when the flags are off.
      const pool = frame.quantized.pool;
      const policy = frame.quantized.policy;
      const requests: Array<BloodEntryKernelRequest<unknown>> = [];
      const volumeReq =
        pool.volumeAuthMilli !== null && policy.entryVolumeAuthFloorMilli !== null
          ? volumeAuthRequest("volume-auth", [
              {
                name: "candidate",
                measured: pool.known.volumeMeasured,
                authMilli: pool.volumeAuthMilli,
                floorMilli: policy.entryVolumeAuthFloorMilli,
              },
            ])
          : null;
      if (volumeReq !== null) requests.push(volumeReq);
      const binReq =
        pool.binUtilizationActive !== null && pool.binUtilizationTotal !== null
          ? binUtilizationRequest("bin-utilization", [
              {
                name: "candidate",
                binKnown: pool.known.binUtilization,
                activeCount: pool.binUtilizationActive,
                totalBins: pool.binUtilizationTotal,
                thresholdBps: CANDIDATE_BIN_UTILIZATION_THRESHOLD_BPS,
              },
            ])
          : null;
      if (binReq !== null) requests.push(binReq);
      const tvlReq =
        pool.tvlMicro !== null &&
        (policy.laneMinTvlMicro !== null || policy.candidateTvlFloorMicro !== null)
          ? tvlThresholdRequest("tvl-threshold-candidate", [
              {
                name: "candidate",
                tvlMicro: pool.tvlMicro,
                thresholdMicro:
                  policy.laneMinTvlMicro !== null
                    ? policy.laneMinTvlMicro
                    : policy.candidateTvlFloorMicro,
              },
            ])
          : null;
      if (tvlReq !== null) requests.push(tvlReq);
      const batchResult = yield* failOpenPromise(
        "cycle.entry-candidate-blood",
        () => runBloodEntryBatch(requests, { pool: frame.poolAddress }),
        () => null,
      );
      const feeIlPasses: boolean = yield* failOpenPromise(
        "cycle.fee-il-candidate-leg-blood",
        () => {
          if (policy.minFeeIlRatioPpm === null) {
            return Promise.resolve(!pool.known.feesMeasured);
          }
          return evaluateFeeIlCandidateLegKernel({
            model: pool.feeIlModel,
            feesMeasured: pool.known.feesMeasured,
            mature: false,
            binUtilizationKnown: pool.known.binUtilization,
            ilProtectionEnabled: policy.ilProtectionEnabled,
            minFeeIlRatioPpb: BigInt(policy.minFeeIlRatioPpm) * 1000n,
            candidateThresholdPpb: BigInt(policy.minFeeIlRatioPpm) * 1500n,
            label: frame.poolAddress,
          });
        },
        () => !pool.known.feesMeasured,
      );
      let candidateKernel: EnterCandidateKernelDecisions;
      if (batchResult !== null) {
        const volume: VolumeAuthDecision | undefined =
          volumeReq === null ? undefined : volumeReq.read(batchResult)["candidate"];
        const bin: BinUtilizationDecision | undefined =
          binReq === null ? undefined : binReq.read(batchResult)["candidate"];
        const tvl: TvlThresholdDecision | undefined =
          tvlReq === null ? undefined : tvlReq.read(batchResult)["candidate"];
        candidateKernel = {
          volumeAuthPasses: volume?.passes,
          binUtilizationPasses: bin?.above,
          tvlPasses: tvlReq === null ? undefined : (tvl?.aboveTwoX ?? false),
          feeIlPasses,
        };
      } else {
        // Primary kernels unavailable: fail closed (deny candidacy).
        candidateKernel = {
          volumeAuthPasses: volumeReq === null ? undefined : false,
          binUtilizationPasses: binReq === null ? undefined : false,
          tvlPasses: tvlReq === null ? undefined : false,
          feeIlPasses,
        };
      }
      // Candidate gates + weighted score come from the unified pure core over
      // the edge-quantized pool context (#889 Slice 1); live keeps only the
      // audit-row vocabulary and the would-be-confidence suffix.
      const verdict = evaluateEnterCandidateVerdict(frame.quantized, candidateKernel);
      // Candidate-gate and weighted-score verdicts come from the Blood
      // assemblies in primary mode (PRISM_BLOOD_ORCHESTRATOR=primary, canary
      // paper only), the TS oracle otherwise; a Blood error or mismatch falls
      // back to the TS verdict with a warning and a counter.
      const tsGateVerdict = {
        passed: verdict.failures.length === 0,
        failures: verdict.failures.map((failure) => failure.leg),
      };
      const appliedGate = yield* failOpenPromise(
        "cycle.candidate-gate-blood-primary",
        () =>
          resolveBloodOrchestratorCandidateGate({
            input: candidateGateInputFromContext(frame.quantized),
            tsVerdict: tsGateVerdict,
          }),
        () => tsGateVerdict,
      );
      const weightedScoreOrdering = {
        candidateGatesPassed: verdict.failures.length === 0,
        entryScorePpm: verdict.entryScorePpm,
        thresholdPpm: frame.quantized.policy.weightedEntryScoreThresholdPpm,
      };
      const tsWeightedScoreVerdict = evaluateWeightedScoreOracle(weightedScoreOrdering);
      const appliedWeightedScore = yield* failOpenPromise(
        "cycle.weighted-score-blood-primary",
        () =>
          resolveBloodOrchestratorWeightedScore({
            input: weightedScoreOrdering,
            tsVerdict: tsWeightedScoreVerdict,
          }),
        () => tsWeightedScoreVerdict,
      );
      const candidatePassed = appliedGate.passed && appliedWeightedScore.action === "PASS";
      if (!candidatePassed) {
        const detail =
          verdict.tag === "[weighted-score]"
            ? `[weighted-score] score ${(verdict.entryScore ?? Number.NaN).toFixed(3)} <= threshold ${rt.config.weightedEntryScoreThreshold} (would-be conf ${resolveNormalEntryConfidence(frame.momentumMetrics, rt.config.entryMomentumReferenceBins, rt.config.entryMomentumConfBoost).toFixed(2)})`
            : (verdict.reasoning ?? "");
        // Explicit [candidate-gate] / [weighted-score] rejection instead of a
        // silent fallthrough to default HOLD: the audit row names every
        // failing leg with its actual/required values. Like the ENTER slot
        // push, the rejection consumes the ENTER slot — no default HOLD
        // follows. Early-rejected pools never reach here (their gate already
        // audited), so this row is the only candidate-gate record for the
        // pool-cycle.
        yield* rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "ENTER",
            confidence: 0,
            reasoning: detail,
            metrics: frame.metrics,
            riskResult: {
              approved: false,
              reason: detail,
            },
            executed: false,
            paperTrading: rt.config.paperTrading,
          })
          .pipe(Effect.catch(() => Effect.void));
        return { rejected: true, qualified: false, entryScore: null };
      }
      return { rejected: false, qualified: true, entryScore: verdict.entryScore };
    });
  }
  return {
    normalLaneEntryEligible,
    checkEnterPoolEligibility,
    checkEnterWalletReadGate,
    checkEnterWalletRefreshGate,
    checkEnterBackoffGate,
    checkEnterCooldownGate,
    checkEnterUtcSessionGate,
    checkEnterPoolLossMemoryGate,
    checkEnterChurnGate,
    checkEnterTokenBlockGate,
    checkEnterWashGate,
    removeRawEnterDecisions,
    gateHotWindowEntry,
    evaluateFallenAngelEnter,
    checkEnterQualityGates,
    evaluateEnterCandidate,
  };
}
