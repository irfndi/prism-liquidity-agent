/**
 * Fast held-position risk watchdog (`POSITION_RISK_POLL_MS`).
 *
 * Held-position exit risk used to be coupled to the full-universe scan loop
 * (`SCAN_INTERVAL_MS`, often 5–10 minutes). Live forensics (HELP-SOL) showed a
 * position can flash-dump three times, bounce, and then cliff −2% → −13% in
 * under 2 minutes while the scan loop slept.
 *
 * This module runs a lightweight poll on the inter-cycle scheduler sleep: it
 * inspects ONLY the unique pool addresses of currently-tracked positions and
 * evaluates ONLY wall-clock / price-level protective EXIT gates in priority
 * order:
 *
 *   1. `[position-loss-cap]`
 *   2. `[tremor-exit]` (repeated-tremor bounce / re-break)
 *   3. `[il-dominance]`
 *   4. `[tp-target]` (profit-gated)
 *
 * STRICT NON-DISTORTION INVARIANT: zero universe discovery, zero ENTERs, zero
 * rebalances, zero fee claims, zero rotation, zero `pool_snapshots` writes, and
 * zero mutation of `oorCycleCount` / `outOfRangeSince` / cycle-counted
 * volatility or OOR windows. Every exit executes through the same
 * `executeLive` / `executePaper` paths as a scan cycle (DB close, settlement,
 * realized PnL, cooldown stamp, audit, alert, tracking cleanup).
 */

import { randomUUID } from "crypto";
import * as Effect from "effect/Effect";
import { z } from "zod";
import { runBloodKernelPrimary } from "../blood-kernels-worker.js";
import {
  DEFAULT_WIN_REENTRY_COOLDOWN_MS,
  DEFAULT_WIN_REENTRY_MIN_NET_USD,
  heavyLossCooldownMsFor,
  isWinReentryEligible,
  mergePoolCooldown,
  type ExitCooldownTrigger,
} from "../cooldown.js";
import { PositionRecord } from "../db-service.js";
import { resolveLegacyPositionFundedBounds } from "../entry-range-guard.js";
import { exitReasonTag, taggedExitReason } from "../exit-reason.js";
import { paperMarkTotalUsd } from "../paper-execution.js";
import {
  advanceEquityPeak,
  computeHodlValueUsd,
  type EquityPeakSpikeCorroboration,
  equityPeakCorroboratorFor,
  paperClmmMarkDetailsUsd,
} from "../pnl.js";
import {
  confirmLossCapBreach,
  isSeverePositionLossCapBreach,
  positionLossCapReasoning,
  positionLossFraction,
  resolveEffectiveMaxPositionLossPct,
  type LossCapBreachState,
  type PositionLossCapInput,
} from "../position-loss-cap.js";
import { evaluateLossMagnitudeKernel } from "../blood-exit-ta-guard-kernels.js";
import { solBidResearchActive } from "../sol-bid-research.js";
import {
  applyEmptyReapBaselineOutcome,
  correctDailyBaselineForEmptyReap,
} from "./daily-baseline-stage.js";
import { EntryPrepService, type EntryPrepApi } from "../services.js";
import { evaluateTpLadder, parseTpLadder } from "../tp-ladder.js";
import { computeCooldownArmKernel, evaluateTremorExitKernel } from "./blood-exit-pipeline.js";
import { armCooldownFailClosed } from "./cooldown-arm-fail-closed.js";
import { failOpenPromise } from "../promise-seam.js";
import {
  DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
  DEFAULT_TREMOR_EXIT_DROP_PCT,
  DEFAULT_TREMOR_EXIT_MIN_DROPS,
  type TremorExitVerdict,
} from "../tremor-exit.js";
import {
  AgentDecision,
  EntryStrategySpec,
  PoolState,
  poolQuotePriceUsd,
  type PoolCooldown,
} from "../types.js";
import { logger, poolCooldownKernelFailures, poolCooldownWriteFailures } from "./cycle-support.js";
import { isIlDominant, trailingEquityUsd } from "./launch-helpers.js";
import { evaluateTrailingTakeProfit } from "../blood-trailing-tp-kernels.js";
import { executeLive } from "./live-rebalance-dispatch.js";
import { executePaper } from "./paper-execution.js";
import { classifyExitCooldownTrigger, shouldPaperExitGoLive } from "./program-policy.js";
import { estimatePositionValue, quoteAdjustedHodlUsd } from "./position-mark.js";
import type { LiveProgramRuntime } from "./live-program-types.js";
import { capitalMinTicketUsd, effectiveMaxOpenPositions } from "./runtime-capital.js";

/**
 * Per-runtime loss-cap breach observations for the opt-in confirmation
 * (`POSITION_LOSS_CAP_CONFIRM_POLLS`). Keyed by runtime so the watchdog closure
 * owns the state without widening `LiveProgramRuntime`; the map is collected
 * with the runtime.
 */
const lossCapStreaksByRuntime = new WeakMap<LiveProgramRuntime, Map<string, LossCapBreachState>>();

function lossCapStreaksFor(rt: LiveProgramRuntime): Map<string, LossCapBreachState> {
  let streaks = lossCapStreaksByRuntime.get(rt);
  if (streaks === undefined) {
    streaks = new Map<string, LossCapBreachState>();
    lossCapStreaksByRuntime.set(rt, streaks);
  }
  return streaks;
}

function pruneLossCapStreaks(
  streaks: Map<string, LossCapBreachState>,
  activeIds: ReadonlySet<string>,
): void {
  for (const positionId of streaks.keys()) {
    if (!activeIds.has(positionId)) streaks.delete(positionId);
  }
}

async function effectiveBounds(pos: PositionRecord): Promise<{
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

const cacheBypassRowSchema = z
  .array(z.object({ family: z.literal("watchdog_cache"), name: z.string(), bypass: z.boolean() }))
  .length(1)
  .transform((rows) => rows[0]?.bypass ?? true);

function watchdogPpb(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const ppb = Math.round(value * 1_000_000_000);
  return Number.isSafeInteger(ppb) ? ppb : null;
}

/**
 * Decide whether a watchdog mark read must bypass the adapter's 60 s
 * `getPositionValueUsd` cache. Calm in-range positions keep the cached mark
 * (no extra RPC); a position that is confirming a loss-cap breach, already
 * near half the effective loss cap, or out of range pays for a fresh on-chain
 * read so a cached mark cannot hide a live drawdown.
 *
 * Blood primary (`small-predicates` `watchdog_cache`): the host projects the
 * mark loss fraction and effective cap to ppb (the 1e-9 float tolerance is one
 * ppb). Worker-unavailable failure policy: fail SAFE to a fresh read
 * (`bypass = true`) — a live drawdown must never be hidden by a stale cache.
 */
// oxlint-disable-next-line complexity -- mark projection guards + kernel dispatch.
async function shouldBypassWatchdogMarkCache(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
  bounds: { readonly lowerBinId: number; readonly upperBinId: number },
): Promise<boolean> {
  const pendingStreak = lossCapStreaksFor(rt).get(pos.positionId)?.streak ?? 0;
  const oor =
    pos.outOfRangeSince != null ||
    pool.activeBinId < bounds.lowerBinId ||
    pool.activeBinId > bounds.upperBinId;
  const maxLossPct = resolveEffectiveMaxPositionLossPct(rt.config, pos);
  const activeCap = Number.isFinite(maxLossPct) && maxLossPct > 0 ? watchdogPpb(maxLossPct) : null;
  const lossFraction = positionLossFraction({
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
    cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
  });
  const lossPpb = lossFraction === null ? null : watchdogPpb(lossFraction);
  const outcome = await runBloodKernelPrimary<boolean>({
    family: "small-predicates",
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: [],
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [
        {
          name: "watchdog-cache",
          pending_streak: pendingStreak,
          oor,
          loss_known: lossPpb !== null,
          loss_ppb: lossPpb ?? 0,
          cap_ppb: activeCap ?? 0,
          expected_bypass: false,
        },
      ],
      quote_impact: [],
    },
    schema: cacheBypassRowSchema,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood watchdog_cache unavailable (${outcome.code}: ${outcome.message}) — fail-safe: bypass mark cache`,
    );
    return true;
  }
  return outcome.value;
}

function computePositionHodlUsd(pos: PositionRecord, pool: PoolState): number | null {
  if (pos.entryAmountXUsd == null || pos.entryAmountYUsd == null || pos.entryPriceUsd == null) {
    return null;
  }
  const hodlLegacyUsd = computeHodlValueUsd(
    pos.entryAmountXUsd,
    pos.entryAmountYUsd,
    pos.entryPriceUsd,
    pool.currentPrice,
  );
  return hodlLegacyUsd === null ? null : quoteAdjustedHodlUsd(pos, pool, hodlLegacyUsd);
}

/** Structured fields for one watchdog rejection of an implausible mark. */
function watchdogSpikeLogFields(
  pos: PositionRecord,
  pool: PoolState,
  equityValueUsd: number,
  corroboration: EquityPeakSpikeCorroboration,
) {
  const spike = corroboration.spike;
  const candidate = corroboration.candidate;
  return {
    pool: pool.address,
    position: pos.positionId,
    depositedUsd: pos.depositedUsd,
    priorPeak: spike === null ? null : spike.priorPeakUsd,
    observedEquityUsd: spike === null ? equityValueUsd : spike.observedEquityUsd,
    ceilingUsd: spike === null ? null : spike.ceilingUsd,
    candidateAgeMs: candidate === null ? null : Date.now() - candidate.firstSeenAtMs,
  };
}

/**
 * Commit one watchdog mark through the same plausibility guard +
 * time-separated corroboration as the cycle valuation: a single-step >5× mark
 * is a data glitch until a genuinely fresh read (>= 61 s, past the adapter's
 * 60 s mark cache) agrees. Returns `false` for a rejected observation, whose
 * value must stay out of `currentValueUsd`/`highestValueUsd` and out of every
 * protective gate — a $78,750 mark on a $52.87 position otherwise reads as a
 * violent bounce on an armed tremor and satisfies take-profit instantly.
 */
function applyWatchdogMarkObservation(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
  estimatedValue: number,
  markKnown: boolean,
  equityValueUsd: number,
): boolean {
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
    logger.warn(
      "[risk-watchdog] implausible mark rejected — protective gates skipped this tick",
      watchdogSpikeLogFields(pos, pool, equityValueUsd, corroboration),
    );
    // Keep the prior accepted mark and peak; mark provenance unknown so a
    // concurrent scan-cycle consumer cannot vote on the rejected value.
    pos.valueMarkKnown = false;
    return false;
  }
  if (corroboration.verdict === "corroborated") {
    logger.info("[risk-watchdog] implausible mark corroborated by a second fresh read", {
      pool: pool.address,
      position: pos.positionId,
      equityValueUsd,
      priorPeak: corroboration.spike === null ? null : corroboration.spike.priorPeakUsd,
    });
  }
  pos.currentValueUsd = estimatedValue;
  pos.valueMarkKnown = markKnown;
  pos.highestValueUsd = advanceEquityPeak({
    highestValueUsd: pos.highestValueUsd ?? null,
    depositedUsd: pos.depositedUsd,
    equityValueUsd,
    valueMarkKnown: pos.valueMarkKnown === true,
    allowSpike: corroboration.verdict === "corroborated",
  });
  return true;
}

/**
 * Refresh one held position's mark from fresh pool state (and, for live rows,
 * one `getPositionValueUsd` read). Mirrors `refreshPositionValue`'s mark math
 * WITHOUT paper fee accrual, compounding, hedge updates, OOR tracking or
 * `pool_snapshots` writes.
 *
 * Returns `false` when the observation was rejected by the equity-peak spike
 * guard (an uncorroborated >5× mark): the rejected mark is neither persisted
 * nor allowed to drive tremor / take-profit / loss-cap evaluation, exactly
 * like an unreadable mark. `true` means the tick may evaluate protective gates.
 */
function refreshWatchdogMark(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
): Effect.Effect<boolean, never> {
  return Effect.gen(function* () {
    const bounds = yield* failOpenPromise(
      "watchdog.effective-bounds",
      () => effectiveBounds(pos),
      () => ({ lowerBinId: pos.lowerBinId, upperBinId: pos.upperBinId }),
    );
    const bypassCache = yield* failOpenPromise(
      "watchdog.cache-bypass",
      () => shouldBypassWatchdogMarkCache(rt, pos, pool, bounds),
      () => true,
    );
    const realMark =
      pos.positionPubKey != null && rt.adapter.getPositionValueUsd != null
        ? yield* (
            bypassCache
              ? rt.adapter.getPositionValueUsd(pool.address, pos.positionPubKey, {
                  bypassCache: true,
                })
              : rt.adapter.getPositionValueUsd(pool.address, pos.positionPubKey)
          ).pipe(Effect.catch(() => Effect.succeed(null)))
        : null;
    const paperMarkDetails =
      pos.positionPubKey == null
        ? paperClmmMarkDetailsUsd({
            depositedUsd: pos.depositedUsd,
            entryPriceUsd: pos.entryPriceUsd,
            anchorBinId: pos.activeBinId,
            currentPrice: pool.currentPrice,
            lowerBinId: bounds.lowerBinId,
            upperBinId: bounds.upperBinId,
            binStep: pool.binStep,
            entryAmountXUsd: pos.entryAmountXUsd,
            entryAmountYUsd: pos.entryAmountYUsd,
            valuationAnchorPriceUsd: pos.valuationAnchorPriceUsd,
            valuationAnchorBinId: pos.valuationAnchorBinId,
            valuationAnchorValueUsd: pos.valuationAnchorValueUsd,
            valuationAnchorQuotePriceUsd: pos.valuationAnchorQuotePriceUsd,
            currentQuotePriceUsd: poolQuotePriceUsd(pool),
            allowSingleSidedOutsideAnchor: solBidResearchActive(
              rt.config.solBidResearchEnabled,
              rt.config.paperTrading,
            ),
          })
        : null;
    const paperMark = paperMarkTotalUsd(paperMarkDetails);
    const fallbackMark = paperMark ?? estimatePositionValue(pos, pool);
    const estimatedValue = realMark !== null ? realMark : fallbackMark;
    // Fresh pool state backs the paper mark; a live fallback HODL/deposit mark
    // is NOT a valuation of what a close would withdraw.
    const markKnown = realMark !== null || pos.positionPubKey == null;
    const equityValueUsd = trailingEquityUsd({
      currentValueUsd: estimatedValue,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      depositedUsd: pos.depositedUsd,
      entryAmountXUsd: pos.entryAmountXUsd,
      entryAmountYUsd: pos.entryAmountYUsd,
    });
    const accepted = applyWatchdogMarkObservation(
      rt,
      pos,
      pool,
      estimatedValue,
      markKnown,
      equityValueUsd,
    );
    if (!accepted) return false;
    // Persist the mark only; OOR fields are passed through UNCHANGED so the
    // cycle-counted range windows are never mutated by a watchdog tick.
    yield* rt.db
      .updatePositionCycleState(pos.positionId, {
        currentValueUsd: pos.currentValueUsd,
        highestValueUsd: pos.highestValueUsd,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        outOfRangeSince: pos.outOfRangeSince,
        oorCycleCount: pos.oorCycleCount,
      })
      .pipe(
        Effect.catch(() =>
          Effect.sync(() => {
            logger.warn("[risk-watchdog] failed to persist refreshed position mark", {
              pool: pool.address,
              position: pos.positionId,
            });
          }),
        ),
      );
    return true;
  });
}

function withWatchdogTag(reasoning: string): string {
  return reasoning.includes("[risk-watchdog]") ? reasoning : `${reasoning} [risk-watchdog]`;
}

function watchdogExitDecision(
  poolAddress: string,
  positionId: string,
  reasoning: string,
): AgentDecision {
  return {
    action: "EXIT",
    poolAddress,
    positionId,
    confidence: 1,
    reasoning: withWatchdogTag(reasoning),
  };
}

function watchdogTpLadderTarget(pos: PositionRecord, currentPrice: number): number | null {
  if (pos.positionMode === "fallen-angel" || pos.tpLadderJson == null) return null;
  const ladder = parseTpLadder(pos.tpLadderJson);
  if (ladder === null) return null;
  const ladderEval = evaluateTpLadder(currentPrice, ladder, pos.invalidationStopPrice ?? 0);
  return ladderEval.status === "tp" && ladderEval.rungReached
    ? ladderEval.rungReached.targetPrice
    : null;
}

function watchdogTpFallbackTarget(
  pos: PositionRecord,
  currentPrice: number,
  takeProfitPct: number,
): number | null {
  if (pos.entryPriceUsd == null || pos.entryPriceUsd <= 0) return null;
  const target = pos.entryPriceUsd * (1 + takeProfitPct);
  return Number.isFinite(target) && currentPrice >= target ? target : null;
}

function watchdogTpProfitReason(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
  targetPrice: number,
): string | null {
  const minNetUsd = rt.config.takeProfitMinNetUsd ?? 0.05;
  const netPnlUsd =
    pos.currentValueUsd +
    pos.cumulativeFeesClaimedUsd +
    pos.cumulativeRewardsClaimedUsd -
    pos.depositedUsd;
  if (!Number.isFinite(netPnlUsd)) return null;
  if (Number.isFinite(minNetUsd) && minNetUsd > 0 && netPnlUsd < minNetUsd) return null;
  return `[tp-target] Price ${pool.currentPrice.toFixed(6)} reached target ${targetPrice.toFixed(6)} — take profit (net $${netPnlUsd.toFixed(2)})`;
}

function evaluateWatchdogTpTarget(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
): string | null {
  if (rt.config.takeProfitEnabled !== true) return null;
  const takeProfitPct = rt.config.takeProfitPct ?? 0;
  if (!(Number.isFinite(takeProfitPct) && takeProfitPct > 0)) return null;
  if (pos.valueMarkKnown !== true) return null;
  const targetPrice =
    watchdogTpLadderTarget(pos, pool.currentPrice) ??
    watchdogTpFallbackTarget(pos, pool.currentPrice, takeProfitPct);
  if (targetPrice === null) return null;
  return watchdogTpProfitReason(rt, pos, pool, targetPrice);
}

/** Positive-PnL-floored trailing take-profit verdict on the fast poll (opt-in).
 *  Mark-verified only; the persisted equity peak carries across cycles. */
async function evaluateWatchdogTrailingTp(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
): Promise<string | null> {
  const activationPct = rt.config.trailingTpActivationPct ?? 0;
  const dropPct = rt.config.trailingTpDropPct ?? 0;
  if (!(activationPct > 0) || !(dropPct > 0)) return null;
  if (pos.positionMode === "launch") return null;
  if (pos.valueMarkKnown !== true) return null;
  const verdict = await evaluateTrailingTakeProfit({
    depositedUsd: pos.depositedUsd,
    currentEquityUsd: trailingEquityUsd(pos),
    peakEquityUsd: pos.highestValueUsd ?? pos.depositedUsd,
    activationPct,
    dropPct,
    minNetUsd: rt.config.takeProfitMinNetUsd ?? 0,
  });
  return verdict.exit ? verdict.reasoning : null;
}

async function evaluateWatchdogIlDominance(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
): Promise<{
  readonly ilUsd: number;
  readonly hodlValueUsd: number;
  readonly feesClaimedUsd: number;
} | null> {
  if (rt.config.ilProtectionEnabled !== true) return null;
  if (pos.valueMarkKnown !== true) return null;
  if (pos.entryAmountXUsd == null || pos.entryAmountYUsd == null || pos.entryPriceUsd == null) {
    return null;
  }
  const bounds = await effectiveBounds(pos);
  const inRange = pool.activeBinId >= bounds.lowerBinId && pool.activeBinId <= bounds.upperBinId;
  if (inRange) return null;
  const hodlValueUsd = computePositionHodlUsd(pos, pool);
  if (hodlValueUsd === null) return null;
  const ilUsd = hodlValueUsd - pos.currentValueUsd;
  const feesClaimedUsd = pos.cumulativeFeesClaimedUsd;
  if (
    !isIlDominant(
      ilUsd,
      feesClaimedUsd,
      rt.config.ilDominanceExitFactor,
      rt.config.ilDominanceMinUsd,
    )
  ) {
    return null;
  }
  return { ilUsd, hodlValueUsd, feesClaimedUsd };
}

/**
 * Left-tail hard stop (capital protection wins over every other gate), with the
 * opt-in fresh-observation confirmation. Returns the EXIT decision once the
 * breach is confirmed (or severe); null while a breach is still pending.
 */
function evaluateWatchdogLossCap(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
): Effect.Effect<AgentDecision | null, never> {
  return Effect.gen(function* () {
    const lossInput: PositionLossCapInput = {
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
      cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
      maxLossPct: resolveEffectiveMaxPositionLossPct(rt.config, pos),
    };
    const confirmPolls = rt.config.positionLossCapConfirmPolls ?? 1;
    const severeBreach = yield* failOpenPromise(
      "watchdog.loss-cap-severe",
      () => isSeverePositionLossCapBreach(lossInput),
      () => false,
    );
    const breached = yield* failOpenPromise(
      "watchdog.loss-cap-blood",
      () => evaluateLossMagnitudeKernel(lossInput, { pool: pool.address }),
      () => true,
    );
    // Opt-in confirmation: a breach only fires after `confirmPolls` FRESH
    // observations (spaced past the 60 s adapter mark cache), so a cached mark
    // replay cannot double-count itself. Default 1 = exit on this poll. A deep
    // crash at/over 1.5× the cap bypasses confirmation entirely.
    //
    // Once confirmation is armed, an UNVERIFIED fallback mark (the live valuation
    // read returned null and a HODL/deposit estimate substituted) is not
    // evidence: it may neither advance a pending streak into an EXIT nor reset
    // one. The severe bypass still fires (a rug never waits), and confirmPolls 1
    // keeps its shipped immediate behavior.
    const unverifiedFallback = confirmPolls > 1 && pos.valueMarkKnown !== true;
    if (unverifiedFallback && !severeBreach) return null;
    const confirmation = yield* failOpenPromise(
      "watchdog.loss-cap-confirm",
      () =>
        confirmLossCapBreach(lossCapStreaksFor(rt), pos.positionId, {
          breached,
          confirmPolls,
          nowMs: Date.now(),
          severeBreach,
        }),
      () => ({ fire: true, streak: 1, pending: false }),
    );
    if (confirmation.pending && confirmation.streak === 1) {
      logger.info(
        "[risk-watchdog] loss-cap breach awaiting a fresh confirming observation (past the 60 s mark cache)",
        {
          pool: pool.address,
          position: pos.positionId,
          streak: confirmation.streak,
          confirmPolls,
        },
      );
    }
    return confirmation.fire
      ? watchdogExitDecision(pool.address, pos.positionId, positionLossCapReasoning(lossInput))
      : null;
  });
}

function evaluateProtectiveExit(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
  tremorVerdict: TremorExitVerdict | null,
): Effect.Effect<AgentDecision | null, never> {
  return Effect.gen(function* () {
    // 1. Left-tail hard stop (capital protection wins over every other gate).
    const lossCapDecision = yield* evaluateWatchdogLossCap(rt, pos, pool);
    if (lossCapDecision !== null) return lossCapDecision;
    // 2. Repeated-tremor bounce / re-break exit.
    if (tremorVerdict?.exit === true && tremorVerdict.reasoning !== null) {
      return watchdogExitDecision(pool.address, pos.positionId, tremorVerdict.reasoning);
    }
    // 3. IL-dominance (out of range, known HODL benchmark, mark-verified).
    const ilDominance = yield* failOpenPromise(
      "watchdog.il-dominance",
      () => evaluateWatchdogIlDominance(rt, pos, pool),
      () => null,
    );
    if (ilDominance !== null) {
      yield* rt.alertSvc.sendAlert({
        type: "il_dominance",
        severity: "critical",
        message: `IL dominance EXIT on ${pool.tokenXSymbol}/${pool.tokenYSymbol} position ${pos.positionId}: IL $${ilDominance.ilUsd.toFixed(2)} exceeds ${rt.config.ilDominanceExitFactor ?? 2}× fees ($${ilDominance.feesClaimedUsd.toFixed(2)})`,
        poolAddress: pool.address,
        positionId: pos.positionId,
        data: {
          ilUsd: ilDominance.ilUsd,
          hodlValueUsd: ilDominance.hodlValueUsd,
          feesClaimedUsd: ilDominance.feesClaimedUsd,
        },
      });
      return watchdogExitDecision(
        pool.address,
        pos.positionId,
        taggedExitReason(
          "il-dominance",
          `$${ilDominance.ilUsd.toFixed(2)} IL exceeds ${rt.config.ilDominanceExitFactor ?? 2}× cumulative fees ($${ilDominance.feesClaimedUsd.toFixed(2)}) while out of range`,
        ),
      );
    }
    // 4. Profit-gated take-profit target.
    const tpReasoning = evaluateWatchdogTpTarget(rt, pos, pool);
    if (tpReasoning !== null) {
      return watchdogExitDecision(pool.address, pos.positionId, tpReasoning);
    }
    // 5. Positive-PnL-floored trailing take-profit (profit-only; never a loss).
    const trailingTpReasoning = yield* failOpenPromise(
      "watchdog.trailing-tp-blood",
      () => evaluateWatchdogTrailingTp(rt, pos),
      () => null,
    );
    if (trailingTpReasoning !== null) {
      return watchdogExitDecision(pool.address, pos.positionId, trailingTpReasoning);
    }
    return null;
  });
}

function watchdogEntryStrategySpec(rt: LiveProgramRuntime): EntryStrategySpec {
  const configured = rt.config.entryStrategyType;
  return configured === "curve" || configured === "bidask" ? configured : "spot";
}

function maybeArmWatchdogTpRearm(
  rt: LiveProgramRuntime,
  decision: AgentDecision,
  realizedPnlUsd: number | null,
): Effect.Effect<boolean, never> {
  if (rt.config.tpRearmEnabled !== true) return Effect.succeed(false);
  if (exitReasonTag(decision.reasoning) !== "tp-target") return Effect.succeed(false);
  const winReentryMinNetUsd = rt.config.winReentryMinNetUsd ?? DEFAULT_WIN_REENTRY_MIN_NET_USD;
  if (!isWinReentryEligible(decision.reasoning, realizedPnlUsd, winReentryMinNetUsd)) {
    return Effect.succeed(false);
  }
  return rt.db.setMetadata(`tp_rearm:${decision.poolAddress}`, String(Date.now())).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

interface WatchdogCooldownInputs {
  readonly cooldownTrigger: ExitCooldownTrigger | null;
  readonly winEligible: boolean;
  readonly heavyLossMs: number;
  readonly minReentryMs: number;
  readonly winReentryCooldownMs: number;
}

function resolveWatchdogCooldownInputs(
  rt: LiveProgramRuntime,
  decision: AgentDecision,
  pos: PositionRecord,
  realizedPnlUsd: number | null,
): WatchdogCooldownInputs {
  const rawTrigger = classifyExitCooldownTrigger(
    decision.reasoning,
    pos,
    rt.config.oorGracePeriodCycles,
  );
  const minReentryMs = rt.config.minReentryCooldownMs;
  const winReentryCooldownMs = rt.config.winReentryCooldownMs ?? DEFAULT_WIN_REENTRY_COOLDOWN_MS;
  const winReentryMinNetUsd = rt.config.winReentryMinNetUsd ?? DEFAULT_WIN_REENTRY_MIN_NET_USD;
  const winEligible = isWinReentryEligible(decision.reasoning, realizedPnlUsd, winReentryMinNetUsd);
  const cooldownTrigger =
    winEligible && rawTrigger === "oor" && exitReasonTag(decision.reasoning) === "volatility"
      ? null
      : rawTrigger;
  return {
    cooldownTrigger,
    winEligible,
    heavyLossMs: heavyLossCooldownMsFor(positionLossFraction(pos), rt.config),
    minReentryMs,
    winReentryCooldownMs,
  };
}

function watchdogCooldownArmInput(
  rt: LiveProgramRuntime,
  decision: AgentDecision,
  inputs: WatchdogCooldownInputs,
  existingCooldown: PoolCooldown | null,
  realizedPnlUsd: number | null,
) {
  return {
    trigger: inputs.cooldownTrigger,
    targetPoolAddress: decision.poolAddress,
    existingCooldown,
    existingOorCount: existingCooldown?.consecutiveOorExits ?? 0,
    minReentryMs: inputs.minReentryMs,
    winAware: inputs.cooldownTrigger === null && inputs.winEligible,
    winEligible: inputs.winEligible,
    winReentryCooldownMs: inputs.winReentryCooldownMs,
    winReentryMinNetUsd: rt.config.winReentryMinNetUsd ?? DEFAULT_WIN_REENTRY_MIN_NET_USD,
    exitReason: decision.reasoning,
    realizedPnlUsd,
    config: rt.config,
    feeDensityPpmPerDay: null,
    nowMs: Date.now(),
  };
}

function applyWatchdogHeavyLoss(
  targetPoolAddress: string,
  existingCooldown: PoolCooldown | null,
  inputs: WatchdogCooldownInputs,
  arm: PoolCooldown | null,
): PoolCooldown | null {
  if (inputs.heavyLossMs <= 0) return arm;
  return mergePoolCooldown(arm ?? existingCooldown, {
    poolAddress: targetPoolAddress,
    cooldownUntil: Date.now() + inputs.heavyLossMs,
    reason: "Heavy-loss exit",
    consecutiveOorExits: existingCooldown?.consecutiveOorExits ?? 0,
  });
}

function buildWatchdogCooldownArm(
  rt: LiveProgramRuntime,
  decision: AgentDecision,
  inputs: WatchdogCooldownInputs,
  existingCooldown: PoolCooldown | null,
  realizedPnlUsd: number | null,
): Effect.Effect<PoolCooldown | null, never> {
  const input = watchdogCooldownArmInput(rt, decision, inputs, existingCooldown, realizedPnlUsd);
  return armCooldownFailClosed(
    "watchdog",
    decision.poolAddress,
    () => computeCooldownArmKernel(input),
    (arm) => applyWatchdogHeavyLoss(decision.poolAddress, existingCooldown, inputs, arm),
  );
}

function readWatchdogExistingCooldown(
  rt: LiveProgramRuntime,
  targetPoolAddress: string,
): Effect.Effect<{ readonly ok: boolean; readonly cooldown: PoolCooldown | null }, never> {
  return rt.db.getPoolCooldown(targetPoolAddress).pipe(
    Effect.map((cooldown) => ({ ok: true as const, cooldown })),
    Effect.catch(() => {
      poolCooldownWriteFailures.add(targetPoolAddress);
      logger.warn(
        "[cooldown-gate] existing cooldown read FAILED — watchdog exit cooldown arm deferred, ENTER blocked fail-closed until a merged arm persists",
        { pool: targetPoolAddress },
      );
      return Effect.succeed({ ok: false as const, cooldown: null });
    }),
  );
}

function persistWatchdogCooldown(
  rt: LiveProgramRuntime,
  targetPoolAddress: string,
  cooldown: PoolCooldown,
): Effect.Effect<void, never> {
  return rt.db.setPoolCooldown(cooldown).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
    Effect.tap((persisted) =>
      Effect.sync(() => {
        if (persisted) {
          poolCooldownWriteFailures.delete(targetPoolAddress);
          poolCooldownKernelFailures.delete(targetPoolAddress);
          return;
        }
        poolCooldownWriteFailures.add(targetPoolAddress);
        logger.warn(
          "[cooldown-gate] cooldown write FAILED — ENTER blocked fail-closed for this process until a cooldown arm persists",
          { pool: targetPoolAddress },
        );
      }),
    ),
    Effect.asVoid,
  );
}

/**
 * Persist the post-exit pool cooldown for a watchdog protective EXIT, mirroring
 * the scan-cycle arm (`resolveExitCooldown`): trigger class, win-aware generic
 * buffer, heavy-loss merge, and fail-closed write accounting.
 */
function armWatchdogExitCooldown(
  rt: LiveProgramRuntime,
  decision: AgentDecision,
  pos: PositionRecord,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const targetPoolAddress = decision.poolAddress;
    const realizedPnlUsd = pos.realizedPnlUsd ?? null;
    if (yield* maybeArmWatchdogTpRearm(rt, decision, realizedPnlUsd)) return;
    const inputs = resolveWatchdogCooldownInputs(rt, decision, pos, realizedPnlUsd);
    if (inputs.cooldownTrigger === null && inputs.minReentryMs <= 0 && inputs.heavyLossMs <= 0) {
      return;
    }
    const existingRead = yield* readWatchdogExistingCooldown(rt, targetPoolAddress);
    if (!existingRead.ok) return;
    const arm = yield* buildWatchdogCooldownArm(
      rt,
      decision,
      inputs,
      existingRead.cooldown,
      realizedPnlUsd,
    );
    if (arm === null) return;
    yield* persistWatchdogCooldown(rt, targetPoolAddress, arm);
  });
}

interface WatchdogExecResult {
  readonly executed: boolean;
  readonly error: string | undefined;
}

function watchdogEmptyReapHook(rt: LiveProgramRuntime) {
  return {
    onEmptyReap: ({
      markUsd,
      positionTimestampMs,
      positionId,
    }: {
      markUsd: number;
      positionTimestampMs: number;
      positionId: string;
    }) =>
      correctDailyBaselineForEmptyReap(rt, {
        markUsd,
        positionTimestampMs,
        positionId,
      }).pipe(
        Effect.tap((outcome) => Effect.sync(() => applyEmptyReapBaselineOutcome(rt, outcome))),
        Effect.asVoid,
      ),
  };
}

function dispatchWatchdogLiveExit(
  rt: LiveProgramRuntime,
  entryPrep: EntryPrepApi,
  pool: PoolState,
  decision: AgentDecision,
  signalTimestamp: number,
): Effect.Effect<WatchdogExecResult, never> {
  const entryStrategySpec = watchdogEntryStrategySpec(rt);
  return executeLive(
    {
      adapter: rt.adapter,
      strategy: rt.strategy,
      db: rt.db,
      revenueConfigSvc: rt.revenueConfigSvc,
      trackedPositions: rt.trackedPositions,
      entryPrep,
      solPriceUsd: rt.liveCycleSolPriceUsd ?? 0,
      entryStrategySpec,
      entryRangeHalfWidth: rt.config.entryRangeHalfWidthBins,
      reconcileRequestedPools: rt.reconcileRequestedPools,
      memory: rt.memory,
      unpricedExitWarnedPools: rt.unpricedExitWarnedPools,
      ...watchdogEmptyReapHook(rt),
      ...rt.runnerDispatchDeps(decision.poolAddress),
      ...rt.harvestDispatchDeps(),
      ...rt.liveCostDispatchDeps(),
      ...rt.rugDispatchDeps(),
      ...(rt.autonomousExecution ? { autonomous: rt.autonomousExecution } : undefined),
    },
    decision,
    pool,
    signalTimestamp,
    undefined,
  ).pipe(
    Effect.map((result) => ({
      executed: result.executed && result.error === undefined,
      error: result.error,
    })),
  );
}

function dispatchWatchdogPaperExit(
  rt: LiveProgramRuntime,
  pool: PoolState,
  decision: AgentDecision,
  signalTimestamp: number,
): Effect.Effect<WatchdogExecResult, never> {
  const entryStrategySpec = watchdogEntryStrategySpec(rt);
  return executePaper(
    {
      ...rt.paperCostDispatchDeps(),
      db: rt.db,
      trackedPositions: rt.trackedPositions,
      strategy: rt.strategy,
      entryStrategySpec,
      entryRangeHalfWidth: rt.config.entryRangeHalfWidthBins,
      ladderEnabled: false,
      ladderTightMult: rt.config.ladderTightMult ?? 0.6,
      ladderWideMult: rt.config.ladderWideMult ?? 1.6,
      paperLadderMinLegUsd: capitalMinTicketUsd(rt),
      maxOpenPositions: effectiveMaxOpenPositions(rt),
      maxPositionsPerPool: rt.config.maxPositionsPerPool,
      poolStateFresh: true,
      ...rt.runnerDispatchDeps(decision.poolAddress),
      ...rt.rugDispatchDeps(),
    },
    decision,
    pool,
    signalTimestamp,
    undefined,
  ).pipe(
    Effect.map((result) => ({
      executed: result.executed && result.error === undefined,
      error: result.error,
    })),
  );
}

function dispatchWatchdogExit(
  rt: LiveProgramRuntime,
  entryPrep: EntryPrepApi,
  pool: PoolState,
  pos: PositionRecord,
  decision: AgentDecision,
): Effect.Effect<WatchdogExecResult, never> {
  return Effect.gen(function* () {
    const signalTimestamp = Date.now();
    const paperExitShouldGoLive = shouldPaperExitGoLive({
      paperTrading: rt.config.paperTrading,
      action: decision.action,
      positionPubKey: pos.positionPubKey,
      paperModeExitLive: rt.config.paperModeExitLive === true,
    });
    if (
      !paperExitShouldGoLive &&
      !rt.config.paperTrading &&
      rt.config.autonomousTokenMode === "shadow"
    ) {
      // Shadow mode never executes live decisions; record the protective EXIT
      // as observed-only, mirroring the scan-cycle dispatch.
      return { executed: false, error: undefined };
    }
    if (paperExitShouldGoLive || !rt.config.paperTrading) {
      return yield* dispatchWatchdogLiveExit(rt, entryPrep, pool, decision, signalTimestamp);
    }
    return yield* dispatchWatchdogPaperExit(rt, pool, decision, signalTimestamp);
  });
}

function sendWatchdogExitAlert(
  rt: LiveProgramRuntime,
  pool: PoolState,
  pos: PositionRecord,
  decision: AgentDecision,
): Effect.Effect<void, never> {
  return rt.alertSvc.sendAlert({
    type: "exit_executed",
    severity: "critical",
    message: `[risk-watchdog] EXIT executed on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ${decision.reasoning}`,
    poolAddress: decision.poolAddress,
    positionId: pos.positionId,
    data: {
      reasoning: decision.reasoning,
      paperTrading: rt.config.paperTrading,
      watchdog: true,
    },
  });
}

function sendWatchdogExitFailureAlert(
  rt: LiveProgramRuntime,
  pool: PoolState,
  pos: PositionRecord,
  decision: AgentDecision,
  error: string,
): Effect.Effect<void, never> {
  return rt.alertSvc.sendAlert({
    type: "exit_failed",
    severity: "critical",
    message: `[risk-watchdog] protective EXIT failed on ${pool.tokenXSymbol}/${pool.tokenYSymbol}: ${decision.reasoning}`,
    poolAddress: decision.poolAddress,
    positionId: pos.positionId,
    data: {
      reasoning: decision.reasoning,
      error,
      paperTrading: rt.config.paperTrading,
      watchdog: true,
    },
  });
}

function recordWatchdogAudit(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  decision: AgentDecision,
  result: WatchdogExecResult,
): Effect.Effect<void, never> {
  return rt.audit
    .recordDecision({
      timestamp: Date.now(),
      cycleId: `risk-watchdog-${randomUUID()}`,
      poolAddress: decision.poolAddress,
      action: "EXIT",
      confidence: decision.confidence,
      reasoning: decision.reasoning,
      riskResult: { approved: true, reason: "risk-watchdog protective exit" },
      executed: result.executed,
      ...(result.error !== undefined ? { error: result.error } : undefined),
      paperTrading: rt.config.paperTrading,
      positionId: pos.positionId,
    })
    .pipe(Effect.catch(() => Effect.void));
}

function executeWatchdogExit(
  rt: LiveProgramRuntime,
  entryPrep: EntryPrepApi,
  pool: PoolState,
  pos: PositionRecord,
  decision: AgentDecision,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const result = yield* dispatchWatchdogExit(rt, entryPrep, pool, pos, decision);
    if (result.executed) {
      yield* armWatchdogExitCooldown(rt, decision, pos);
      yield* sendWatchdogExitAlert(rt, pool, pos, decision);
      rt.trackedPositions.delete(pos.positionId);
      rt.tremorTracker.clear(pos.positionId);
      lossCapStreaksFor(rt).delete(pos.positionId);
      rt.equityPeakSpikeCorroborator?.clear(pos.positionId);
      logger.info("[risk-watchdog] protective EXIT executed", {
        pool: decision.poolAddress,
        position: pos.positionId,
        reasoning: decision.reasoning,
      });
    } else if (result.error !== undefined) {
      logger.warn("[risk-watchdog] protective EXIT failed — position retained for retry", {
        pool: decision.poolAddress,
        position: pos.positionId,
        reasoning: decision.reasoning,
        error: result.error,
      });
      yield* sendWatchdogExitFailureAlert(rt, pool, pos, decision, result.error);
    }
    yield* recordWatchdogAudit(rt, pos, decision, result);
  });
}

function readWatchdogPoolState(
  rt: LiveProgramRuntime,
  poolAddress: string,
): Effect.Effect<PoolState | null, never> {
  return rt.adapter.getPoolState(poolAddress, { skipStats: true }).pipe(
    Effect.catch((error) => {
      logger.warn("[risk-watchdog] pool state read failed — skipping pool (fail-open)", {
        pool: poolAddress,
        error: error instanceof Error ? error.message : String(error),
      });
      return Effect.succeed(null);
    }),
  );
}

function tremorExitInput(rt: LiveProgramRuntime, pos: PositionRecord) {
  const lossFraction = positionLossFraction({
    depositedUsd: pos.depositedUsd,
    currentValueUsd: pos.currentValueUsd,
    cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
    cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
  });
  if (lossFraction === null) return null;
  return {
    positionId: pos.positionId,
    state: rt.tremorTracker.get(pos.positionId),
    pnlPct: -lossFraction,
    nowMs: Date.now(),
    config: {
      minDrops: rt.config.tremorExitMinDrops ?? DEFAULT_TREMOR_EXIT_MIN_DROPS,
      dropPct: rt.config.tremorExitDropPct ?? DEFAULT_TREMOR_EXIT_DROP_PCT,
      bouncePct: rt.config.tremorExitBouncePct ?? DEFAULT_TREMOR_EXIT_BOUNCE_PCT,
    },
  };
}

async function evaluateTremorVerdict(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
): Promise<TremorExitVerdict | null> {
  const input = tremorExitInput(rt, pos);
  if (input === null) return null;
  const verdict = await evaluateTremorExitKernel(input);
  rt.tremorTracker.commit(pos.positionId, verdict);
  return verdict;
}

function pruneEquityPeakSpikeCandidates(
  rt: LiveProgramRuntime,
  activeIds: ReadonlySet<string>,
): void {
  rt.equityPeakSpikeCorroborator?.prune(activeIds);
}

function refreshWatchdogMarkSafely(
  rt: LiveProgramRuntime,
  pos: PositionRecord,
  pool: PoolState,
): Effect.Effect<boolean, never> {
  return refreshWatchdogMark(rt, pos, pool).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("[risk-watchdog] position mark refresh failed (fail-open)", {
          pool: pool.address,
          position: pos.positionId,
          error: String(cause),
        });
        // A failed refresh keeps the legacy fail-open behavior (evaluate on
        // the prior in-memory mark); only an explicit spike rejection skips.
        return true;
      }),
    ),
  );
}

function pollHeldPosition(
  rt: LiveProgramRuntime,
  entryPrep: EntryPrepApi,
  pool: PoolState,
  pos: PositionRecord,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const markAccepted = yield* refreshWatchdogMarkSafely(rt, pos, pool);
    // Rejected spike: no gate may vote on an implausible observation.
    if (!markAccepted) return;
    const tremorVerdict = yield* failOpenPromise(
      "risk-watchdog.tremorExit",
      () => evaluateTremorVerdict(rt, pos),
      () => null,
    );
    const decision = yield* evaluateProtectiveExit(rt, pos, pool, tremorVerdict);
    if (decision === null) return;
    yield* executeWatchdogExit(rt, entryPrep, pool, pos, decision).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          logger.warn("[risk-watchdog] protective EXIT handling failed (fail-open)", {
            pool: pool.address,
            position: pos.positionId,
            error: String(cause),
          });
        }),
      ),
    );
  });
}

function pollHeldPool(
  rt: LiveProgramRuntime,
  entryPrep: EntryPrepApi,
  poolAddress: string,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const pool = yield* readWatchdogPoolState(rt, poolAddress);
    if (pool === null) return;
    for (const pos of positions) {
      if (rt.shuttingDown) return;
      if (!rt.trackedPositions.has(pos.positionId)) continue;
      yield* pollHeldPosition(rt, entryPrep, pool, pos);
    }
  });
}

function runHeldPositionRiskPoll(
  rt: LiveProgramRuntime,
): Effect.Effect<void, never, EntryPrepService> {
  return Effect.gen(function* () {
    if (rt.shuttingDown) return;
    const entryPrep = yield* EntryPrepService;
    const positionsByPool = new Map<string, PositionRecord[]>();
    const activeIds = new Set<string>();
    for (const pos of rt.trackedPositions.values()) {
      if (pos.closedAt !== null || pos.paperExitedAt !== null) continue;
      activeIds.add(pos.positionId);
      const list = positionsByPool.get(pos.poolAddress);
      if (list === undefined) positionsByPool.set(pos.poolAddress, [pos]);
      else list.push(pos);
    }
    rt.tremorTracker.prune(activeIds);
    pruneLossCapStreaks(lossCapStreaksFor(rt), activeIds);
    pruneEquityPeakSpikeCandidates(rt, activeIds);
    if (positionsByPool.size === 0) return;
    const heldPools = [...positionsByPool.keys()];
    const prefetchActiveSlices = rt.adapter.prefetchActiveSlices;
    if (prefetchActiveSlices !== undefined) {
      yield* prefetchActiveSlices(heldPools).pipe(Effect.catchCause(() => Effect.void));
    }
    for (const [poolAddress, positions] of positionsByPool) {
      if (rt.shuttingDown) return;
      yield* pollHeldPool(rt, entryPrep, poolAddress, positions).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            logger.warn("[risk-watchdog] pool poll failed (fail-open)", {
              pool: poolAddress,
              error: String(cause),
            });
          }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        logger.warn("[risk-watchdog] poll failed (fail-open)", { error: String(cause) });
      }),
    ),
  );
}

/** Install the fast held-position risk watchdog poll closure on the runtime. */
export function installPositionRiskWatchdog(rt: LiveProgramRuntime): void {
  rt.runHeldPositionRiskPoll = () => runHeldPositionRiskPoll(rt);
}
