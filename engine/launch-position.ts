/**
 * Launch Mode v2 — pure launch-lane policy (Slice A).
 *
 * Launch-gated pools run on a separate time-boxed execution lane with
 * launch-specific exits. This module is deliberately pure: every input is
 * passed in, no state is kept, and the only imports are other pure helpers
 * (the shared fee/IL EXIT predicate) — it is unit-testable in isolation (see
 * bench/launch-position.test.ts).
 *
 * The fee/IL rule is NOT restated here: it is `feeIlExitFires`
 * (`engine/fee-il-exit.ts`), the same predicate the replay and live lanes use.
 * The launch lane used to omit the predicate's `binUtilizationKnown` veto, so
 * a launch position with unknown bin reserves fired the exit on a ratio the
 * engine itself considers untrustworthy. There is no launch-specific reason
 * for that: a launch position is "mature" by construction (the timebox owns
 * its downside), but an untrustworthy ratio still must not vote.
 */
import { feeIlExitFires } from "./fee-il-exit.js";
import { microUsdToUsd, usdToMicroUsd } from "./fixed-usd.js";

export interface LaunchPositionExitInput {
  /** Position open timestamp (ms epoch). */
  createdAtMs: number;
  /** Current time (ms epoch). */
  now: number;
  /** Time-box: exit once the position reaches this age. Hours. */
  timeboxHours: number;
  /** Exit when current 1h fees fall below this fraction of the observed peak. */
  volumeDecayExitPct: number;
  /** Hard stop: exit when value drops to <= (1 - this) of peak value. */
  drawdownPct: number;
  /** Current 1h fees in USD (measured datapi only upstream); null if unknown. */
  currentFees1hUsd: number | null;
  /** Observed peak 1h fees in USD; null if never measured. */
  peakFees1hUsd: number | null;
  /** Current position value in USD. */
  currentValueUsd: number;
  /** Peak position value in USD (position.highestValueUsd); null if unknown. */
  peakValueUsd: number | null;
  /** Fee/IL ratio from metrics; null if unknown. */
  feeIlRatio: number | null;
  /** True only when the bin reserves were known, so the ratio's IL term is
   *  trustworthy (the shared fee/IL EXIT veto — unknown bins inflate the
   *  ratio via the 1× IL multiplier). */
  binUtilizationKnown: boolean;
  /** Minimum continuous out-of-range duration (minutes) before the
   *  stale-no-fee exit may fire; 0 disables. */
  staleExitMinutes: number;
  /** Timestamp (ms epoch) the current out-of-range stint began; null when
   *  in range or unknown. */
  outOfRangeSinceMs: number | null;
  /** True only when current 1h fees were measured from a fresh datapi pool
   *  state — unmeasured, non-datapi or stale snapshots fail closed. */
  feesMeasuredFresh: boolean;
}

export type LaunchExitReason = "timebox" | "volume-decay" | "drawdown" | "fee-il" | "stale-no-fee";

export interface LaunchPositionExitResult {
  exit: boolean;
  reason: LaunchExitReason | null;
}

const HOUR_MS = 3.6e6;
const MINUTE_MS = 60_000;

/** Measured 1h fees at or below this USD dust floor count as "no fees" for
 *  the stale out-of-range launch exit. */
export const LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD = 0.01;

/**
 * Evaluate the five independent launch exit rules; the first hit wins.
 *
 * - timebox:      ageHours >= timeboxHours
 * - volume-decay: peak and current fees known, peak > 0, and
 *                 current < peak * volumeDecayExitPct
 * - drawdown:     peak value known and current <= peak * (1 - drawdownPct)
 * - fee-il:       the shared `feeIlExitFires` predicate — measured fees, known
 *                 bin utilization, and ratio below the common floor (this
 *                 lane passes `mature: true`: the timebox owns its downside)
 * - stale-no-fee: staleExitMinutes > 0, continuously out of range for at
 *                 least staleExitMinutes, current 1h fees measured from a
 *                 fresh datapi state, known and <= the $0.01 dust floor
 *
 * Unknown values (null peak/fees) never fire their rule — the timebox stays
 * the backstop for data-starved positions. Stale-no-fee runs AFTER the
 * existing rules so their priority is preserved.
 */
function isTimeboxExpired(now: number, createdAtMs: number, timeboxHours: number): boolean {
  return (now - createdAtMs) / HOUR_MS >= timeboxHours;
}

function hasVolumeDecayed(
  peakFees1hUsd: number | null,
  currentFees1hUsd: number | null,
  volumeDecayExitPct: number,
): boolean {
  if (peakFees1hUsd === null || currentFees1hUsd === null) return false;
  if (peakFees1hUsd <= 0) return false;
  return currentFees1hUsd < peakFees1hUsd * volumeDecayExitPct;
}

function hasDrawdownHit(
  drawdownPct: number,
  peakValueUsd: number | null,
  currentValueUsd: number,
): boolean {
  if (drawdownPct <= 0 || peakValueUsd === null) return false;
  return currentValueUsd <= peakValueUsd * (1 - drawdownPct);
}

function isFeeIlBreached(input: LaunchPositionExitInput): boolean {
  return feeIlExitFires({
    feeIlRatio: input.feeIlRatio,
    // The caller nulls the ratio unless it was measured from a fresh datapi
    // state, and `feesMeasuredFresh` is that same gate — passing it keeps the
    // predicate honest instead of relying on the null alone.
    feesMeasured: input.feesMeasuredFresh,
    // No yield-maturity warmup on this lane: a launch position is governed by
    // its timebox from the first cycle, so it is always mature for this rule.
    mature: true,
    binUtilizationKnown: input.binUtilizationKnown,
  });
}

function hasFreshDustFees(input: LaunchPositionExitInput): boolean {
  if (input.feesMeasuredFresh !== true) return false;
  if (input.currentFees1hUsd === null || !Number.isFinite(input.currentFees1hUsd)) return false;
  if (input.currentFees1hUsd < 0) return false;
  return input.currentFees1hUsd <= LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD;
}

function hasStaleNoFeeExit(input: LaunchPositionExitInput): boolean {
  if (!Number.isFinite(input.staleExitMinutes) || input.staleExitMinutes <= 0) return false;
  if (input.outOfRangeSinceMs === null || !Number.isFinite(input.outOfRangeSinceMs)) return false;
  if (!hasFreshDustFees(input)) return false;
  if (!Number.isFinite(input.now)) return false;
  const oorMs = input.now - input.outOfRangeSinceMs;
  return oorMs >= input.staleExitMinutes * MINUTE_MS;
}

export function launchPositionExit(input: LaunchPositionExitInput): LaunchPositionExitResult {
  if (isTimeboxExpired(input.now, input.createdAtMs, input.timeboxHours)) {
    return { exit: true, reason: "timebox" };
  }
  if (hasVolumeDecayed(input.peakFees1hUsd, input.currentFees1hUsd, input.volumeDecayExitPct)) {
    return { exit: true, reason: "volume-decay" };
  }
  if (hasDrawdownHit(input.drawdownPct, input.peakValueUsd, input.currentValueUsd)) {
    return { exit: true, reason: "drawdown" };
  }
  if (isFeeIlBreached(input)) {
    return { exit: true, reason: "fee-il" };
  }
  if (hasStaleNoFeeExit(input)) {
    return { exit: true, reason: "stale-no-fee" };
  }
  return { exit: false, reason: null };
}

export interface LaunchEntrySizeInput {
  walletUsd: number;
  poolTvlUsd: number;
  maxSizeUsd: number;
  walletFraction?: number | undefined;
  tvlFraction?: number | undefined;
}

/**
 * Launch entry sizing: min(maxSizeUsd, tvlFraction x pool TVL,
 * walletFraction x wallet), floored at 0 so degenerate/negative inputs never
 * size a position.
 */
export function launchEntrySizeUsd(input: LaunchEntrySizeInput): number {
  const walletFraction =
    input.walletFraction !== undefined &&
    Number.isFinite(input.walletFraction) &&
    input.walletFraction > 0
      ? input.walletFraction
      : 0.5;
  const tvlFraction =
    input.tvlFraction !== undefined && Number.isFinite(input.tvlFraction) && input.tvlFraction > 0
      ? input.tvlFraction
      : 0.005;
  return Math.max(
    0,
    Math.min(input.maxSizeUsd, tvlFraction * input.poolTvlUsd, walletFraction * input.walletUsd),
  );
}

export interface MintAuthorityRunnerCapResult {
  /** Final entry size: the cap when exempt, else the input size (floored). */
  readonly sizeUsd: number;
  /** True when the cap actually reduced the size. */
  readonly clamped: boolean;
  /** True when an exempt entry must be REJECTED instead of clamped
   *  (cap <= 0 or non-finite disables the exemption end-to-end). */
  readonly rejected: boolean;
}

/**
 * AX-R size cap for mint-authority-exempt runner entries. Non-exempt pools
 * are untouched (a normal pool at the same APR sizes exactly as before).
 * An exempt entry clamps to `capUsd`; a non-positive/non-finite cap rejects
 * rather than clamping to zero — zero-size entries must never reach the
 * executor disguised as a successful clamp.
 */
export function applyMintAuthorityRunnerCap(
  sizeUsd: number,
  mintAuthorityExempt: boolean,
  capUsd: number,
): MintAuthorityRunnerCapResult {
  const base = Math.max(0, sizeUsd);
  if (!mintAuthorityExempt) return { sizeUsd: base, clamped: false, rejected: false };
  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    return { sizeUsd: 0, clamped: false, rejected: true };
  }
  const baseMicro = usdToMicroUsd(base);
  const capMicro = usdToMicroUsd(capUsd);
  if (baseMicro !== null && capMicro !== null) {
    if (baseMicro > capMicro) {
      return { sizeUsd: microUsdToUsd(capMicro), clamped: true, rejected: false };
    }
    return { sizeUsd: base, clamped: false, rejected: false };
  }
  const capped = Math.min(base, capUsd);
  return { sizeUsd: capped, clamped: capped < base, rejected: false };
}

export interface ScaleInDecisionInput {
  /** The price the runner band was last anchored at (entry price, then each
   *  scale-in's re-anchor). */
  readonly anchorPrice: number;
  /** Current pool price. */
  readonly currentPrice: number;
  /** Re-anchor when the price falls this fraction below the anchor. */
  readonly stepPct: number;
  /** Steps already taken on this position (persisted, restart-safe). */
  readonly steps: number;
  readonly maxSteps: number;
}

export interface ScaleInDecision {
  readonly scale: boolean;
  readonly reason: string | null;
}

/**
 * Runner scale-in trigger: re-anchor the dip band + add capital when the
 * price falls a full step below the last anchor, up to maxSteps. The band
 * TRACKS the dip (re-anchored at dip% below the NEW price) — accumulating
 * quote liquidity into the falling price instead of holding a stale band.
 */
export function shouldScaleInRunner(input: ScaleInDecisionInput): ScaleInDecision {
  if (input.steps >= input.maxSteps) {
    return { scale: false, reason: `max steps reached (${input.steps}/${input.maxSteps})` };
  }
  if (!Number.isFinite(input.anchorPrice) || input.anchorPrice <= 0) {
    return { scale: false, reason: "anchor price unknown" };
  }
  if (input.currentPrice <= 0 || !Number.isFinite(input.currentPrice)) {
    return { scale: false, reason: "current price unknown" };
  }
  const drop = 1 - input.currentPrice / input.anchorPrice;
  // Cross-multiplied comparison (anchor - current >= stepPct * anchor):
  // 1 - current/anchor rounds before comparing, so an exact-step drop can
  // miss (50 -> 45 at 10%: 1 - 0.9 = 0.09999… < 0.1 in float). The exact
  // form matches the Lean kernel (dip_scale_fires) at the boundary.
  if (input.anchorPrice - input.currentPrice < input.stepPct * input.anchorPrice) {
    return {
      scale: false,
      reason: `price drop ${(drop * 100).toFixed(2)}% < step ${(input.stepPct * 100).toFixed(0)}%`,
    };
  }
  return {
    scale: true,
    reason: `price fell ${(drop * 100).toFixed(2)}% below anchor — re-anchoring + scaling in (step ${input.steps + 1}/${input.maxSteps})`,
  };
}

export interface WinnerScaleInDecisionInput extends ScaleInDecisionInput {
  /** Position equity (mark + banked fees/rewards) is above cost basis. */
  readonly equityPositive: boolean;
}

/**
 * Winner scale-in trigger (AX-X): the mirror of the dip trigger — when the
 * price rises a full step ABOVE the last anchor while position equity is
 * positive, re-anchor and add capital into strength (size up the runner
 * that is working, per concentrated-winner LP practice). Shares the dip
 * scale-in step counter/sizing; band re-centers at market (no dip offset).
 */
export function shouldScaleInWinner(input: WinnerScaleInDecisionInput): ScaleInDecision {
  if (input.steps >= input.maxSteps) {
    return { scale: false, reason: `max steps reached (${input.steps}/${input.maxSteps})` };
  }
  if (!Number.isFinite(input.anchorPrice) || input.anchorPrice <= 0) {
    return { scale: false, reason: "anchor price unknown" };
  }
  if (input.currentPrice <= 0 || !Number.isFinite(input.currentPrice)) {
    return { scale: false, reason: "current price unknown" };
  }
  if (!input.equityPositive) {
    return { scale: false, reason: "equity not positive — no winner scale-in" };
  }
  const rise = input.currentPrice / input.anchorPrice - 1;
  // Cross-multiplied comparison, mirroring dip above: current/anchor - 1
  // rounds before comparing (100 -> 120 at 20% measured 0.19999… < 0.2 in
  // float and missed). Matches winner_scale_fires at the exact boundary.
  if (input.currentPrice - input.anchorPrice < input.stepPct * input.anchorPrice) {
    return {
      scale: false,
      reason: `price rise ${(rise * 100).toFixed(2)}% < step ${(input.stepPct * 100).toFixed(0)}%`,
    };
  }
  return {
    scale: true,
    reason: `price rose ${(rise * 100).toFixed(2)}% above anchor with positive equity — sizing up winner (step ${input.steps + 1}/${input.maxSteps})`,
  };
}

export interface ScaleInTopUpInput {
  /** Remaining quote capital in the wallet (USD). */
  readonly walletUsd: number;
  /** Fraction of the wallet added per step. */
  readonly sizePct: number;
  /** Remaining per-pool allocation headroom (USD) — the aggregate exposure
   *  cap from the risk tail. */
  readonly poolCapUsd: number;
  /** Hard ceiling for one scale-in top-up. */
  readonly maxTopUpUsd: number;
}

/**
 * Scale-in top-up sizing: min(sizePct x wallet, per-pool headroom, hard
 * ceiling), floored at 0. The per-pool allocation cap applies because a
 * scale-in ADDS new capital to the pool's aggregate exposure (unlike the
 * fee-compound top-up, which only reinvests already-owned fees).
 */
export function scaleInTopUpUsd(input: ScaleInTopUpInput): number {
  return Math.max(
    0,
    Math.min(input.sizePct * input.walletUsd, input.poolCapUsd, input.maxTopUpUsd),
  );
}

/**
 * Proper launch/runner identity: the runner flag alone is NOT provenance
 * (legacy rows stored it for any dip-offset entry, including normal-lane
 * TA/TP-rearm entries). A position is a launch runner only when the flag
 * AND the launch mode agree — runner entries always carry
 * `positionMode: "launch"` from their lane dispatch.
 */
export function isLaunchRunnerPosition(input: {
  readonly launchRunner?: boolean | null | undefined;
  readonly positionMode?: string | null | undefined;
}): boolean {
  return input.launchRunner === true && input.positionMode === "launch";
}

/** Which leg(s) fund a target band under the SDK strategy builder
 *  (favorXInActiveBin=false): a band wholly at/below the active bin
 *  (`maxDeltaId <= 0`) deposits Y only, a band wholly above it
 *  (`minDeltaId > 0`) deposits X only, anything spanning the active bin
 *  deposits both legs. */
export type ScaleInBandLeg = "x" | "y" | "both";

export function scaleInBandLeg(input: {
  readonly activeBinId: number;
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
}): ScaleInBandLeg {
  if (input.newUpperBinId <= input.activeBinId) return "y";
  if (input.newLowerBinId > input.activeBinId) return "x";
  return "both";
}

/** USD split of a scale-in top-up across the leg(s) that fund the target
 *  band: single-leg bands take the whole top-up in that leg; a two-sided
 *  (centered) band splits it evenly. */
/**
 * True when a REBALANCE is a runner scale-in band move — emitted by the
 * scale-in trigger — whether or not the capital policy allowed the top-up.
 * Anything that must advance the scale-in state (anchor price, step count)
 * keys off this; anything that must know whether WALLET CAPITAL moved keys
 * off the top-up itself, because a dropped top-up moves none.
 */
export function isScaleInRebalance(
  params: { readonly topUp?: unknown; readonly launchScaleIn?: boolean } | undefined,
): boolean {
  if (params === undefined) return false;
  return params.topUp !== undefined || params.launchScaleIn === true;
}

export function scaleInTopUpLegUsd(leg: ScaleInBandLeg, topUpUsd: number) {
  if (leg === "x") return { xUsd: topUpUsd, yUsd: 0 };
  if (leg === "y") return { xUsd: 0, yUsd: topUpUsd };
  return { xUsd: topUpUsd / 2, yUsd: topUpUsd / 2 };
}
