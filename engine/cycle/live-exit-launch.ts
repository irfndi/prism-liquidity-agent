/**
 * Launch-mode exit lifecycle (timebox, volume-decay, drawdown, fee/IL,
 * stale-no-fee, equity take-profit) and runner scale-in helpers split out of
 * live-exit-evaluation.ts.
 */
import { feesMeasuredOf } from "../fee-known-replay.js";
import { scaleInBandKernel, scaleInTopUpLegUsdKernel } from "../blood-entry-kernels.js";
import { trimOldestMapEntries } from "../bounded-collections.js";
import { SOL_MINT } from "../constants.js";
import type { PositionRecord } from "../db-service.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { evaluateLaunchFeeIlExit } from "./fee-il-live-kernels.js";
import {
  isLaunchRunnerPosition,
  scaleInTopUpUsd,
  shouldScaleInRunner,
  shouldScaleInWinner,
} from "../launch-position.js";
import {
  LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD,
  launchPositionExit,
} from "../blood-launch-exit-kernels.js";
import {
  emptyLaunchLaneBranches,
  evaluateLaunchLaneOracle,
  launchLaneExitBranch,
  type LaunchLaneVerdict,
} from "../blood-launch-lane.js";
import type { AgentDecision } from "../types.js";
import { resolveBloodOrchestratorLaunchLane } from "./blood-orchestrator-shadow.js";
import { EMPTY_TOKEN_PRICES, MAX_TRACKED_POOL_STATE, logger } from "./cycle-support.js";
import { clampRunnerHalfWidth, resolveRunnerDipOffset } from "./entry-geometry.js";
import {
  describeLaunchDrawdownExit,
  describeLaunchTimeboxExit,
  describeLaunchVolumeDecayExit,
  launchEquityTakeProfitTriggered,
  measureCurrentLaunchFees1h,
  resolveLaunchDrawdownPct,
  resolveScaleInSolCost,
  resolveScaleInTrigger,
  trackLaunchFeePeak,
  trailingEquityUsd,
} from "./launch-helpers.js";
import { isStaleRead, poolHasStaleRead } from "./pool-frame-helpers.js";
import { failOpenPromise } from "../promise-seam.js";
import * as Effect from "effect/Effect";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LaunchFees1h, LifecycleExit } from "./live-program-model.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { launchPositionMaxSizeUsdFor } from "./runtime-capital.js";

type LaunchExitHelpers = Pick<
  LivePoolFrame,
  | "measureLaunchFees1h"
  | "describeLaunchExitReason"
  | "evaluateLaunchTpExit"
  | "launchExitEvaluation"
  | "evaluateLaunchExit"
  | "sizeScaleInTopUp"
  | "emitScaleInDecision"
  | "maybeScaleInRunner"
>;

export function createLaunchExitHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): LaunchExitHelpers {
  // Launch 1h-fee measurement (datapi only) + tracked-peak update for the
  // volume-decay gate. A non-datapi source degrades the gate with a bounded
  // per-position warning; datapi-up-but-window-missing is routine debug.
  function measureLaunchFees1h(pos: PositionRecord): LaunchFees1h {
    const currentFees1hUsd = measureCurrentLaunchFees1h(
      frame.pool.statsSource,
      frame.datapiStats?.feeTvlRatio1h ?? null,
      frame.pool.tvlUsd,
    );
    if (currentFees1hUsd === null) {
      if (frame.pool.statsSource !== "datapi") {
        logger.warn("Launch position: 1h fees unmeasured — volume-decay gate degraded", {
          pool: pos.poolAddress,
          position: pos.positionId,
          statsSource: frame.pool.statsSource,
        });
      } else {
        logger.debug("Launch position: 1h fees unmeasured — volume-decay gate skipped", {
          pool: pos.poolAddress,
          position: pos.positionId,
        });
      }
    }
    const peakFees1hUsd = trackLaunchFeePeak(rt.launchPeakFees1h, pos.positionId, currentFees1hUsd);
    trimOldestMapEntries(rt.launchPeakFees1h, MAX_TRACKED_POOL_STATE);
    return { currentFees1hUsd, peakFees1hUsd };
  }
  // Launch lifecycle (Launch Mode v2): time-box, 1h-fee volume-decay,
  // peak-value drawdown, fee/IL floor, stale out-of-range no-fee exit. Runs
  // whenever a stored position is a launch position — INDEPENDENT of the
  // entry flags. Stale-no-fee requires fresh datapi-measured fees <= the
  // dust floor and a matured out-of-range stint; unmeasured/stale inputs
  // fail closed.
  /** Human-readable detail for a launch-lifecycle exit reason. */
  function describeLaunchExitReason(
    launchReason: string,
    pos: PositionRecord,
    fees: LaunchFees1h,
  ): string {
    if (launchReason === "timebox") {
      return describeLaunchTimeboxExit(pos.timestamp, rt.config.launchTimeboxHours);
    }
    if (launchReason === "volume-decay") {
      return describeLaunchVolumeDecayExit(
        fees.currentFees1hUsd,
        rt.config.launchVolumeDecayExitPct,
        fees.peakFees1hUsd,
      );
    }
    if (launchReason === "drawdown") {
      return describeLaunchDrawdownExit(
        trailingEquityUsd(pos),
        resolveLaunchDrawdownPct(
          isLaunchRunnerPosition(pos),
          rt.config.launchRunnerDrawdownPct,
          rt.config.launchExitDrawdownPct,
        ),
        pos.highestValueUsd,
      );
    }
    if (launchReason === "fee-il") {
      return `fee/IL ${frame.metrics.feeIlRatio.toFixed(2)} < 0.5`;
    }
    if (launchReason === "stale-no-fee") {
      const oorMinutes =
        pos.outOfRangeSince === null ? 0 : Math.max(0, (Date.now() - pos.outOfRangeSince) / 60_000);
      return `out of range ${oorMinutes.toFixed(1)}m >= ${rt.config.launchStaleExitMinutes ?? 20}m with measured 1h fees $${(fees.currentFees1hUsd ?? 0).toFixed(2)} <= $${LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD.toFixed(2)}`;
    }
    return "exit";
  }
  /** Launch equity take-profit (Heart Attack TP): launch positions are
   *  exempt from the generic trailing stop, so without this a runner
   *  that doubled gives the gain back to the timebox/drawdown exits. */
  function evaluateLaunchTpExit(pos: PositionRecord): LifecycleExit | null {
    // Mark-dependent: without a verified current mark (failed live read /
    // cached paper inputs) the equity figure is unknown, not a profit.
    if (pos.valueMarkKnown !== true) return null;
    const triggered = launchEquityTakeProfitTriggered({
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      depositedUsd: pos.depositedUsd,
      thresholdPct: rt.config.launchTakeProfitPct ?? 0,
      denomination: rt.config.launchTakeProfitDenomination ?? "usd",
      entrySolPriceUsd: pos.entrySolPriceUsd ?? null,
      // #620: SOL denomination keys off the full validated live cycle price
      // (unknown → trigger disabled), never the budget-capped reserve
      // estimate or the config fallback.
      exitSolPriceUsd: rt.liveCycleSolPriceUsd,
    });
    if (!triggered) return null;
    return {
      reasoning: `[launch-tp] Equity PnL reached +${((rt.config.launchTakeProfitPct ?? 0) * 100).toFixed(1)}% target (${rt.config.launchTakeProfitDenomination ?? "usd"}) — take profit`,
    };
  }
  async function launchExitEvaluation(pos: PositionRecord, fees: LaunchFees1h) {
    const feesMeasuredFresh = frame.poolStateFresh && feesMeasuredOf(frame.metrics);
    const feeIlExitFires = await evaluateLaunchFeeIlExit(frame.metrics, feesMeasuredFresh);
    return launchPositionExit({
      createdAtMs: pos.timestamp,
      now: Date.now(),
      timeboxHours: rt.config.launchTimeboxHours ?? 6,
      volumeDecayExitPct: rt.config.launchVolumeDecayExitPct ?? 0.1,
      // Runner mode uses the shakeout-tolerant drawdown; otherwise the crash
      // calibration applies.
      drawdownPct: resolveLaunchDrawdownPct(
        isLaunchRunnerPosition(pos),
        rt.config.launchRunnerDrawdownPct,
        rt.config.launchExitDrawdownPct,
      ),
      currentFees1hUsd: fees.currentFees1hUsd,
      peakFees1hUsd: fees.peakFees1hUsd,
      // Equity stock vs equity peak (highestValueUsd now tracks equity):
      // comparing banked-fee-inclusive peak to a fee-exclusive mark
      // would overstate drawdown by the banked amount.
      currentValueUsd: trailingEquityUsd(pos),
      // Seed the drawdown peak from the deposit: highestValueUsd stays
      // null until the position appreciates, so an initial 25% loss
      // would otherwise never trip the drawdown gate. A stale (blind)
      // mark OR an unknown mark provenance disables ONLY this
      // mark-dependent rule so the remaining mark-independent rules
      // (timebox, volume-decay, fee-IL) still run.
      peakValueUsd:
        isStaleRead(frame, pos) || pos.valueMarkKnown !== true
          ? null
          : (pos.highestValueUsd ?? pos.depositedUsd),
      // Fee-purity + observation freshness: a modeled ratio
      // (gecko/heuristic) must never fire the launch fee-il exit, and neither
      // may a measured-looking ratio computed from cached/snapshot inputs —
      // the kernel's `fees_measured` flag is that same fresh+datapi gate. The
      // kernel also carries the bin-utilization veto (unknown bins inflate the
      // ratio via the 1× IL multiplier).
      feeIlExitFires,
      staleExitMinutes: rt.config.launchStaleExitMinutes ?? 20,
      outOfRangeSinceMs: pos.outOfRangeSince,
      // Fresh + datapi-measured only: a degraded/cached or non-datapi
      // zero-fee print can never fire the stale-no-fee exit.
      feesMeasuredFresh: frame.poolStateFresh && feesMeasuredOf(frame.metrics),
    });
  }
  function evaluateLaunchExit(
    pos: PositionRecord,
    fees: LaunchFees1h,
  ): Effect.Effect<LifecycleExit | null, never> {
    if (pos.positionMode !== "launch") return Effect.succeed(null);
    // The per-branch firing verdicts are handed to the Blood launch-lane
    // assembly: primary mode applies the Blood verdict
    // (PRISM_BLOOD_ORCHESTRATOR=primary, canary paper only), shadow mode
    // compares it, off leaves the TS verdict. A Blood error or mismatch
    // falls back to the TS verdict with a warning and a counter.
    const firedLaneBranches = emptyLaunchLaneBranches();
    const finishLane = (
      decision: LifecycleExit | null,
    ): Effect.Effect<LifecycleExit | null, never> =>
      Effect.gen(function* () {
        const tsVerdict = evaluateLaunchLaneOracle(firedLaneBranches);
        const applied = yield* failOpenPromise(
          "cycle.launch-lane-blood-primary",
          () => resolveBloodOrchestratorLaunchLane({ input: firedLaneBranches, tsVerdict }),
          () => tsVerdict,
        );
        return applied.action === "NONE" ? null : decision;
      });
    // Profits lock before the loss-side lifecycle rules below.
    const tpExit = evaluateLaunchTpExit(pos);
    if (tpExit !== null) {
      firedLaneBranches["launch-tp"] = true;
      return finishLane(tpExit);
    }
    // Stale marks disable only the drawdown input (peakValueUsd null);
    // timebox / volume-decay / fee-IL are mark-independent and still vote.
    return Effect.gen(function* () {
      const decision = yield* failOpenPromise(
        "cycle.launch-exit-evaluation-blood",
        async () => {
          const launchExitEval = await launchExitEvaluation(pos, fees);
          if (!launchExitEval.exit) return null;
          // The peak is NOT deleted here: the exit decision may still be
          // blocked downstream — the peak stays until the position actually
          // closes (see the launchPeakFees1h prune in the close path).
          const launchReason = launchExitEval.reason ?? "exit";
          const laneBranch = launchLaneExitBranch(launchReason);
          if (laneBranch !== null) firedLaneBranches[laneBranch] = true;
          return {
            reasoning: `[launch-${launchReason}] ${describeLaunchExitReason(launchReason, pos, fees)}`,
          };
        },
        () => null,
      );
      return yield* finishLane(decision);
    });
  }
  // Runner scale-in (Heart Attack step 2): the dip band TRACKS the falling
  // price — re-anchor at dip% below the NEW price and top up with fresh
  // quote capital via the atomic rebalance. Runs only when the launch exit
  // did NOT fire this cycle — never scale into a dying position.
  /** Size a runner scale-in top-up leg in that token's atomics (live price
   *  only). Unavailable decimals/price top out at 0 and the top-up is
   *  skipped. The leg is chosen by the target band (see scaleInBandLeg):
   *  a wholly below-market dip band is funded by token Y alone — sizing
   *  token X there would deposit zero (SDK depositOnlyY ignores amountX). */
  function sizeScaleInTopUp(topUpUsd: number, mint: string): Effect.Effect<bigint, never> {
    return Effect.gen(function* () {
      const decimals = yield* rt.adapter
        .getTokenDecimals(mint)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      // Live price only — a hardcoded fallback must never size a
      // top-up (useFallback: false; an unavailable price tops out at
      // 0 and the top-up is skipped).
      const price = (yield* rt.adapter
        .getTokenPrices([mint], { useFallback: false })
        .pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES))))[mint];
      if (decimals === null || price == null || price <= 0) return 0n;
      return BigInt(Math.floor((topUpUsd / price) * 10 ** decimals));
    });
  }
  /** Emit the scale-in REBALANCE (SOL-reserved, dip-anchored, width-capped).
   * Null when the batch SOL budget cannot cover the top-up.
   */
  function emitScaleInDecision(
    pos: PositionRecord,
    topUpUsd: number,
    topUp: { readonly amountXAtomic: bigint; readonly amountYAtomic: bigint },
    scaleInReason: string | null | undefined,
    dipOffsetOverride?: number,
  ): Effect.Effect<AgentDecision | null, never> {
    return Effect.gen(function* () {
      // Reserve the SOL the top-up costs (autonomous canary/live
      // swaps SOL for a non-SOL quote leg): skip — never force —
      // when the batch budget cannot cover it, exactly like ENTER.
      const solCostLamports = yield* resolveScaleInSolCost(
        rt.solFundedEntryMode,
        topUpUsd,
        resolveCycleSolPriceUsd({
          paperTrading: rt.config.paperTrading,
          entrySolPriceUsd: rt.entrySolPriceUsd,
          liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
          paperFallbackSolPriceUsd: rt.config.solPriceUsd,
        }),
        frame.pool.tokenX === SOL_MINT || frame.pool.tokenY === SOL_MINT,
      );
      function reserveScaleInSol(solCostLamports: bigint): boolean {
        if (solCostLamports <= 0n) return true;
        if (rt.entrySolBudgetLamports < solCostLamports) return false;
        rt.entrySolBudgetLamports -= solCostLamports;
        return true;
      }
      if (!reserveScaleInSol(solCostLamports)) {
        logger.info("Runner scale-in skipped — SOL budget insufficient", {
          pool: frame.poolAddress,
          position: pos.positionId,
        });
        return null;
      }
      const dipOffset =
        dipOffsetOverride ??
        resolveRunnerDipOffset(frame.pool.binStep, rt.config.launchRunnerDipPct);
      const runnerWidth = clampRunnerHalfWidth(
        dipOffset,
        rt.config.launchRunnerHalfWidthBins,
        rt.config.maxRebalanceRangeBins,
      );
      // EMIT a position-targeted REBALANCE decision: the normal
      // executor runs it through risk.evaluate (safety pause),
      // the agent overlay and the paper/live dispatch — after every
      // exit gate has had its say this cycle.
      return {
        action: "REBALANCE",
        poolAddress: frame.poolAddress,
        positionId: pos.positionId,
        confidence: 1,
        reasoning: `[launch-scale-in] ${scaleInReason ?? "price step reached"}`,
        rebalanceParams: {
          newLowerBinId: frame.pool.activeBinId - runnerWidth + dipOffset,
          newUpperBinId: frame.pool.activeBinId + runnerWidth + dipOffset,
          slippageBps: rt.config.maxSwapSlippageBps ?? 50,
          topUp,
          topUpUsd,
        },
      } as const;
    });
  }
  function scaleInApplies(
    scale: boolean,
    action: LaunchLaneVerdict["action"],
    positionPubKey: string | null,
  ): boolean {
    return scale && action === "REBALANCE" && positionPubKey !== null;
  }

  function maybeScaleInRunner(
    pos: PositionRecord,
    launchLifecycle: LifecycleExit | null,
  ): Effect.Effect<AgentDecision | null, never> {
    if (launchLifecycle !== null) return Effect.succeed(null);
    // Scale-in is an add: blocked while the position's mark OR any sibling
    // position on the pool is blind (sizing sums all pool positions).
    if (poolHasStaleRead(frame)) return Effect.succeed(null);
    if (!(
      isLaunchRunnerPosition(pos) &&
      (rt.config.launchRunnerScaleInEnabled !== false ||
        rt.config.launchWinnerScaleInEnabled === true)
    )) {
      return Effect.succeed(null);
    }
    async function sizeRunnerTopUp(): Promise<number> {
      // Per-pool allocation headroom: a scale-in ADDS new capital to
      // the pool's aggregate exposure — the same cap the risk tail
      // applies to entries. Paper reads the live cash ledger, not the
      // cycle-start wallet snapshot.
      const cashUsd = rt.config.paperTrading
        ? Math.max(rt.paperCashUsd, 0)
        : rt.lastWalletBalanceUsd;
      const poolExposureUsd = Array.from(rt.trackedPositions.values())
        .filter((p) => p.poolAddress === frame.poolAddress)
        .reduce((sum, p) => sum + p.currentValueUsd, 0);
      const portfolioValueUsd =
        cashUsd +
        (rt.config.paperTrading ? rt.paperRentLockedUsd : 0) +
        Array.from(rt.trackedPositions.values()).reduce((sum, p) => sum + p.currentValueUsd, 0);
      const poolCapUsd = Math.max(
        0,
        (rt.config.maxPerPoolAllocationPct ?? 0.4) * portfolioValueUsd - poolExposureUsd,
      );
      return scaleInTopUpUsd({
        walletUsd: cashUsd,
        sizePct: rt.config.launchRunnerScaleInSizePct ?? 0.25,
        poolCapUsd,
        maxTopUpUsd: await launchPositionMaxSizeUsdFor(rt, portfolioValueUsd),
      });
    }

    function pickScaleInDecision() {
      const trigger = resolveScaleInTrigger(
        pos.launchRunnerAnchorPrice,
        frame.pool.currentPrice,
        rt.config.launchRunnerScaleInStepPct,
        pos.launchRunnerSteps,
        rt.config.launchRunnerScaleInMaxSteps,
      );
      if (rt.config.launchRunnerScaleInEnabled !== false) {
        const dip = shouldScaleInRunner(trigger);
        if (dip.scale) return { decision: dip, winner: false };
      }
      if (rt.config.launchWinnerScaleInEnabled === true) {
        const equityPositive =
          pos.currentValueUsd + pos.cumulativeFeesClaimedUsd + pos.cumulativeRewardsClaimedUsd >
          pos.depositedUsd;
        const winner = shouldScaleInWinner({ ...trigger, equityPositive });
        if (winner.scale) return { decision: winner, winner: true };
      }
      return {
        decision: { scale: false, reason: null },
        winner: false,
      };
    }

    async function resolveScaleInTopUpTarget(winner: boolean, topUpUsd: number) {
      const dipOffset = winner
        ? 0
        : resolveRunnerDipOffset(frame.pool.binStep, rt.config.launchRunnerDipPct);
      const runnerWidth = clampRunnerHalfWidth(
        dipOffset,
        rt.config.launchRunnerHalfWidthBins,
        rt.config.maxRebalanceRangeBins,
      );
      const leg = await scaleInBandKernel({
        activeBinId: frame.pool.activeBinId,
        newLowerBinId: frame.pool.activeBinId - runnerWidth + dipOffset,
        newUpperBinId: frame.pool.activeBinId + runnerWidth + dipOffset,
      });
      return { dipOffset, leg, legUsd: await scaleInTopUpLegUsdKernel(leg, topUpUsd) };
    }

    // The runner/winner scale-in branch verdict is handed to the Blood
    // launch-lane assembly: primary mode applies the Blood action, shadow mode
    // compares it, off leaves the TS verdict.
    const resolveScaleInLane = (scale: boolean, winner: boolean) =>
      Effect.gen(function* () {
        const laneBranches = emptyLaunchLaneBranches();
        if (scale) {
          laneBranches[winner ? "scale-in-winner" : "scale-in-runner"] = true;
        }
        const tsVerdict = evaluateLaunchLaneOracle(laneBranches);
        return yield* failOpenPromise(
          "cycle.launch-lane-blood-primary",
          () => resolveBloodOrchestratorLaunchLane({ input: laneBranches, tsVerdict }),
          () => tsVerdict,
        );
      });

    return Effect.gen(function* () {
      const { decision: scaleInDecision, winner } = pickScaleInDecision();
      const applied = yield* resolveScaleInLane(scaleInDecision.scale, winner);
      if (scaleInApplies(scaleInDecision.scale, applied.action, pos.positionPubKey)) {
        const topUpUsd = yield* failOpenPromise(
          "cycle.scale-in-topup-blood",
          () => sizeRunnerTopUp(),
          () => 0,
        );
        // Size the top-up in the leg(s) that fund the TARGET band — the
        // same band emitScaleInDecision builds below: a wholly
        // below-market dip band takes token Y only, an above-market band
        // token X only, a centered (winner) band splits evenly. Passing
        // the wrong leg deposits zero on-chain (SDK ignores it).
        const { dipOffset, leg, legUsd } = yield* Effect.tryPromise({
          try: () => resolveScaleInTopUpTarget(winner, topUpUsd),
          catch: (cause) => new Error(cause instanceof Error ? cause.message : String(cause)),
        }).pipe(Effect.orDie);
        const amountXAtomic =
          legUsd.xUsd > 0 ? yield* sizeScaleInTopUp(legUsd.xUsd, frame.pool.tokenX) : 0n;
        const amountYAtomic =
          legUsd.yUsd > 0 ? yield* sizeScaleInTopUp(legUsd.yUsd, frame.pool.tokenY) : 0n;
        const sized =
          leg === "x"
            ? amountXAtomic > 0n
            : leg === "y"
              ? amountYAtomic > 0n
              : amountXAtomic > 0n && amountYAtomic > 0n;
        if (topUpUsd >= 5 && sized) {
          return yield* emitScaleInDecision(
            pos,
            topUpUsd,
            { amountXAtomic, amountYAtomic },
            scaleInDecision.reason,
            dipOffset,
          );
        }
      }
      return null;
    });
  }
  return {
    measureLaunchFees1h,
    describeLaunchExitReason,
    evaluateLaunchTpExit,
    launchExitEvaluation,
    evaluateLaunchExit,
    sizeScaleInTopUp,
    emitScaleInDecision,
    maybeScaleInRunner,
  };
}
