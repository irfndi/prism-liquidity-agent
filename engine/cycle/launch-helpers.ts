/**
 * Pure launch/runner/hot-window decision helpers extracted from program.ts.
 *
 * These were module-level pure functions inside the scan-loop module; they
 * take only primitive/type inputs and return values (no Effect, no service
 * access), so they belong in a deep, independently testable module. Behavior
 * is unchanged by the move — program.ts imports them back under the same
 * names.
 */
import type { PoolState } from "../types.js";
import { isAprSelfOutlier } from "../regime-gate.js";
import type { VolumeSpikeResult } from "../hot-window.js";
import * as Effect from "effect/Effect";
import { failOpenPromise } from "../promise-seam.js";
import {
  estimateEntrySolLamportsKernel,
  WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
} from "../wallet-reserve-kernels.js";

/** Measured-APR self-outlier flag for runner classification. */
export function resolveRunnerAprOutlier(
  outlierEnabled: boolean | undefined,
  priorAprs: ReadonlyArray<number>,
  currentApr: number,
  outlierPercentile: number | undefined,
): boolean {
  return outlierEnabled === true && isAprSelfOutlier({ priorAprs, currentApr, outlierPercentile });
}

/** Hot-window size band with operator defaults. */
export function resolveHotWindowSizeBand(
  entrySizeUsd: number | undefined,
  maxPoolTvlUsd: number | undefined,
  minPoolTvlUsd: number | undefined,
  printingRatio1h: number | undefined,
) {
  return {
    entrySizeUsd: entrySizeUsd ?? 30,
    maxPoolTvlUsd: maxPoolTvlUsd ?? 25_000,
    minPoolTvlUsd: minPoolTvlUsd ?? 500,
    printingRatio1h: printingRatio1h ?? 1,
  };
}

/** Flash volume-trigger config (undefined when the trigger is off). */
export function buildHotWindowVolumeSpike(
  flashVolumeTriggerEnabled: boolean | undefined,
  flashBaselineWindow: number | undefined,
  flashMinSpikeRatio: number | undefined,
  flashMinVolumeUsd: number | undefined,
):
  | {
      readonly baselineWindow: number;
      readonly spikeRatio: number;
      readonly minPoints: number;
      readonly minVolumeUsd: number;
    }
  | undefined {
  if (flashVolumeTriggerEnabled !== true) return undefined;
  return {
    baselineWindow: flashBaselineWindow ?? 8,
    spikeRatio: flashMinSpikeRatio ?? 2.5,
    minPoints: 5,
    minVolumeUsd: flashMinVolumeUsd ?? 10_000,
  };
}

/** Burst entry: measured spike above the printing floor. */
export function isHotBurstEntry(
  volumeSpikeVerdict: VolumeSpikeResult | null,
  feeTvlRatio1h: number | null | undefined,
  printingRatio1h: number,
): boolean {
  return (
    volumeSpikeVerdict !== null &&
    volumeSpikeVerdict.isSpike &&
    (feeTvlRatio1h ?? 0) < printingRatio1h
  );
}

/** Hot-window ENTER reasoning (burst vs printing trigger). */
export function buildHotEnterReasoning(
  burstEntry: boolean,
  volumeSpikeRatio: number | null,
  feeTvlRatio1h: number | null | undefined,
  tvlUsd: number,
  sizeUsd: number,
  tripsToday: number,
  maxTripsPerDay: number,
): string {
  const trigger = burstEntry
    ? `:burst] volume burst x${(volumeSpikeRatio ?? 0).toFixed(1)} vs baseline`
    : `] pool printing (1h ratio ${(feeTvlRatio1h ?? 0).toFixed(2)}%/h)`;
  return `[hot-window${trigger}, depth $${tvlUsd.toFixed(0)}, size $${sizeUsd.toFixed(0)}, trips ${tripsToday}/${maxTripsPerDay}`;
}

/**
 * SOL cost of a runner scale-in top-up (0 outside SOL-funded mode). Blood
 * `wallet-reserve` kernel primary; worker/projection unavailability fails
 * CLOSED to `WALLET_RESERVE_FAIL_CLOSED_LAMPORTS` so the top-up cannot
 * reserve against an unknown cost.
 */
export function resolveScaleInSolCost(
  solFundedEntryMode: boolean,
  topUpUsd: number,
  solPriceUsd: number,
  poolHasSolLeg: boolean,
  deps: Parameters<typeof estimateEntrySolLamportsKernel>[1] = {},
): Effect.Effect<bigint, never> {
  if (!solFundedEntryMode) return Effect.succeed(0n);
  return failOpenPromise(
    "cycle.scale-in-sol-cost",
    () =>
      estimateEntrySolLamportsKernel(
        {
          positionSizeUsd: topUpUsd,
          solPriceUsd,
          poolHasSolLeg,
          solFunded: true,
        },
        deps,
      ),
    () => WALLET_RESERVE_FAIL_CLOSED_LAMPORTS,
  );
}

/** Scale-in trigger inputs with operator defaults. */
export function resolveScaleInTrigger(
  anchorPrice: number | null | undefined,
  currentPrice: number,
  stepPct: number | undefined,
  steps: number | null | undefined,
  maxSteps: number | undefined,
) {
  return {
    anchorPrice: anchorPrice ?? 0,
    currentPrice,
    stepPct: stepPct ?? 0.05,
    steps: steps ?? 0,
    maxSteps: maxSteps ?? 3,
  };
}

/** Measured 1h launch fees (null unless datapi-measured over positive TVL). */
export function measureCurrentLaunchFees1h(
  statsSource: PoolState["statsSource"],
  feeTvlRatio1h: number | null,
  tvlUsd: number,
): number | null {
  if (
    statsSource !== "datapi" ||
    feeTvlRatio1h === null ||
    !Number.isFinite(feeTvlRatio1h) ||
    tvlUsd <= 0
  ) {
    return null;
  }
  return (feeTvlRatio1h / 100) * tvlUsd;
}

/** Track the per-position peak 1h fees; returns the stored peak. */
export function trackLaunchFeePeak(
  peaks: Map<string, number>,
  positionId: string,
  currentFees1hUsd: number | null,
): number | null {
  const prevPeak = peaks.get(positionId);
  if (currentFees1hUsd !== null && (prevPeak === undefined || currentFees1hUsd > prevPeak)) {
    peaks.set(positionId, currentFees1hUsd);
  }
  return peaks.get(positionId) ?? null;
}

/** Time-box leg of a launch-lifecycle exit reason. */
export function describeLaunchTimeboxExit(
  positionTimestamp: number,
  timeboxHours: number | undefined,
): string {
  return `age ${((Date.now() - positionTimestamp) / 3.6e6).toFixed(1)}h >= ${timeboxHours ?? 6}h`;
}

/** Volume-decay leg of a launch-lifecycle exit reason. */
export function describeLaunchVolumeDecayExit(
  currentFees1hUsd: number | null,
  volumeDecayExitPct: number | undefined,
  peakFees1hUsd: number | null,
): string {
  return `1h fees $${(currentFees1hUsd ?? 0).toFixed(2)} < ${(volumeDecayExitPct ?? 0.1) * 100}% of peak $${(peakFees1hUsd ?? 0).toFixed(2)}`;
}

/** Drawdown pct for a launch position (shakeout-tolerant for runners). */
export function resolveLaunchDrawdownPct(
  launchRunner: boolean | null | undefined,
  runnerDrawdownPct: number | undefined,
  exitDrawdownPct: number | undefined,
): number {
  return launchRunner === true ? (runnerDrawdownPct ?? 0.25) : (exitDrawdownPct ?? 0.25);
}

/** Drawdown leg of a launch-lifecycle exit reason. */
export function describeLaunchDrawdownExit(
  currentValueUsd: number,
  drawdownPct: number,
  peakValueUsd: number | null,
): string {
  return `value $${currentValueUsd.toFixed(2)} <= ${(1 - drawdownPct) * 100}% of peak $${(peakValueUsd ?? 0).toFixed(2)}`;
}

/** IL-dominance trigger: IL exceeds fees by factor and floor. */
export function isIlDominant(
  ilUsd: number,
  feesClaimedUsd: number,
  exitFactor: number | undefined,
  minUsd: number | undefined,
): boolean {
  return ilUsd > 0 && ilUsd > feesClaimedUsd * (exitFactor ?? 2) && ilUsd > (minUsd ?? 5);
}

/**
 * Minimum runner age before `[net-bleed]` may economically exit it. A
 * support-range / below-spot launch entry opens out of range by design
 * (waiting for a dip fill) and earns zero fees until filled; the older
 * `minYieldExitAgeMs` (default 12h) was too long as a hard floor here, so
 * this 15-minute floor keeps the churn guard fast without killing a fresh
 * dip-entry position at 2 minutes (its first 60s range observation reads 0%).
 * Callers cap the effective floor at this value while honoring a shorter
 * explicitly configured `MIN_YIELD_EXIT_AGE_MS` (including 0 in tests).
 */
export const DEFAULT_NET_BLEED_MIN_AGE_MS = 15 * 60_000;

/**
 * Effective `[net-bleed]` minimum age: the 15m default floor, optionally
 * SHORTENED by an explicit `MIN_YIELD_EXIT_AGE_MS` override (including 0 in
 * tests); an override can only clamp the floor down, never inflate it.
 * Lean twin: `net_bleed_min_age_ms` in Kernels.lean.
 */
export function resolveNetBleedMinAgeMs(
  overrideMs: number | undefined,
  defaultFloorMs: number = DEFAULT_NET_BLEED_MIN_AGE_MS,
): number {
  const floor =
    Number.isFinite(defaultFloorMs) && defaultFloorMs >= 0
      ? defaultFloorMs
      : DEFAULT_NET_BLEED_MIN_AGE_MS;
  if (overrideMs === undefined || !Number.isFinite(overrideMs) || overrideMs < 0) {
    return floor;
  }
  return Math.min(overrideMs, floor);
}

/** Runner net-bleed candidacy (measured fees only; unmeasured size fails closed). */
export function isNetBleedCandidate(
  launchRunner: boolean | null | undefined,
  positionMode: string | null | undefined,
  runnerEnabled: boolean | undefined,
  feeIlRatioKnown: boolean,
  currentValueUsd: number,
  depositedUsd: number,
  positionAgeMs?: number,
  minAgeMs: number = DEFAULT_NET_BLEED_MIN_AGE_MS,
): boolean {
  if (positionAgeMs !== undefined && !(positionAgeMs >= minAgeMs)) return false;
  return (
    launchRunner === true &&
    positionMode === "launch" &&
    runnerEnabled === true &&
    feeIlRatioKnown &&
    (currentValueUsd ?? depositedUsd ?? 0) > 0
  );
}

/**
 * DLMM bin-range containment: the active bin lies inside the position's
 * inclusive `[lowerBinId, upperBinId]` range. Bin IDs are signed integers
 * (e.g. `-216..-206`), hence the finiteness guard before the comparisons.
 * Above-range is an unfilled dip bid / round-tripped SOL (no IL or fee
 * bleed); below-range is directional price risk owned by the drawdown/
 * loss-cap/OOR exits — neither may fire the fee-velocity `[net-bleed]` gate.
 */
export function isNetBleedInRange(
  activeBinId: number,
  lowerBinId: number,
  upperBinId: number,
): boolean {
  return (
    Number.isFinite(activeBinId) &&
    Number.isFinite(lowerBinId) &&
    Number.isFinite(upperBinId) &&
    lowerBinId <= activeBinId &&
    activeBinId <= upperBinId
  );
}

/**
 * Complete `[net-bleed]` EXIT predicate (pure mirror of the Lean
 * `net_bleed_fires` kernel): fires iff the runner candidacy/maturity gate
 * holds, fees are measured, the position is genuinely in range, a realized
 * observation exists, its time-in-range is strictly positive, and the
 * unfloored signed net daily yield is known and strictly negative. Unknown
 * (`null`) or non-negative carry is quiet; `RUNNER_NET_FLOOR_PCT` only
 * applies to ENTER/rotation, never this exit.
 */
export function netBleedFires(input: {
  readonly candidate: boolean;
  readonly measured: boolean;
  readonly inRange: boolean;
  readonly observed: boolean;
  readonly timeInRangePct: number | null;
  readonly signedNetPct: number | null;
}): boolean {
  return (
    input.candidate &&
    input.measured &&
    input.inRange &&
    input.observed &&
    input.timeInRangePct !== null &&
    Number.isFinite(input.timeInRangePct) &&
    input.timeInRangePct > 0 &&
    input.signedNetPct !== null &&
    Number.isFinite(input.signedNetPct) &&
    input.signedNetPct < 0
  );
}

/** Runner size for net-yield math (0 when unmeasurable). */
export function resolveRunnerSizeUsd(currentValueUsd: number, depositedUsd: number): number {
  return currentValueUsd ?? depositedUsd ?? 0;
}

/** Runner half-width (finite positive override, else the pool width). */
export function resolveRunnerHalfWidth(positionHalfWidth: number, rangeHalfWidth: number): number {
  return Number.isFinite(positionHalfWidth) && positionHalfWidth > 0
    ? positionHalfWidth
    : rangeHalfWidth;
}

/** Peak + drawdown from the trailing-stop mark. */
export function computeTrailingDrawdown(
  currentValueUsd: number,
  highestValueUsd: number | null,
  depositedUsd: number,
) {
  const highest = highestValueUsd ?? depositedUsd;
  return { highest, drawdown: highest > 0 ? (highest - currentValueUsd) / highest : 0 };
}

/**
 * Trailing-stop EQUITY stock: principal mark + banked (claimed) fees/rewards
 * net of recompounded amounts. The mark-only trailing stop was fee-blind —
 * a position flat on mark with fees banked trailing-exited "to protect" a
 * profit that was never at risk (verify: trailing slice −$238 while earning
 * +$156 fees on those trades). Recompounded fees sit in BOTH the mark (after
 * redeposit) and cumulativeFeesClaimed (at claim), so they are subtracted
 *back out via the basis growth over the original entry legs; legacy rows
 * without entry legs count banked fees in full (conservative: fewer exits).
 */
export function trailingEquityUsd(input: {
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly depositedUsd: number;
  readonly entryAmountXUsd: number | null;
  readonly entryAmountYUsd: number | null;
}): number {
  const recompoundedUsd =
    input.entryAmountXUsd != null && input.entryAmountYUsd != null
      ? Math.max(0, input.depositedUsd - (input.entryAmountXUsd + input.entryAmountYUsd))
      : 0;
  const bankedUsd = Math.max(
    0,
    input.cumulativeFeesClaimedUsd + input.cumulativeRewardsClaimedUsd - recompoundedUsd,
  );
  return input.currentValueUsd + bankedUsd;
}

/**
 * Launch-lane equity take-profit (HawkFi Heart Attack TP, reduced to the
 * kernel): fire when the position's equity proceeds — mark plus banked fees
 * and rewards, the same stock the unrealized-PnL formula in engine/pnl.ts
 * uses — reach `thresholdPct` above the deposited basis. Launch positions
 * are exempt from the generic trailing stop, so without this a runner that
 * pumps gives the whole gain back to the timebox/drawdown exits.
 *
 * Denomination "sol" strips SOL beta: proceeds and basis are converted at
 * the exit and entry SOL prices respectively. Unknown/non-positive SOL
 * prices disable the SOL trigger (never fabricate a conversion). Threshold
 * 0 disables the gate entirely; a non-positive basis never triggers.
 * Lean twin: `launchTpTriggered` in native/lean/PrismFormal/Kernels.lean.
 */
function isUsableSolPrice(price: number | null | undefined): boolean {
  return price != null && Number.isFinite(price) && price > 0;
}

export function launchEquityTakeProfitTriggered(args: {
  readonly currentValueUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly depositedUsd: number;
  readonly thresholdPct: number;
  readonly denomination: "usd" | "sol";
  readonly entrySolPriceUsd?: number | null;
  readonly exitSolPriceUsd?: number | null;
}): boolean {
  const { thresholdPct, depositedUsd } = args;
  if (!(thresholdPct > 0) || !(depositedUsd > 0)) return false;
  if (!Number.isFinite(thresholdPct) || !Number.isFinite(depositedUsd)) return false;
  const proceedsUsd =
    args.currentValueUsd + args.cumulativeFeesClaimedUsd + args.cumulativeRewardsClaimedUsd;
  if (!Number.isFinite(proceedsUsd)) return false;
  if (args.denomination === "sol") {
    if (!isUsableSolPrice(args.entrySolPriceUsd) || !isUsableSolPrice(args.exitSolPriceUsd)) {
      return false;
    }
    // SAFETY: isUsableSolPrice above established the exit SOL price is a finite positive.
    const proceedsSol = proceedsUsd / (args.exitSolPriceUsd as number);
    // SAFETY: isUsableSolPrice above established the entry SOL price is a finite positive.
    const basisSol = depositedUsd / (args.entrySolPriceUsd as number);
    return proceedsSol >= basisSol * (1 + thresholdPct);
  }
  return proceedsUsd >= depositedUsd * (1 + thresholdPct);
}
