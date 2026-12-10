/**
 * Hot-runner preset — the "30m printing pool" strategy as pure policy.
 *
 * The shape, in the order the engine applies it:
 *
 *   scan     a Meteora pool printing >= 0.6% fee/TVL over the last 30 MINUTES,
 *            on a coarse bin step (>= 80) — the window and the granularity are
 *            what identify a pool that is earning right now rather than
 *            averaging over a day.
 *   filter   rug / PvP exclusions. This module owns only the measurable half:
 *            fee turnover relative to TVL (a pool whose "fees" dwarf its own
 *            liquidity is printing wash, not demand). The token-safety half
 *            (RugCheck, Jupiter isSus, GoPlus, blacklist) lives in the safety
 *            screen — see `screenPoolSafety`, it is not duplicated here.
 *   enter    a BELOW-MARKET ladder: the range is anchored `entryDipPct` below
 *            the active bin and split 50:50 between a `spot` leg and a
 *            `bidask` leg, so half the capital sits in the traded bins and
 *            half waits for the dip.
 *   reshape  re-anchor every `reshapeEveryBins` of active-bin drift. Reshaping
 *            also compounds the fees that were just claimed (the "257
 *            reshapes" behaviour is compounding frequency, not a knob).
 *   exit     ordered by protection: emergency take-profit, out-of-range guard,
 *            take-profit, then the break-even floor. The floor is what turns a
 *            round trip into a scratch instead of a loss.
 *
 * Everything here is pure: inputs in, verdict out, no clock, no I/O. Wiring
 * lives in program.ts.
 */

/** 30-minute fee/TVL at/above which a pool counts as printing (percent). */
export const RUNNER_PRESET_MIN_FEE_TVL_30M_PCT = 0.6;

/**
 * Minimum bin step. Coarse bins mean fewer, larger price steps, so a range
 * holds through chop and the position is not re-shaped by every tick.
 */
export const RUNNER_PRESET_MIN_BIN_STEP = 80;

/**
 * Fee-turnover guard: the effective fee rate (24h fees / 24h volume) must stay
 * explainable. DLMM base fees run ~0.25%-2% by bin step even with dynamic fees,
 * so a pool whose booked fees exceed 5% of its own traded volume is reporting
 * wash-driven "fees" rather than demand — the thing the video's Fee-Turnover
 * Guard is there to exclude.
 *
 * Deliberately volume-relative and not a 30m-share-of-day ratio: a genuinely
 * hot pool SHOULD have a 30m share far above 1/48 of its day, so that ratio
 * would reject exactly the pools the strategy is hunting.
 */
export const RUNNER_PRESET_MAX_EFFECTIVE_FEE_RATE = 0.05;

export interface RunnerPoolFacts {
  /** Data-API 30m fee/TVL percent, or null when the window is missing. */
  readonly feeTvlRatio30mPct: number | null;
  readonly binStep: number;
  readonly tvlUsd: number;
  readonly fees24hUsd: number;
  readonly volume24hUsd: number;
}

export interface RunnerPresetConfig {
  readonly minFeeTvl30mPct: number;
  readonly minBinStep: number;
  readonly maxEffectiveFeeRate: number;
  /** Minimum 24h volume/TVL turnover, the dead-pool floor. */
  readonly minTurnover: number;
}

export const RUNNER_PRESET_DEFAULTS: RunnerPresetConfig = {
  minFeeTvl30mPct: RUNNER_PRESET_MIN_FEE_TVL_30M_PCT,
  minBinStep: RUNNER_PRESET_MIN_BIN_STEP,
  maxEffectiveFeeRate: RUNNER_PRESET_MAX_EFFECTIVE_FEE_RATE,
  minTurnover: 0.02,
};

export type RunnerRejectReason =
  | "fee-tvl-30m-unknown"
  | "fee-tvl-30m-below-floor"
  | "bin-step-below-floor"
  | "fee-turnover-inflated"
  | "volume-turnover-too-low"
  | "tvl-unavailable";

export interface RunnerPoolVerdict {
  /** True only when every measurable condition passes. */
  readonly qualifies: boolean;
  /** Populated in evaluation order; empty when `qualifies`. */
  readonly reasons: ReadonlyArray<RunnerRejectReason>;
}

function finiteNonNegative(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0;
}

/**
 * Screen one pool against the scanner and the measurable filter.
 *
 * Unknown 30m data is a REJECT, not a pass: the whole strategy keys on that
 * window, so a pool the API cannot describe is not a candidate. The 24h-only
 * checks (turnover, fee share) fail open when their inputs are missing —
 * they are secondary guards, and the safety screen still runs.
 */
export function assessRunnerPool(
  facts: RunnerPoolFacts,
  config: RunnerPresetConfig = RUNNER_PRESET_DEFAULTS,
): RunnerPoolVerdict {
  const reasons = [...scanReasons(facts, config), ...filterReasons(facts, config)];
  return { qualifies: reasons.length === 0, reasons };
}

/** The two scanner conditions: the 30m window and the bin granularity. */
function scanReasons(
  facts: RunnerPoolFacts,
  config: RunnerPresetConfig,
): ReadonlyArray<RunnerRejectReason> {
  const reasons: RunnerRejectReason[] = [];
  if (!finiteNonNegative(facts.feeTvlRatio30mPct)) {
    // Unknown is a REJECT: the strategy keys on this window entirely.
    reasons.push("fee-tvl-30m-unknown");
  } else if (facts.feeTvlRatio30mPct < config.minFeeTvl30mPct) {
    reasons.push("fee-tvl-30m-below-floor");
  }
  if (!Number.isFinite(facts.binStep) || facts.binStep < config.minBinStep) {
    reasons.push("bin-step-below-floor");
  }
  return reasons;
}

/** The measurable half of the rug/PvP filter: turnover and fee plausibility. */
function filterReasons(
  facts: RunnerPoolFacts,
  config: RunnerPresetConfig,
): ReadonlyArray<RunnerRejectReason> {
  const reasons: RunnerRejectReason[] = [];
  // No liquidity denominator means the turnover and fee-rate guards cannot be
  // evaluated at all — reject rather than pass on the scanner conditions alone.
  if (!(facts.tvlUsd > 0) || !Number.isFinite(facts.tvlUsd)) {
    reasons.push("tvl-unavailable");
  } else if (Number.isFinite(facts.volume24hUsd)) {
    if (facts.volume24hUsd / facts.tvlUsd < config.minTurnover) {
      reasons.push("volume-turnover-too-low");
    }
  }
  // Booked fees must be explainable by traded volume.
  if (facts.volume24hUsd > 0 && Number.isFinite(facts.fees24hUsd)) {
    if (facts.fees24hUsd / facts.volume24hUsd > config.maxEffectiveFeeRate) {
      reasons.push("fee-turnover-inflated");
    }
  }
  return reasons;
}
