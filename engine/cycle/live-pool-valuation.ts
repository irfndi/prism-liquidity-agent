/**
 * Pool-setup position valuation, stale-read tracking, degraded entry gates and
 * ENTER gate maintenance for the live evaluatePool kernel.
 */

import { feesMeasuredOf } from "../fee-known-replay.js";
import { classifyOorSideKernel } from "../blood-entry-subkernels.js";
import { advancePositionRangeStatsPrimary } from "../blood-range-stats-kernels.js";
import { evaluateStatsSourceComparableKernel } from "../blood-provenance-kernels.js";
import { failOpenPromise } from "../promise-seam.js";
import { setBoundedMap } from "../bounded-collections.js";
import { PositionRecord } from "../db-service.js";
import { emitPositionOorEvent } from "../companion-events.js";
import { resolveLegacyPositionFundedBounds, type OorSide } from "../entry-range-guard.js";
import { resolveCycleSolPriceUsd } from "../entry-sol-budget.js";
import { persist, persistMetadataIfSupported, positionsForPool } from "../execution-helpers.js";
import { isFeeDecayNormalLane } from "../fee-decay-exit.js";
import {
  compoundAllocationHeadroomUsd,
  paperFarmRewardsAccrualUsd,
  resolveCompoundTargetUsd,
  resolveModeledBaseFeeRate,
  stableDailyFeesUsd,
  valueBinsUsd,
} from "../fee-capture.js";
import { isHotWindowSolBidPosition } from "../hot-window-sol-bid.js";
import { isNormalBidAskRestingAboveBand } from "../normal-bidask-lifecycle.js";
import { isMarketRunnerAprQualified, isMarketRunnerPool } from "../market-runner.js";
import { usdBelowUsdThreshold, usdToMicroUsdField } from "../fixed-usd.js";
import { paperMarkTotalUsd } from "../paper-execution.js";
import { updatePaperShadowHedgeForPosition } from "../paper-ledger.js";
import {
  advanceEquityPeak,
  applyCompoundToCostBasis,
  type EquityPeakSpikeCorroboration,
  equityPeakCorroboratorFor,
  equityPeakSpike,
  paperClmmMarkDetailsUsd,
} from "../pnl.js";
import { accumulateSolFlow, solFlowValue } from "../sol-flows.js";
import {
  advancePositionRangeStats,
  parsePositionRangeStats,
  positionRangeStatsMetadataKey,
} from "../range-stats.js";
import { evaluateCompoundGate } from "../risk-service.js";
import { snapshotPriceDrift, windowPriceChangePct } from "../scan-set.js";
import { projectPoolFacts } from "../pool-facts.js";
import { PairRoutePool } from "../sibling-pool.js";
import { assessToxicGap } from "../toxic-gap.js";
import {
  AgentDecision,
  BinArray,
  PoolState,
  hasMeasuredVolume,
  poolQuotePriceUsd,
  positivePriceOrNull,
} from "../types.js";
import {
  EMPTY_TOKEN_PRICES,
  MAX_TRACKED_POOL_STATE,
  TokenPriceMap,
  logger,
} from "./cycle-support.js";
import { claimIntervalMsForPosition, compoundYieldGateFor } from "./derived-money-audit.js";
import { trailingEquityUsd } from "./launch-helpers.js";
import {
  PaperAccrualEventMetadata,
  computePaperFeeAccrualDetailed,
  paperCompoundDue,
} from "./paper-economics.js";
import {
  poolStateFromSnapshotFallback,
  readLatestFallbackSnapshot,
} from "./pool-state-hydration.js";
import { estimatePositionValue } from "./position-mark.js";
import { closeExternallyAbsent, isSafetyBinsSkippable } from "./position-reconcile.js";
import {
  isActiveUniverseSafetyExclusion,
  type UniverseSafetyExclusion,
} from "../universe-safety-exclusion.js";
import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import { feeKnownKernel, paperFeeAccrualAllowedKernel } from "../blood-policy-kernels.js";
import { volumeAuthFeeBandForPoolKernel } from "../blood-ops-market-guards-kernels.js";
import { VOLUME_AUTH_FEE_BAND_FAIL_CLOSED } from "../strategy-service.js";
import type { ValuedBinUsd } from "../fee-capture.js";
import type { PaperShadowHedgeMarkDetails } from "../paper-ledger.js";
import type { MeteoraPoolStats } from "../services.js";
import type { LivePoolFrame } from "./live-pool-types.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { prospectiveLaneFor } from "./runtime-lane-helpers.js";
import type { CompoundYieldGate } from "../compound-yield-gate.js";

/**
 * The paper SOL deep-bid research lane and the hot-window single-sided SOL bid
 * both open OUTSIDE their own range: the paper mark must normalize the anchor
 * to the funded leg instead of falling back to a flat HODL (which would hide a
 * filled bid's real IL once price falls through it).
 */
function paperMarkAllowsOutsideAnchor(solBidResearch: boolean, pos: PositionRecord): boolean {
  return solBidResearch || isHotWindowSolBidPosition(pos);
}

type PoolValuationHelpers = Pick<
  LivePoolFrame,
  | "resolveTvlDropOnChainTvl"
  | "knownPairSiblings"
  | "trackPositionRange"
  | "reconcileExternalCloses"
  | "recordChainReadOutcome"
  | "refreshPositionValue"
  | "maintainHeldPositionsAfterGateFailure"
  | "buildDegradedEntryGates"
  | "runEntryGatesWithPositionMaintenance"
  | "pruneLaunchPeakFees"
  | "pruneFeeDecayPeaks"
  | "logToxicGapShadow"
  | "runPoolEntryGates"
>;

export function createPoolValuationHelpers(
  rt: LiveProgramRuntime,
  frame: LivePoolFrame,
): PoolValuationHelpers {
  /**
   * Effective funded range for a position: new entries persist funded bounds,
   * legacy single-sided rows are clamped to their entry active bin so OOR
   * tracking never treats empty bins on the unfunded side as live range.
   */
  async function effectivePositionBounds(pos: PositionRecord): Promise<{
    readonly lowerBinId: number;
    readonly upperBinId: number;
  }> {
    const resolved = await resolveLegacyPositionFundedBounds({
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      entryActiveBinId: pos.activeBinId,
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
      lastRebalanceAt: pos.lastRebalanceAt,
    });
    return resolved.ok
      ? { lowerBinId: resolved.lowerBinId, upperBinId: resolved.upperBinId }
      : { lowerBinId: pos.lowerBinId, upperBinId: pos.upperBinId };
  }
  function resolveTvlDropOnChainTvl(): Effect.Effect<number | null, Error> {
    return Effect.gen(function* () {
      if (Number.isFinite(frame.freshPoolStateTvlUsd) && frame.freshPoolStateTvlUsd > 0) {
        return frame.freshPoolStateTvlUsd;
      }
      if (frame.tvlDropCorroborationRead === undefined) {
        const onChainPool = yield* rt.adapter
          .getPoolState(frame.poolAddress)
          .pipe(Effect.catch(() => Effect.succeed(null)));
        frame.tvlDropCorroborationRead = onChainPool?.tvlUsd ?? null;
      }
      return frame.tvlDropCorroborationRead;
    });
  }
  // Sibling route/vamp guard inputs: known pair siblings come from the
  // last ranked universe. Both sides need MEASURED stats — a modeled fee
  // could fabricate a route comparison — so unmeasured pools fail open.
  function knownPairSiblings(candidate: PoolState): ReadonlyArray<PairRoutePool> | null {
    if (rt.config.siblingPoolGuardEnabled !== true) return null;
    if (candidate.statsSource !== "datapi") return null;
    const pairKey = [candidate.tokenX, candidate.tokenY].sort().join("|");
    const rows = rt.marketRankedPools
      .filter(
        (rank) =>
          rank.pool.address !== candidate.address &&
          [rank.pool.tokenX, rank.pool.tokenY].sort().join("|") === pairKey,
      )
      .slice(0, 8);
    if (rows.length === 0) return null;
    return rows.map((rank) => ({
      address: rank.pool.address,
      tvlUsd: rank.pool.tvlUsd,
      volume24hUsd: rank.pool.volume24hUsd,
      fees24hUsd: rank.pool.fees24hUsd,
    }));
  }
  // OOR tracking must run before EXIT conditions so that out-of-range
  // cycle counts accumulate even when fee/IL triggers an EXIT.
  function trackPositionRange(
    pos: PositionRecord,
    pool: PoolState,
  ): Effect.Effect<
    {
      readonly inRange: boolean;
      readonly oorSide: OorSide;
      readonly lowerBinId: number;
      readonly upperBinId: number;
    },
    never
  > {
    // oxlint-disable-next-line complexity -- existing OOR tracking plus the venue facts projection.
    return Effect.gen(function* () {
      const bounds = yield* failOpenPromise(
        "valuation.effective-bounds",
        () => effectivePositionBounds(pos),
        () => ({ lowerBinId: pos.lowerBinId, upperBinId: pos.upperBinId }),
      );
      // Venue-normalized range/OOR projection: bin bounds are read only for
      // bin venues; other venues decide from bps facts instead.
      const facts = projectPoolFacts({
        venue: pos.venue ?? "meteora-dlmm",
        activeBinId: pool.activeBinId,
        lowerBinId: bounds.lowerBinId,
        upperBinId: bounds.upperBinId,
        binStep: pool.binStep,
      });
      const inRange = facts.inRange ?? (facts.ranged ? false : true);
      const oorSide: OorSide = facts.ranged
        ? (facts.oorSide ??
          (yield* failOpenPromise(
            "valuation.oor-side",
            () => classifyOorSideKernel(bounds.lowerBinId, bounds.upperBinId, pool.activeBinId),
            () => null,
          )))
        : null;
      pos.oorSide = oorSide;
      const nowMs = Date.now();
      let previousRangeStats = rt.positionRangeStatsCache.get(pos.positionId);
      if (previousRangeStats === undefined) {
        const raw = yield* rt.db
          .getMetadata(positionRangeStatsMetadataKey(pos.positionId))
          .pipe(Effect.catch(() => Effect.succeed(null)));
        previousRangeStats = parsePositionRangeStats(raw) ?? undefined;
      }
      const nextRangeStats = yield* failOpenPromise(
        "valuation.advance-range-stats",
        () => advancePositionRangeStatsPrimary(previousRangeStats ?? null, { nowMs, inRange }),
        () => advancePositionRangeStats(previousRangeStats ?? null, { nowMs, inRange }),
      );
      rt.positionRangeStatsCache.set(pos.positionId, nextRangeStats);
      yield* persistMetadataIfSupported(
        rt.db,
        positionRangeStatsMetadataKey(pos.positionId),
        JSON.stringify(nextRangeStats),
      );
      if (!inRange) {
        if (pos.outOfRangeSince === null) {
          pos.outOfRangeSince = nowMs;
          emitPositionOorEvent(pos, {
            side: oorSide,
            activeBinId: pool.activeBinId,
            lowerBinId: bounds.lowerBinId,
            upperBinId: bounds.upperBinId,
          });
          if (isNormalBidAskRestingAboveBand(pos, pool.activeBinId)) {
            // A resting bid starts above its own band by design: this is not
            // the "fees stopped accruing" incident a critical OOR alert names.
            logger.info("[normal-bidask] resting bid sits above its band by design (unfilled)", {
              pool: frame.poolAddress,
              position: pos.positionId,
              activeBinId: pool.activeBinId,
              upperBinId: bounds.upperBinId,
            });
          } else {
            yield* rt.alertSvc.sendAlert({
              type: "position_out_of_range",
              severity: "critical",
              message:
                `Position ${pos.positionId} out of range on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ` +
                `active bin ${pool.activeBinId} is outside [${bounds.lowerBinId}, ${bounds.upperBinId}] — fees stopped accruing`,
              poolAddress: frame.poolAddress,
              positionId: pos.positionId,
              data: {
                activeBinId: pool.activeBinId,
                lowerBinId: bounds.lowerBinId,
                upperBinId: bounds.upperBinId,
                oorSide,
              },
            });
          }
        }
        pos.oorCycleCount++;
      } else {
        pos.outOfRangeSince = null;
        pos.oorCycleCount = 0;
        // Range-consumption warning: alert once per cooldown when the active
        // bin has drifted ≥80% toward an edge of the position range.
        const halfWidth = (bounds.upperBinId - bounds.lowerBinId) / 2;
        if (halfWidth > 0) {
          const rangeCenter = (bounds.lowerBinId + bounds.upperBinId) / 2;
          const consumedPct = Math.abs(pool.activeBinId - rangeCenter) / halfWidth;
          if (consumedPct >= 0.8) {
            yield* rt.alertSvc.sendAlert({
              type: "range_warning",
              severity: "warning",
              message:
                `Range ${(consumedPct * 100).toFixed(0)}% consumed on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ` +
                `active bin ${pool.activeBinId} nearing edge of [${bounds.lowerBinId}, ${bounds.upperBinId}]`,
              poolAddress: frame.poolAddress,
              positionId: pos.positionId,
              data: {
                activeBinId: pool.activeBinId,
                lowerBinId: bounds.lowerBinId,
                upperBinId: bounds.upperBinId,
                consumedPct,
              },
            });
          }
        }
      }
      return { inRange, oorSide, lowerBinId: bounds.lowerBinId, upperBinId: bounds.upperBinId };
    });
  }
  // Per-cycle external-close reconcile: one position fetch per pool,
  // matched per position pubkey so a sibling's external close only
  // removes its own record. Returns the surviving positions.
  function reconcileExternalCloses(
    poolPositions: ReadonlyArray<PositionRecord>,
  ): Effect.Effect<PositionRecord[], never> {
    if (!(rt.adapter.hasWallet() && poolPositions.some((p) => p.positionPubKey !== null))) {
      return Effect.succeed([...poolPositions]);
    }
    // oxlint-disable-next-line complexity -- wallet-head cache + per-position close loop.
    return Effect.gen(function* () {
      const walletAddress = rt.adapter.getWalletAddress();
      if (!walletAddress) return [...poolPositions];
      const walletHeadReader = rt.adapter.getWalletPositionHeads;
      let onChainIds: ReadonlySet<string> | null;
      if (walletHeadReader !== undefined) {
        if (
          rt.cycleWalletPositionHeads === null ||
          rt.cycleWalletPositionHeads.walletAddress !== walletAddress
        ) {
          const rows = yield* walletHeadReader(walletAddress).pipe(
            Effect.catch((err) => {
              logger.error(
                "Per-cycle reconcile: failed to fetch wallet position heads — skipping",
                {
                  pool: frame.poolAddress,
                  err: String(err),
                },
              );
              return Effect.succeed(null);
            }),
          );
          rt.cycleWalletPositionHeads = { walletAddress, rows };
        }
        const cachedHeads = rt.cycleWalletPositionHeads;
        if (cachedHeads === null || cachedHeads.rows === null) return [...poolPositions];
        onChainIds = new Set(
          cachedHeads.rows
            .filter((row) => row.poolAddress === frame.poolAddress)
            .map((row) => row.positionPubKey),
        );
      } else {
        const onChainPositions = yield* rt.adapter
          .getPositions(frame.poolAddress, walletAddress)
          .pipe(
            Effect.catch((err) => {
              logger.error("Per-cycle reconcile: failed to fetch positions — skipping", {
                pool: frame.poolAddress,
                err: String(err),
              });
              return Effect.succeed(null);
            }),
          );
        if (onChainPositions === null) return [...poolPositions];
        onChainIds = new Set(onChainPositions.map((p) => p.id));
      }
      const survivors: PositionRecord[] = [];
      for (const pos of poolPositions) {
        if (pos.positionPubKey && !onChainIds.has(pos.positionPubKey)) {
          logger.warn(
            `Per-cycle reconcile: position ${pos.positionId} on ${frame.poolAddress} no longer on-chain — closing ledger without realized PnL`,
          );
          const closed = yield* closeExternallyAbsent(rt.db, pos, "cycle");
          if (!closed) {
            survivors.push(pos);
            continue;
          }
          rt.trackedPositions.delete(pos.positionId);
          yield* rt.memory
            .upsert({
              category: "warning",
              content: `Position ${pos.positionId} on ${frame.poolAddress} was closed externally during this cycle. Removed from tracking.`,
              poolAddress: frame.poolAddress,
            })
            .pipe(Effect.catch(() => Effect.void));
        } else {
          survivors.push(pos);
        }
      }
      return survivors;
    });
  }
  /**
   * Record one live chain-read outcome with the stale-read tracker.
   * Live chain reads only: paper marks are local computations (no-op in
   * paper trading) and a missing adapter method (test mocks) attempts
   * no read, so neither is tracked. The episode-crossing failure warns
   * exactly once (tracker-gated) — no per-cycle spam.
   */
  function recordChainReadOutcome(
    pos: PositionRecord,
    realMark: number | null,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      if (
        rt.config.paperTrading ||
        pos.positionPubKey == null ||
        rt.adapter.getPositionValueUsd == null
      )
        return;
      if (realMark !== null) {
        rt.stalePositionReads.recordSuccess(pos.positionId, Date.now());
        return;
      }
      const staleStatus = rt.stalePositionReads.recordFailure(
        pos.positionId,
        Date.now(),
        rt.staleReadThresholds,
      );
      if (!staleStatus.episodeStarted) return;
      logger.warn("[stale-read] position mark unreadable — blind-mark gates suppressed", {
        pool: frame.poolAddress,
        position: pos.positionId,
        sinceLastSuccessMs: staleStatus.sinceLastSuccessMs,
      });
      yield* rt.memory
        .upsert({
          category: "warning",
          content:
            `Position ${pos.positionId} on ${frame.poolAddress}: live mark read failing ` +
            `(${Math.round(staleStatus.sinceLastSuccessMs / 60_000)}m since last success) — ` +
            "mark-based EXIT gates suppressed and adds blocked until the read recovers " +
            "or the forced-exit limit is reached.",
          poolAddress: frame.poolAddress,
        })
        .pipe(Effect.catch(() => Effect.void));
    });
  }
  /**
   * Advance a position's trailing-equity peak through the plausibility guard.
   * A single-step advance beyond the ceiling is a data glitch (stale bin
   * reserves vs position shares produced the live 1,489× HELP/SOL mark on
   * 2026-12-26), never value: refuse the ratchet and log it so operators see
   * the bad mark immediately. `allowSpike` is only set for a mark a second,
   * genuinely fresh read has corroborated (see `EquityPeakSpikeCorroborator`).
   */
  function advancePositionEquityPeak(
    pos: PositionRecord,
    equityValueUsd: number,
    allowSpike = false,
  ): number | null {
    const spike = equityPeakSpike({
      highestValueUsd: pos.highestValueUsd ?? null,
      depositedUsd: pos.depositedUsd,
      equityValueUsd,
      valueMarkKnown: pos.valueMarkKnown === true,
    });
    if (spike !== null && !allowSpike) {
      logger.warn("Implausible equity peak advance rejected — mark kept off the peak", {
        pool: frame.poolAddress,
        position: pos.positionId,
        depositedUsd: pos.depositedUsd,
        priorPeak: spike.priorPeakUsd,
        observedEquityUsd: spike.observedEquityUsd,
        ceilingUsd: spike.ceilingUsd,
      });
    }
    return advanceEquityPeak({
      highestValueUsd: pos.highestValueUsd ?? null,
      depositedUsd: pos.depositedUsd,
      equityValueUsd,
      valueMarkKnown: pos.valueMarkKnown === true,
      allowSpike,
    });
  }
  /** Structured fields for one rejected implausible-mark observation. */
  function logPositionSpikeRejection(
    pos: PositionRecord,
    equityValueUsd: number,
    corroboration: EquityPeakSpikeCorroboration,
  ): void {
    const spike = corroboration.spike;
    const candidate = corroboration.candidate;
    logger.warn("Implausible equity mark rejected — prior accepted mark preserved", {
      pool: frame.poolAddress,
      position: pos.positionId,
      depositedUsd: pos.depositedUsd,
      priorPeak: spike === null ? null : spike.priorPeakUsd,
      observedEquityUsd: spike === null ? equityValueUsd : spike.observedEquityUsd,
      ceilingUsd: spike === null ? null : spike.ceilingUsd,
      candidateAgeMs: candidate === null ? null : Date.now() - candidate.firstSeenAtMs,
    });
  }

  /**
   * Commit one observed mark through the plausibility guard + time-separated
   * corroboration (2026-12-26 HELP/SOL): a single-step >5× mark is a data
   * glitch until a second, genuinely fresh read (>= 61 s, past the adapter's
   * 60 s mark cache) agrees. A rejected observation must NOT become
   * `currentValueUsd` and must leave the mark unknown, or compounding
   * (`applyCompoundToCostBasis` re-latches `max(peak, currentValueUsd + fees)`
   * in both the paper and live claim paths), tremor and take-profit would
   * consume the glitch.
   */
  function applyObservedPositionMark(
    pos: PositionRecord,
    estimatedValue: number,
    markKnown: boolean,
    equityValueUsd: number,
  ): void {
    const corroboration = equityPeakCorroboratorFor(rt).observe(
      pos.positionId,
      {
        highestValueUsd: pos.highestValueUsd ?? null,
        depositedUsd: pos.depositedUsd,
        equityValueUsd,
        valueMarkKnown: markKnown,
      },
      Date.now(),
    );
    if (corroboration.verdict === "pending") {
      logPositionSpikeRejection(pos, equityValueUsd, corroboration);
      // Keep the last accepted mark and peak; make the provenance unknown so
      // every mark-gated consumer (trailing stop, loss cap, take profit,
      // compounding) skips instead of voting on the glitch.
      pos.valueMarkKnown = false;
      return;
    }
    pos.currentValueUsd = estimatedValue;
    pos.valueMarkKnown = markKnown;
    if (corroboration.verdict === "corroborated") {
      logger.info("Implausible equity mark corroborated by a second fresh read", {
        pool: frame.poolAddress,
        position: pos.positionId,
        equityValueUsd,
        priorPeak: corroboration.spike === null ? null : corroboration.spike.priorPeakUsd,
      });
    }
    pos.highestValueUsd = advancePositionEquityPeak(
      pos,
      equityValueUsd,
      corroboration.verdict === "corroborated",
    );
  }
  // Value estimation per position (feeds the trailing stop and the
  // REBALANCE gas gate). PRIMARY mark: the real on-chain position value;
  // FALLBACK: the range-aware CLMM mark for paper positions (or cost basis
  // when entry legs are unknown), HODL-anchored for live. Paper
  // notional-fee accrual books Data-API-measured CLAIM income only — never
  // modeled or fabricated fees.
  function refreshPositionValue(
    pos: PositionRecord,
    pool: PoolState,
    markInputsFresh: boolean,
  ): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const fundedBounds = yield* failOpenPromise(
        "valuation.effective-bounds",
        () => effectivePositionBounds(pos),
        () => ({ lowerBinId: pos.lowerBinId, upperBinId: pos.upperBinId }),
      );
      pos.oorSide = yield* failOpenPromise(
        "valuation.oor-side",
        () =>
          classifyOorSideKernel(fundedBounds.lowerBinId, fundedBounds.upperBinId, pool.activeBinId),
        () => null,
      );
      const realMark =
        pos.positionPubKey != null && rt.adapter.getPositionValueUsd != null
          ? yield* rt.adapter
              .getPositionValueUsd(frame.poolAddress, pos.positionPubKey)
              .pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      yield* frame.recordChainReadOutcome(pos, realMark);
      // Explicit null check (not `??`): the adapter contract returns null
      // when the mark is unavailable, never 0 — a genuine 0-valued position
      // is real data (dust) and must not silently fall back to the
      // price-anchored mark. Paper positions have no on-chain account, so
      // mark them with the range-aware CLMM value (out-of-range IL shows
      // up in unrealized PnL instead of hiding behind the HODL flat);
      // live fallback stays HODL-anchored.
      const paperMarkDetails =
        pos.positionPubKey == null
          ? paperClmmMarkDetailsUsd({
              depositedUsd: pos.depositedUsd,
              entryPriceUsd: pos.entryPriceUsd,
              anchorBinId: pos.activeBinId,
              currentPrice: pool.currentPrice,
              lowerBinId: fundedBounds.lowerBinId,
              upperBinId: fundedBounds.upperBinId,
              binStep: pool.binStep,
              entryAmountXUsd: pos.entryAmountXUsd,
              entryAmountYUsd: pos.entryAmountYUsd,
              valuationAnchorPriceUsd: pos.valuationAnchorPriceUsd,
              valuationAnchorBinId: pos.valuationAnchorBinId,
              valuationAnchorValueUsd: pos.valuationAnchorValueUsd,
              valuationAnchorQuotePriceUsd: pos.valuationAnchorQuotePriceUsd,
              currentQuotePriceUsd: poolQuotePriceUsd(pool),
              allowSingleSidedOutsideAnchor: paperMarkAllowsOutsideAnchor(
                frame.solBidResearch,
                pos,
              ),
            })
          : null;
      const paperMark = paperMarkTotalUsd(paperMarkDetails);
      const fallbackMark = paperMark ?? estimatePositionValue(pos, pool);
      const estimatedValue = realMark !== null ? realMark : fallbackMark;
      // Provenance for P&L-gated exits: a live fallback (HODL/deposit) is
      // NOT a valuation of what a close would withdraw, while paper's
      // fallback is exactly the mark its settlement books. The paper mark
      // is priced from `pool.currentPrice`, so it is only a CURRENT
      // valuation when `markInputsFresh` holds — a mark computed from a
      // cached/snapshot pool is stale and must not vote (the loss cap and
      // trailing stop would otherwise close on an old print after the
      // market recovered). A live mark read fresh from chain stays
      // authoritative either way.
      const markKnown = realMark !== null || (pos.positionPubKey == null && markInputsFresh);
      // Peak tracks the trailing-stop EQUITY stock (mark + banked fees
      // net of recompounded), not the fee-blind principal mark — see
      // trailingEquityUsd. Legacy mark-only peaks are ≤ equity peaks, so
      // the first post-deploy cycles can only understate drawdown.
      const equityValueUsd = trailingEquityUsd({
        currentValueUsd: estimatedValue,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
        depositedUsd: pos.depositedUsd,
        entryAmountXUsd: pos.entryAmountXUsd,
        entryAmountYUsd: pos.entryAmountYUsd,
      });
      applyObservedPositionMark(pos, estimatedValue, markKnown, equityValueUsd);
      // Paper auto-compound simulation helpers (see accruePaperPositionFees).
      function paperAutoCompoundActive(): boolean {
        return (
          rt.config.autoCompoundFees === true &&
          (rt.config.feeDestination ?? "compound") === "compound"
        );
      }
      function paperCompoundSnapshot() {
        const open = Array.from(rt.trackedPositions.values());
        const portfolioValueUsd =
          Math.max(rt.paperCashUsd, 0) +
          open.reduce((sum, tracked) => sum + Math.max(tracked.currentValueUsd, 0), 0);
        const poolExposureUsd = open
          .filter((tracked) => tracked.poolAddress === frame.poolAddress)
          .reduce((sum, tracked) => sum + Math.max(tracked.currentValueUsd, 0), 0);
        return { portfolioValueUsd, poolExposureUsd };
      }
      function scalePaperCompoundBasis(targetUsd: number): void {
        const anchorValueBefore = pos.valuationAnchorValueUsd ?? pos.depositedUsd;
        const compounded = applyCompoundToCostBasis({
          depositedUsd: pos.depositedUsd,
          currentValueUsd: pos.currentValueUsd,
          highestValueUsd: pos.highestValueUsd,
          compoundedFeesUsd: targetUsd,
        });
        pos.depositedUsd = compounded.depositedUsd;
        pos.currentValueUsd = compounded.currentValueUsd;
        pos.highestValueUsd = compounded.highestValueUsd;
        if (pos.valuationAnchorValueUsd != null) {
          pos.valuationAnchorValueUsd += targetUsd;
        }
        if (
          pos.entryAmountXUsd == null ||
          pos.entryAmountYUsd == null ||
          !(anchorValueBefore > 0)
        ) {
          return;
        }
        const scale = (anchorValueBefore + targetUsd) / anchorValueBefore;
        pos.entryAmountXUsd *= scale;
        pos.entryAmountYUsd *= scale;
      }
      function applyPaperCompound(
        targetUsd: number,
        remainingPendingUsd: number,
        now: number,
        headroomUsd: number,
        thresholdUsd: number,
      ): Effect.Effect<void, never> {
        return Effect.gen(function* () {
          yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));
          yield* rt.db
            .savePositionEvent({
              id: randomUUID(),
              poolAddress: frame.poolAddress,
              positionPubKey: pos.positionPubKey,
              positionId: pos.positionId,
              event: "COMPOUND",
              valueUsd: targetUsd,
              feesUsd: null,
              price: pool.currentPrice,
              metadata: {
                kind: "paper_compound",
                disposition: "compounded",
                destination: "compound",
                compoundedFeesUsd: targetUsd,
                deferredFeesUsd: remainingPendingUsd,
                headroomUsd,
                thresholdUsd,
              },
              createdAt: now,
            })
            .pipe(Effect.catch(() => Effect.void));
        });
      }
      function paperMapNumber(map: ReadonlyMap<string, number>, key: string): number {
        return map.get(key) ?? 0;
      }
      function trackPaperCompoundFeeDelta(deltaFeesUsd: number): void {
        if (!paperAutoCompoundActive()) return;
        rt.paperPendingCompoundFeesUsd.set(
          pos.positionId,
          paperMapNumber(rt.paperPendingCompoundFeesUsd, pos.positionId) + deltaFeesUsd,
        );
      }
      /**
       * The `[compound-gate]` audit row for a paper decision, recorded on this
       * position's pool exactly like the live claim path's row so a paper A/B
       * reads the same reasoning a live operator would.
       */
      function recordPaperCompoundGateRow(gate: CompoundYieldGate): Effect.Effect<void, never> {
        return rt.audit
          .recordDecision({
            timestamp: Date.now(),
            cycleId: frame.cycleId,
            poolAddress: frame.poolAddress,
            action: "HOLD",
            confidence: 1,
            reasoning: gate.reason,
            riskResult: { approved: gate.verdict === "approved", reason: gate.reason },
            executed: true,
            paperTrading: rt.config.paperTrading,
            positionId: pos.positionId,
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      function maybeCompoundPaperFees(inRange: boolean, now: number): Effect.Effect<void, never> {
        if (!paperAutoCompoundActive()) return Effect.void;
        return Effect.gen(function* () {
          // AX-DERIVE: the same derived gate the live claim path runs. A paper
          // compound is the same bet on the same two measured terms, so a paper
          // arm that grew positions where (fee rate + exposure) was negative
          // would be measuring a policy the live engine refuses.
          const yieldGate = compoundYieldGateFor(rt, pos, now);
          if (yieldGate.verdict !== "approved") {
            yield* recordPaperCompoundGateRow(yieldGate);
            return;
          }
          const pendingUsd = paperMapNumber(rt.paperPendingCompoundFeesUsd, pos.positionId);
          const lastCompoundAt = paperMapNumber(rt.paperLastCompoundAt, pos.positionId);
          // AX-DERIVE: paper compounding follows the SAME derived cadence the
          // live claim path uses (time for this position's measured accrual to
          // reach the harvest-gate floor), so a paper A/B measures the cadence
          // the live engine would actually run.
          const compoundIntervalMs = claimIntervalMsForPosition(rt, pos, now).value;
          if (!paperCompoundDue(inRange, pendingUsd, lastCompoundAt, compoundIntervalMs, now)) {
            return;
          }
          const { portfolioValueUsd, poolExposureUsd } = paperCompoundSnapshot();
          const headroomUsd = compoundAllocationHeadroomUsd({
            portfolioValueUsd,
            maxPerPoolAllocationPct: rt.config.maxPerPoolAllocationPct,
            poolExposureUsd,
          });
          const targetUsd = resolveCompoundTargetUsd({
            netFeesUsd: pendingUsd,
            headroomUsd,
          });
          const gate = evaluateCompoundGate({
            netFeesUsd: targetUsd,
            minCompoundFeesUsd: rt.config.minCompoundFeesUsd,
            compoundGasBufferUsd: rt.config.compoundGasBufferUsd,
            rebalanceGasCostUsd:
              rt.config.rebalanceGasCostSol *
              resolveCycleSolPriceUsd({
                paperTrading: rt.config.paperTrading,
                entrySolPriceUsd: rt.entrySolPriceUsd,
                liveCycleSolPriceUsd: rt.liveCycleSolPriceUsd,
                paperFallbackSolPriceUsd: rt.config.solPriceUsd,
              }),
          });
          if (!gate.approved) return;
          scalePaperCompoundBasis(targetUsd);
          const remainingPendingUsd = Math.max(pendingUsd - targetUsd, 0);
          rt.paperPendingCompoundFeesUsd.set(pos.positionId, remainingPendingUsd);
          rt.paperLastCompoundAt.set(pos.positionId, now);
          yield* applyPaperCompound(
            targetUsd,
            remainingPendingUsd,
            now,
            headroomUsd,
            gate.thresholdUsd,
          );
        });
      }
      // Paper notional-fee accrual (parity with live, #324): a paper
      // position never claims on-chain, so accrue its MEASURED share of
      // the pool's real fees while the active bin sits in range — the
      // position's per-bin liquidity against the pool's reserves at the
      // active bin, falling back to stable-window fees × capped
      // concentration, then the legacy path. Costs debit once at close
      // (paperCloseCostsUsd) — never netted per cycle, so excess costs
      // cannot disappear into a floor. Do NOT touch currentValueUsd:
      // unrealized PnL already sums claimed fees (pnl.ts), so crediting
      // the value column too would double-add.
      function accruePaperPositionFees(markInputsFresh: boolean): Effect.Effect<void, never> {
        // oxlint-disable-next-line complexity -- fee + optional farm-reward accrual with provenance metadata.
        return Effect.gen(function* () {
          // A paper mark priced from cached/snapshot pool inputs must not
          // book fee income (or compound it) from market data the engine
          // did not read this cycle. Skip before the stamp so the next
          // fresh cycle accrues from the stored timestamp (capped 2x).
          if (!markInputsFresh) return;
          const accrualAllowed = yield* Effect.tryPromise(() =>
            paperFeeAccrualAllowedKernel(
              rt.config.paperTrading,
              pos.positionPubKey,
              pool.statsSource,
              { pool: frame.poolAddress },
            ),
          ).pipe(Effect.catch(() => Effect.succeed(false)));
          if (!accrualAllowed) {
            return;
          }
          const now = Date.now();
          const storedAccrualAt = rt.paperFeeAccrualAt.get(pos.positionId);
          // P2 first-tick fix: fall back to the position's entry timestamp
          // so elapsed <= 0 accrues zero, while a pre-existing/seeded
          // position still accrues for real time held on its first cycle.
          const lastAccrualAt =
            storedAccrualAt !== undefined
              ? storedAccrualAt
              : Number.isFinite(pos.timestamp) && pos.timestamp > 0
                ? pos.timestamp
                : now;
          rt.paperFeeAccrualAt.set(pos.positionId, now);
          const inRange =
            pool.activeBinId >= fundedBounds.lowerBinId &&
            pool.activeBinId <= fundedBounds.upperBinId;
          let valuedBins: ReadonlyArray<ValuedBinUsd> | null = null;
          let binsFallbackReason: string | null = "out-of-range";
          if (inRange) {
            const resolved = yield* resolvePaperAccrualBins(pool);
            valuedBins = resolved.valuedBins;
            binsFallbackReason = resolved.binsFallbackReason;
          }
          // Current position value (not immutable deposit) drives both
          // active-bin share and optional farm-reward accrual.
          const accrualPositionValueUsd =
            Number.isFinite(pos.currentValueUsd) && pos.currentValueUsd > 0
              ? pos.currentValueUsd
              : pos.depositedUsd;
          const detail = computePaperFeeAccrualDetailed({
            fees24hUsd: pool.fees24hUsd,
            tvlUsd: pool.tvlUsd,
            depositedUsd: accrualPositionValueUsd,
            activeBinId: pool.activeBinId,
            lowerBinId: fundedBounds.lowerBinId,
            upperBinId: fundedBounds.upperBinId,
            firstCycle: storedAccrualAt === undefined,
            elapsedMs: Math.max(0, now - lastAccrualAt),
            scanIntervalMs: rt.config.scanIntervalMs,
            rangeHalfWidthBins: Math.max(
              (fundedBounds.upperBinId - fundedBounds.lowerBinId) / 2,
              0,
            ),
            binStep: pool.binStep,
            stableDailyFeesUsd: stableDailyFeesUsd(pool.feeYieldWindows, pool.tvlUsd),
            valuedBins,
            entryDistribution: pos.entryDistribution ?? null,
          });
          // Optional farm rewards accrue on a separate ledger line (never
          // folded into swap-fee base/share) and are skipped cleanly when
          // the pool has no farm / APR.
          const farmRewardsUsd =
            rt.config.farmRewardsEnabled !== false && pool.hasFarm === true && detail.windowMs > 0
              ? paperFarmRewardsAccrualUsd({
                  farmAprPct: pool.farmAprPct,
                  positionValueUsd: accrualPositionValueUsd,
                  inRange,
                  elapsedMs: detail.windowMs,
                })
              : 0;
          let paperFlowSolWritten = false;
          if (farmRewardsUsd > 0) {
            const rewardValuation = solFlowValue(farmRewardsUsd, rt.liveCycleSolPriceUsd);
            pos.cumulativeRewardsClaimedUsd += farmRewardsUsd;
            pos.cumulativeRewardsClaimedSol = accumulateSolFlow(
              pos.cumulativeRewardsClaimedSol,
              rewardValuation.sol,
            );
            yield* rt.db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress: frame.poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "CLAIM",
                valueUsd: farmRewardsUsd,
                feesUsd: null,
                valueSol: rewardValuation.sol,
                feesSol: null,
                solPriceUsd: rewardValuation.solPriceUsd,
                price: pool.currentPrice,
                metadata: {
                  kind: "paper_farm_accrual",
                  farmAprPct: pool.farmAprPct ?? 0,
                  positionValueUsd: accrualPositionValueUsd,
                  elapsedMs: detail.windowMs,
                  solPriceUsd: rewardValuation.solPriceUsd,
                  rewardSol: rewardValuation.sol,
                },
                createdAt: now,
              })
              .pipe(Effect.catch(() => Effect.void));
            paperFlowSolWritten = true;
          }
          const deltaFeesUsd = detail.accrualUsd;
          const resolution = detail.resolution;
          if (deltaFeesUsd > 0 && resolution !== null) {
            const feeValuation = solFlowValue(deltaFeesUsd, rt.liveCycleSolPriceUsd);
            pos.cumulativeFeesClaimedUsd += deltaFeesUsd;
            pos.cumulativeFeesClaimedSol = accumulateSolFlow(
              pos.cumulativeFeesClaimedSol,
              feeValuation.sol,
            );
            const accrualMetadata: PaperAccrualEventMetadata = {
              kind: "paper_accrual",
              share: resolution.share,
              baseFeesUsd: resolution.baseFeesUsd,
              source: resolution.source,
              poolPerBinUsd: resolution.poolPerBinUsd,
              rangeBinsUsd: resolution.rangeBinsUsd,
              positionPerBinUsd: resolution.positionPerBinUsd,
              concentration: resolution.concentration,
            };
            if (binsFallbackReason != null) {
              accrualMetadata.binsFallbackReason = binsFallbackReason;
            }
            yield* rt.db
              .savePositionEvent({
                id: randomUUID(),
                poolAddress: frame.poolAddress,
                positionPubKey: pos.positionPubKey,
                positionId: pos.positionId,
                event: "CLAIM",
                valueUsd: deltaFeesUsd,
                feesUsd: deltaFeesUsd,
                valueSol: feeValuation.sol,
                feesSol: feeValuation.sol,
                solPriceUsd: feeValuation.solPriceUsd,
                price: pool.currentPrice,
                metadata: {
                  ...accrualMetadata,
                  solPriceUsd: feeValuation.solPriceUsd,
                  feesSol: feeValuation.sol,
                },
                createdAt: now,
              })
              .pipe(Effect.catch(() => Effect.void));
            trackPaperCompoundFeeDelta(deltaFeesUsd);
            yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));
            yield* maybeCompoundPaperFees(inRange, now);
            return;
          }
          if (paperFlowSolWritten) {
            yield* persist(`savePosition ${pos.positionId}`, rt.db.savePosition(pos));
          }
          yield* maybeCompoundPaperFees(inRange, now);
        });
      }

      /** Paper-only shadow hedge overlay; logic lives in top-level helpers. */
      function updatePaperShadowHedge(
        markDetails: PaperShadowHedgeMarkDetails | null,
      ): Effect.Effect<void, never> {
        return updatePaperShadowHedgeForPosition({
          db: rt.db,
          memory: rt.memory,
          config: rt.config,
          pos,
          pool,
          poolAddress: frame.poolAddress,
          markDetails,
          notedUnhedgeable: rt.hedgeShadowUnhedgeableNoted,
        });
      }

      /**
       * USD-valued bin reserves for the measured accrual share (#324):
       * this cycle's fetched bins priced with the pool's per-leg token
       * prices (#325 plumbing) and on-chain decimals. Every gap —
       * reserves not fetched, a leg price unknown, decimals unavailable
       * or unpriceable reserves — returns null + the reason, and the
       * accrual falls back down the chain. Never fails the cycle.
       */
      function resolvePaperAccrualBins(
        accrualPool: PoolState,
      ): Effect.Effect<
        { valuedBins: ReadonlyArray<ValuedBinUsd> | null; binsFallbackReason: string | null },
        never
      > {
        return Effect.gen(function* () {
          if (
            frame.cycleBinArray == null ||
            frame.cycleBinArray.reservesKnown === false ||
            frame.cycleBinArray.bins.length === 0
          ) {
            return { valuedBins: null, binsFallbackReason: "bins-unavailable" };
          }
          const priceX = positivePriceOrNull(accrualPool.tokenXPriceUsd);
          const priceY = poolQuotePriceUsd(accrualPool);
          if (priceX == null || priceY == null) {
            return { valuedBins: null, binsFallbackReason: "token-prices-unavailable" };
          }
          const decX = yield* rt.adapter
            .getTokenDecimals(accrualPool.tokenX)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const decY = yield* rt.adapter
            .getTokenDecimals(accrualPool.tokenY)
            .pipe(Effect.catch(() => Effect.succeed(null)));
          const valuedBins = valueBinsUsd({
            bins: frame.cycleBinArray.bins,
            tokenXPriceUsd: priceX,
            tokenYPriceUsd: priceY,
            tokenXDecimals: decX,
            tokenYDecimals: decY,
          });
          return valuedBins == null
            ? { valuedBins: null, binsFallbackReason: "bins-unpriceable" }
            : { valuedBins, binsFallbackReason: null };
        });
      }

      yield* accruePaperPositionFees(markInputsFresh);
      // The hedge simulator marks (and may rebalance) at the pool price.
      // A cached/snapshot pool price is not a current paper mark, so a
      // degraded cycle must not accrue funding or persist hedge state
      // from it. The update resumes on the next fresh read.
      if (markInputsFresh) yield* updatePaperShadowHedge(paperMarkDetails);
      // AX-PERF: narrow cycle-state write (mark/peak/fees/OOR) instead
      // of the 39-column savePosition upsert for every held position
      // every cycle. Lifecycle transitions keep using savePosition.
      yield* persist(
        `updatePositionCycleState ${pos.positionId}`,
        rt.db.updatePositionCycleState(pos.positionId, {
          currentValueUsd: pos.currentValueUsd,
          highestValueUsd: pos.highestValueUsd,
          cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
          outOfRangeSince: pos.outOfRangeSince,
          oorCycleCount: pos.oorCycleCount,
        }),
      );
    });
  }
  /**
   * Best-effort OOR + mark refresh for held positions when the gate phase
   * failed (issue #232). Deliberately independent of the datapi/metrics
   * pipeline: a minimal pool read supplies everything both trackers need.
   * Every failure is logged and swallowed, and the previous marks are left
   * in place — a stale mark is recoverable, a fabricated one is not.
   */
  function maintainHeldPositionsAfterGateFailure(gateError: Error): Effect.Effect<void, never> {
    return Effect.gen(function* () {
      const held = positionsForPool(rt.trackedPositions, frame.poolAddress);
      if (held.length === 0) return;
      logger.warn("Entry gates failed — refreshing held position marks independently", {
        pool: frame.poolAddress,
        positions: held.length,
        error: gateError.message,
      });
      const poolState = yield* rt.adapter.getPoolState(frame.poolAddress, { skipStats: true }).pipe(
        Effect.catch((err) => {
          // Nothing to refresh from. Leave prior OOR/mark state untouched.
          logger.warn("Held-position refresh skipped — pool state unavailable", {
            pool: frame.poolAddress,
            error: err instanceof Error ? err.message : String(err),
          });
          return Effect.succeed(null);
        }),
      );
      if (poolState === null) return;
      for (const pos of held) {
        yield* frame.trackPositionRange(pos, poolState).pipe(Effect.catch(() => Effect.void));
        yield* frame
          .refreshPositionValue(pos, poolState, true)
          .pipe(Effect.catch(() => Effect.void));
      }
    });
  }
  /**
   * Minimal exit context for a held pool whose entry-gate RPC/bin fetch
   * failed: use the cached/last-known or lightweight pool state + mark so
   * deterministic stop-loss, trailing-stop and stale-read forced EXITs
   * still evaluate instead of dropping every decision for the pool.
   * Returns null when no usable pool state exists (caller re-raises).
   */
  function buildDegradedEntryGates(gateError: Error) {
    // oxlint-disable-next-line complexity -- minimal exit context preserves every degraded mark field.
    return Effect.gen(function* () {
      const held = positionsForPool(rt.trackedPositions, frame.poolAddress);
      if (held.length === 0) return null;
      logger.warn("Entry gates failed — building minimal exit context for held positions", {
        pool: frame.poolAddress,
        positions: held.length,
        error: gateError.message,
      });
      let poolState: PoolState | null = null;
      let poolStateFresh = false;
      const light = yield* rt.adapter
        .getPoolState(frame.poolAddress, { skipStats: true })
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (light !== null) {
        poolState = light;
        poolStateFresh = true;
        setBoundedMap(rt.lastKnownPoolStates, frame.poolAddress, light, MAX_TRACKED_POOL_STATE);
      }
      poolState ??= rt.lastKnownPoolStates.get(frame.poolAddress) ?? null;
      if (poolState === null) {
        const latest = yield* readLatestFallbackSnapshot(rt.db, frame.poolAddress);
        if (latest !== null) {
          poolState = poolStateFromSnapshotFallback(frame.poolAddress, latest, held[0]!);
        }
      }
      if (poolState === null) return null;
      const degradedBinArray: BinArray = {
        lowerBinId: poolState.activeBinId,
        upperBinId: poolState.activeBinId,
        bins: [],
        activeBinId: poolState.activeBinId,
        binStep: poolState.binStep,
        reservesKnown: false,
      };
      const degradedFeeBand =
        poolState.statsSource === "datapi" && poolState.volume24hUsd > 0
          ? ((yield* failOpenPromise(
              "cycle.volume-auth-fee-band-blood",
              () => volumeAuthFeeBandForPoolKernel(poolState!),
              () => null,
            )) ?? VOLUME_AUTH_FEE_BAND_FAIL_CLOSED)
          : undefined;
      const degradedFeesMeasured = yield* failOpenPromise(
        "live-pool-valuation:fee-known",
        () => feeKnownKernel(poolState.statsSource),
        () => false,
      );
      const metrics = rt.strategy.computeMetrics(
        poolState,
        degradedBinArray,
        0,
        undefined,
        false,
        degradedFeeBand,
        degradedFeesMeasured,
      );
      logger.warn("Held-position minimal exit context active — ENTER/REBALANCE suppressed", {
        pool: frame.poolAddress,
        positions: held.length,
        statsSource: poolState.statsSource ?? "unknown",
      });
      return {
        halt: null,
        safetyRejected: false,
        metrics,
        quality: {
          metrics,
          warnings: ["[gate-degraded] entry gates unavailable — exit-only context"],
          hasRecentWarning: true,
          entryEligible: false,
        },
        pool: poolState,
        // False when the state came from `lastKnownPoolStates` or a
        // snapshot: price/bin-dependent exits and range mutations must
        // not treat cached inputs as current.
        poolStateFresh,
        binArray: degradedBinArray,
        datapiStats: null,
        datapiStatsObservedAtMs: null,
        datapiStatsPreservedDiscoveryFallback: false,
        poolFeeAprPct: 0,
        runnerAprOutlier: false,
        isMarketRunner: (_addr: string) => false,
        isMarketRunnerCandidate: (_addr: string) => false,
        w15Signals: { depeg: null, liquidityDrain: null },
        mintAuthorityRunnerExempt: false,
        known24hPriceChangePct: null,
        previousSnapshot: undefined,
        rawPoolTvlUsd: poolState.tvlUsd,
      };
    });
  }
  /**
   * The gate phase, with issue #232's maintenance fallback. On failure a
   * pool with held positions still runs the minimal exit context (stop-
   * loss/trailing/stale-read EXITs) instead of dropping all decisions; a
   * positionless pool (or one with no usable cached state) refreshes
   * marks and re-raises for the existing failure accounting.
   */
  function runEntryGatesWithPositionMaintenance() {
    return frame.runPoolEntryGates().pipe(
      Effect.catch((err) =>
        Effect.gen(function* () {
          const degraded = yield* frame.buildDegradedEntryGates(err);
          if (degraded !== null) {
            frame.gateDegraded = true;
            return degraded;
          }
          yield* frame.maintainHeldPositionsAfterGateFailure(err);
          return yield* Effect.fail(err);
        }),
      ),
    );
  }
  // Launch peak-fee pruning (Launch Mode v2): drop entries whose position
  // closed or left the launch lane. In-memory only — the time-box
  // exit backstops a restart.
  function pruneLaunchPeakFees(): void {
    if (rt.config.launchScanEnabled === true && rt.config.launchExecutionEnabled === true) {
      for (const pid of rt.launchPeakFees1h.keys()) {
        const tracked = rt.trackedPositions.get(pid);
        if (tracked === undefined || tracked.positionMode !== "launch") {
          rt.launchPeakFees1h.delete(pid);
        }
      }
    }
  }
  // Normal-lane fee-decay peak pruning: drop entries for closed positions or
  // rows outside the normal lane (launch/hot-window own their lifecycles).
  function pruneFeeDecayPeaks(): void {
    for (const pid of rt.feeDecayPeakCents.keys()) {
      const tracked = rt.trackedPositions.get(pid);
      if (
        tracked === undefined ||
        tracked.closedAt !== null ||
        !isFeeDecayNormalLane(tracked.positionMode)
      ) {
        rt.feeDecayPeakCents.delete(pid);
      }
    }
  }
  /**
   * Toxic-gap shadow signal (opt-in, never gates): pool price vs the
   * Jupiter-implied reference (leg-price ratio) beyond the fee band
   * marks likely informed flow. Logged for calibration against System
   * One's toxic-flow judgment; promotion to a gate requires measured
   * lift, mirroring the System One shadow discipline.
   */
  function logToxicGapShadow(): Effect.Effect<void, never> {
    if (rt.config.toxicGapEnabled !== true || rt.config.paperTrading) {
      return Effect.void;
    }
    function computeToxicVerdict(legPrices: TokenPriceMap): ReturnType<typeof assessToxicGap> {
      const priceX = legPrices[frame.pool.tokenX];
      const priceY = legPrices[frame.pool.tokenY];
      const legsKnown = priceX != null && priceY != null && priceX > 0 && priceY > 0;
      // SAFETY: legsKnown established both leg prices are finite positives.
      const referencePrice = legsKnown ? (priceY as number) / (priceX as number) : null;
      const baseFeeRate =
        resolveModeledBaseFeeRate({
          baseFeePct: frame.pool.baseFeePct,
          baseFeeRate: frame.pool.baseFeeRate,
          binStep: frame.pool.binStep,
        })?.rate ?? 0;
      return assessToxicGap({
        poolPrice: frame.pool.currentPrice,
        referencePrice,
        baseFeeRate,
        maxReferenceAgeMs: rt.config.toxicGapMaxReferenceAgeMs ?? 5_000,
        excessThresholdBps: rt.config.toxicGapExcessThresholdBps ?? 0,
      });
    }
    return Effect.gen(function* () {
      const legPrices = yield* rt.adapter
        .getTokenPrices([frame.pool.tokenX, frame.pool.tokenY], { useFallback: false })
        .pipe(Effect.catch(() => Effect.succeed(EMPTY_TOKEN_PRICES)));
      const toxic = computeToxicVerdict(legPrices);
      if (toxic.known && toxic.toxic) {
        logger.info("[toxic-gap] pool price beyond fee band vs reference — shadow signal", {
          pool: frame.poolAddress,
          gapBps: toxic.gapBps,
          feeBandBps: toxic.feeBandBps,
          excessBps: toxic.excessBps,
        });
      } else {
        logger.debug("[toxic-gap] shadow verdict", {
          pool: frame.poolAddress,
          known: toxic.known,
          toxic: toxic.toxic,
          reason: toxic.reason,
        });
      }
    });
  }
  /**
   * Issue #591: persist a deterministic safety exclusion unless an identical
   * fingerprint is already active — re-recording on every re-screen would
   * extend the TTL forever and defeat the bounded re-screen at expiry.
   */
  function recordUniverseExclusionIfStale(
    entry: UniverseSafetyExclusion,
  ): Effect.Effect<void, never> {
    const existing = rt.universeSafetyExclusions?.get(entry.poolAddress);
    if (
      existing !== undefined &&
      isActiveUniverseSafetyExclusion(existing, {
        tokenX: entry.tokenX,
        tokenY: entry.tokenY,
        allowTransferFeeTokens: entry.allowTransferFeeTokens,
        nowMs: entry.recordedAtMs,
      })
    ) {
      return Effect.void;
    }
    return rt.recordUniverseSafetyExclusion(entry);
  }
  /** Leg mints already known for a pool without RPC (ranked rows / last read). */
  function knownPoolMintsForExclusion(
    poolAddress: string,
  ): { readonly tokenX: string; readonly tokenY: string } | null {
    const market = rt.marketRankedByAddress.get(poolAddress)?.pool;
    if (market !== undefined) return { tokenX: market.tokenX, tokenY: market.tokenY };
    const launch = rt.launchRankedByAddress.get(poolAddress)?.pool;
    if (launch !== undefined) return { tokenX: launch.tokenX, tokenY: launch.tokenY };
    const lastKnown = rt.lastKnownPoolStates.get(poolAddress);
    if (lastKnown !== undefined) {
      return { tokenX: lastKnown.tokenX, tokenY: lastKnown.tokenY };
    }
    return null;
  }
  // Pool entry gates: stats, safety screen, metrics, hot-lane, quality.
  // halt is non-null when evaluation must stop for this pool.
  function runPoolEntryGates() {
    // oxlint-disable-next-line complexity -- ordered gate chain with pre-RPC fast reject.
    return Effect.gen(function* () {
      // BR20: gate-before-RPC fast reject for positionless pools with
      // fresh measured Data-API stats. Deterministic Data-API-only
      // rejections (blacklist verdict / TVL strictly below every enabled
      // lane's floor) return the exact same outcome as the full pipeline
      // without issuing getPoolState/getBinArray (or any pool RPC).
      const hasHeldPosition = positionsForPool(rt.trackedPositions, frame.poolAddress).length > 0;
      // Issue #591 persisted-exclusion fast path: a positionless pool under
      // an active deterministic safety exclusion (fingerprint-matched to its
      // CURRENT mints + transfer-fee flag) stops here — no Data API detail
      // read, getPoolState, mint screen, or per-cycle safety audit. Held
      // pools never take this path; an expired/mismatched entry falls
      // through to the full gate chain and re-screens for real.
      if (!hasHeldPosition) {
        const exclusion = rt.universeSafetyExclusions?.get(frame.poolAddress);
        const knownMints =
          exclusion === undefined ? null : knownPoolMintsForExclusion(frame.poolAddress);
        if (
          exclusion !== undefined &&
          knownMints !== null &&
          isActiveUniverseSafetyExclusion(exclusion, {
            tokenX: knownMints.tokenX,
            tokenY: knownMints.tokenY,
            allowTransferFeeTokens: rt.config.allowTransferFeeTokens === true,
            nowMs: Date.now(),
          })
        ) {
          const halt: AgentDecision[] = [];
          return { halt, safetyRejected: true };
        }
      }
      let preResolvedDatapi:
        | {
            readonly stats: MeteoraPoolStats | null;
            readonly observedAtMs: number | null;
            readonly printIntervalMs: number | null;
            readonly preservedDiscoveryFallback: boolean;
          }
        | undefined;
      if (!hasHeldPosition) {
        const preResolved = yield* rt.resolveDatapiStats(frame.poolAddress);
        preResolvedDatapi = preResolved;
        const measured = preResolved.stats;
        if (measured !== null) {
          const blacklistReason =
            measured.isBlacklisted === false
              ? null
              : measured.isBlacklisted === true
                ? "Meteora Data API flags pool as blacklisted"
                : "Meteora Data API blacklist flag is missing or invalid";
          if (blacklistReason !== null) {
            // Only a PRESERVED DISCOVERY verdict (universe row / failed
            // detail refresh) is non-terminal; a real detail response —
            // even one served from the service cache — quarantines.
            if (measured.isBlacklisted === true && !preResolved.preservedDiscoveryFallback) {
              yield* rt.rejectCandidatesForPool(frame.poolAddress, blacklistReason);
            }
            logger.warn("Pool rejected by safety screening", {
              pool: frame.poolAddress,
              reason: blacklistReason,
            });
            yield* rt.audit
              .recordDecision({
                timestamp: Date.now(),
                cycleId: frame.cycleId,
                poolAddress: frame.poolAddress,
                action: "HOLD",
                confidence: 0,
                reasoning: `[safety] ${blacklistReason}`,
                riskResult: { approved: false, reason: `[safety] ${blacklistReason}` },
                executed: false,
                paperTrading: rt.config.paperTrading,
              })
              .pipe(Effect.catch(() => Effect.void));
            yield* rt.memory
              .upsert({
                category: "warning",
                content: `Safety screening rejected ${frame.poolAddress}: ${blacklistReason}`,
                poolAddress: frame.poolAddress,
              })
              .pipe(Effect.catch(() => Effect.void));
            const halt: AgentDecision[] = [];
            return { halt, safetyRejected: true };
          }
          const tvlFloor = rt.lowestEnabledLaneTvlFloorUsd();
          if (
            measured.isBlacklisted === false &&
            Number.isFinite(measured.tvlUsd) &&
            usdBelowUsdThreshold(measured.tvlUsd, usdToMicroUsdField(measured.tvlUsd), tvlFloor)
          ) {
            logger.debug("Pool rejected pre-RPC by Data API TVL floor", {
              pool: frame.poolAddress,
              tvlUsd: measured.tvlUsd,
              tvlFloor,
            });
            const halt: AgentDecision[] = [];
            return { halt, safetyRejected: false };
          }
        }
      }
      // Cached-rejection fast path: a positionless pool whose previous
      // evaluation was safety-rejected re-runs the safety screen against its
      // cached immutable metadata (mints/symbols) and fresh Data API stats.
      // Mint authority reads stay adapter-cached (short failure negative cache
      // included), so a still-rejected pool avoids getPoolState's active-bin
      // RPC on every cycle while keeping the exact rejection audit. Held pools
      // never take this path; a pool that now passes falls through to the full
      // getPoolState/quality evaluation.
      if (!hasHeldPosition) {
        const rejectedAt = rt.safetyRejectedAtByPool.get(frame.poolAddress);
        const cachedPool =
          rejectedAt === undefined ? undefined : rt.lastKnownPoolStates.get(frame.poolAddress);
        if (rejectedAt !== undefined && cachedPool !== undefined) {
          const cachedScreen = yield* rt.screenPoolSafety(
            frame.poolAddress,
            frame.cycleId,
            {
              ...cachedPool,
              statsSource: preResolvedDatapi?.stats ? "datapi" : cachedPool.statsSource,
            },
            preResolvedDatapi?.stats ?? null,
            0,
            0,
            false,
            preResolvedDatapi?.preservedDiscoveryFallback ?? false,
            true,
          );
          if (cachedScreen.rejections !== null && cachedScreen.preRunnerRejection) {
            // #591: refresh the persisted exclusion only when the cached
            // entry is stale/expired (the active case returned above), so
            // the TTL still bounds re-screening instead of sliding forever.
            if (cachedScreen.universeSafetyExclusion !== null) {
              yield* recordUniverseExclusionIfStale(cachedScreen.universeSafetyExclusion);
            }
            const halt: AgentDecision[] = [];
            return { halt, safetyRejected: true };
          }
          // Only deterministic pre-runner rejections (Token-2022 / transfer
          // fee) are cached. Any other verdict (runner-exemption-dependent
          // mint authority, freeze, etc.) falls through to the full path with
          // the real runner context.
          rt.safetyRejectedAtByPool.delete(frame.poolAddress);
          // The pre-runner screen now passes (config flip / mint change /
          // expiry re-screen): drop any stale persisted exclusion so later
          // universe refreshes admit the pool to a full evaluation again.
          yield* rt.clearUniverseSafetyExclusion(frame.poolAddress);
        }
      }
      const stats = yield* rt.resolvePoolStats(frame.poolAddress, preResolvedDatapi);
      const {
        pool,
        datapiStats,
        datapiStatsObservedAtMs,
        datapiStatsPreservedDiscoveryFallback,
        poolFeeAprPct,
        runnerAprOutlier,
        runnerConsecutiveCount,
        rawPoolTvlUsd,
      } = stats;
      setBoundedMap(rt.lastKnownPoolStates, frame.poolAddress, pool, MAX_TRACKED_POOL_STATE);
      // Safety screening records a rejected ENTER gate but does not stop
      // management of an already-held position. A positive blacklist,
      // freeze, transfer-tax or mint-authority signal must block new
      // capital; the existing position still needs its protective exits.
      // It runs BEFORE the bins fetch: a rejected pool with no held
      // positions needs no bins, snapshot, or metrics (saves 1-2 Solana
      // RPC per rejected pool). Screen inputs (mints, datapi flags,
      // cached authorities) cost ~0 RPC steady-state.
      const safetyScreen = yield* rt.screenPoolSafety(
        frame.poolAddress,
        frame.cycleId,
        pool,
        datapiStats,
        poolFeeAprPct,
        runnerConsecutiveCount,
        runnerAprOutlier,
        datapiStatsPreservedDiscoveryFallback,
      );
      const safetyRejected = safetyScreen.rejections !== null;
      if (safetyRejected && safetyScreen.preRunnerRejection) {
        setBoundedMap(
          rt.safetyRejectedAtByPool,
          frame.poolAddress,
          Date.now(),
          MAX_TRACKED_POOL_STATE,
        );
      } else {
        rt.safetyRejectedAtByPool.delete(frame.poolAddress);
      }
      // Issue #591: persist deterministic pre-runner rejections (positionless
      // pools only — a held pool keeps managing exits on the full path) so
      // the universe gate / scan set / prefetches skip the pool next cycles.
      // A clean screen clears any stale entry (e.g. after a config flip).
      if (safetyRejected && safetyScreen.universeSafetyExclusion !== null && !hasHeldPosition) {
        yield* recordUniverseExclusionIfStale(safetyScreen.universeSafetyExclusion);
      } else if (!safetyRejected && rt.universeSafetyExclusions?.has(frame.poolAddress)) {
        yield* rt.clearUniverseSafetyExclusion(frame.poolAddress);
      }
      const mintAuthorityRunnerExempt = safetyScreen.mintAuthorityRunnerExempt;
      if (isSafetyBinsSkippable(rt.trackedPositions, frame.poolAddress, safetyRejected)) {
        const halt: AgentDecision[] = [];
        return { halt, safetyRejected };
      }
      const binArray = yield* rt.adapter.getBinArray(frame.poolAddress);
      const admittedPools = rt.runnerAdmittedPoolSet();
      const isMarketRunner = (addr: string): boolean =>
        !runnerAprOutlier &&
        isMarketRunnerPool({
          enabled: rt.config.marketScanRunnerEnabled === true,
          admittedPools,
          poolAddress: addr,
          statsSource: pool.statsSource,
          feeAprPct: poolFeeAprPct,
          runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
          netDriftBins: frame.netDriftBins,
          runnerMinDriftBins: rt.config.marketScanRunnerMinDriftBins,
        }) &&
        runnerConsecutiveCount >= (rt.config.marketScanRunnerConfirmCycles ?? 2);
      const isMarketRunnerCandidate = (addr: string): boolean =>
        !runnerAprOutlier &&
        isMarketRunnerAprQualified({
          enabled: rt.config.marketScanRunnerEnabled === true,
          admittedPools,
          poolAddress: addr,
          statsSource: pool.statsSource,
          feeAprPct: poolFeeAprPct,
          runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
        }) &&
        runnerConsecutiveCount >= (rt.config.marketScanRunnerConfirmCycles ?? 2);

      const snap = yield* rt.capturePoolSnapshot(frame.poolAddress, pool, binArray);
      const { previousSnapshot, previousSnapshots, w15Signals } = snap;
      const known24hPriceChangePct = windowPriceChangePct(
        previousSnapshots,
        previousSnapshot,
        pool.currentPrice,
        pool.timestamp,
      );
      const feeBand =
        pool.statsSource === "datapi" && pool.volume24hUsd > 0
          ? ((yield* failOpenPromise(
              "cycle.volume-auth-fee-band-blood",
              () => volumeAuthFeeBandForPoolKernel(pool),
              () => null,
            )) ?? VOLUME_AUTH_FEE_BAND_FAIL_CLOSED)
          : undefined;
      const previousStatsComparable =
        previousSnapshot === undefined
          ? false
          : yield* failOpenPromise(
              "live-pool-valuation:provenanceComparable",
              () =>
                evaluateStatsSourceComparableKernel(
                  { source: pool.statsSource, provider: pool.statsProvider },
                  {
                    source: previousSnapshot.statsSource,
                    provider: previousSnapshot.statsProvider,
                  },
                ),
              () => false,
            );
      const feesMeasured = yield* failOpenPromise(
        "live-pool-valuation:fee-known",
        () => feeKnownKernel(pool.statsSource),
        () => false,
      );
      const metrics = rt.strategy.computeMetrics(
        pool,
        binArray,
        previousSnapshot?.tvlUsd ?? 0,
        snapshotPriceDrift(previousSnapshots, previousSnapshot),
        previousStatsComparable,
        feeBand,
        feesMeasured,
      );

      if (!hasMeasuredVolume(metrics) || !metrics.binUtilizationKnown || !feesMeasuredOf(metrics)) {
        logger.warn("Metric data unavailable — skipping the affected gates for this pool", {
          pool: frame.poolAddress,
          volumeAuthenticityKnown: hasMeasuredVolume(metrics),
          binUtilizationKnown: metrics.binUtilizationKnown,
          feeIlRatioKnown: feesMeasuredOf(metrics),
        });
      }

      yield* frame.logToxicGapShadow();

      // Hot-window decisions are evaluated after range/value refresh below.
      // Keep the quality record alive for the lane even when the normal
      // entry pre-filter fails; the final ENTER gate still sees
      // `entryEligible=false`.
      const quality = yield* rt.gatePoolQuality(
        frame.poolAddress,
        pool,
        metrics,
        rt.config.hotWindowEnabled === true && !safetyRejected,
        prospectiveLaneFor(
          rt,
          frame.poolAddress,
          rt.config.hotWindowEnabled === true && !safetyRejected,
          // Prospective only (threshold selection): the full runner
          // classification incl. drift/confirm runs at branch dispatch.
          // isMarketRunner cannot be invoked here — it captures
          // netDriftBins, initialized later in evaluatePool (TDZ).
          isMarketRunnerPool({
            enabled: rt.config.marketScanRunnerEnabled === true,
            admittedPools,
            poolAddress: frame.poolAddress,
            statsSource: pool.statsSource,
            feeAprPct: poolFeeAprPct,
            runnerMinFeeApr: rt.config.marketScanRunnerMinFeeApr,
            netDriftBins: 0,
            runnerMinDriftBins: rt.config.marketScanRunnerMinDriftBins,
          }),
        ),
      );
      if (!quality) {
        const halt: AgentDecision[] = [];
        return { halt, safetyRejected };
      }
      return {
        halt: null,
        safetyRejected,
        metrics,
        quality,
        pool,
        binArray,
        datapiStats,
        datapiStatsObservedAtMs,
        datapiStatsPreservedDiscoveryFallback,
        poolFeeAprPct,
        runnerAprOutlier,
        isMarketRunner,
        isMarketRunnerCandidate,
        w15Signals,
        mintAuthorityRunnerExempt,
        known24hPriceChangePct,
        previousSnapshot,
        rawPoolTvlUsd,
      };
    });
  }
  return {
    resolveTvlDropOnChainTvl,
    knownPairSiblings,
    trackPositionRange,
    reconcileExternalCloses,
    recordChainReadOutcome,
    refreshPositionValue,
    maintainHeldPositionsAfterGateFailure,
    buildDegradedEntryGates,
    runEntryGatesWithPositionMaintenance,
    pruneLaunchPeakFees,
    pruneFeeDecayPeaks,
    logToxicGapShadow,
    runPoolEntryGates,
  };
}
