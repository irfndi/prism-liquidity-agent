/**
 * Single-block whale-to-pool dump-impact ENTER gate (LP Upgrade 1).
 *
 * Raw holder concentration (`singleOwnerPct` / `insiderPct`) misses pool
 * THINNESS relative to market cap: a 10% holder in a $1M-mcap token whose pool
 * holds only 2% of supply can sell `s / p = 5` pool-reserve units in ONE
 * Solana block and crash the constant-product price by
 * `1 - (1 + s/p)^-2 = 97.2%` — straight through a DLMM range before any
 * watchdog can react.
 *
 * The closed form:
 *   p  = (poolTvlUsd / 2) / tokenMarketCapUsd   (fraction of supply in pool)
 *   s  = holderSharePct / 100
 *   r  = s / p
 *   drop = 1 - 1 / (1 + r)^2                   (single-block price drop, 0..1)
 *
 * Pure and fail-open: any missing, non-finite, or non-positive input returns
 * null metrics / an allowing verdict. This module is ENTER-only by contract —
 * EXIT never consults it.
 */

/** Inputs for the closed-form single-block impact. */
export interface WhaleImpactInput {
  /** Worst holder share of supply, percent (0..100). */
  readonly holderSharePct?: number | null | undefined;
  /** Pool TVL in USD (the base-token reserve is half of it). */
  readonly poolTvlUsd?: number | null | undefined;
  /** Token market cap in USD. */
  readonly tokenMarketCapUsd?: number | null | undefined;
}

/** Computed single-block dump metrics. */
export interface WhaleImpactMetrics {
  /** Pool base-token reserve share of total supply, percent (0..100]. */
  readonly poolSupplySharePct: number;
  /** Holder sell size relative to the pool reserve (`s / p`), >= 0. */
  readonly sellToPoolRatio: number;
  /** Constant-product single-block price drop fraction in [0, 1). */
  readonly priceDropPct: number;
}

/** The concentration fact that produced the worst dump impact. */
type WhalePoolImpactTrigger = "single-owner" | "insider-cluster";

export interface WhalePoolImpactInput {
  /** Largest single-owner cluster share from RugCheck, percent. */
  readonly singleOwnerPct?: number | null | undefined;
  /** Insider holder share from RugCheck, percent. */
  readonly insiderPct?: number | null | undefined;
  readonly poolTvlUsd?: number | null | undefined;
  readonly tokenMarketCapUsd?: number | null | undefined;
  /** Block above this drop FRACTION (0..0.99); 0 or unknown disables. */
  readonly maxDumpImpactPct?: number | null | undefined;
}

export interface WhalePoolImpactVerdict {
  /** ENTER is allowed (disabled, unknown inputs, or within the limit). */
  readonly allowed: boolean;
  /** The concentration fact that breached the limit; null when allowed. */
  readonly trigger: WhalePoolImpactTrigger | null;
  readonly reasoning: string;
  /** Computed metrics (also returned while disabled, for telemetry). */
  readonly metrics: WhaleImpactMetrics | null;
  /** The holder share whose impact was evaluated, percent; null when unknown. */
  readonly holderSharePct: number | null;
}

/** Default threshold: 0 disables enforcement (telemetry-only). */
export const MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_DEFAULT = 0;
/** Upper bound: 0.99 (99%), leaving a non-degenerate price-drop band. */
export const MAX_SINGLE_HOLDER_DUMP_IMPACT_PCT_MAX = 0.99;

function positiveFinite(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/**
 * Compute the single-block price drop for one holder share into one pool.
 *
 * Returns null on any missing / non-finite / non-positive input — never a
 * fabricated impact. The pool supply share is clamped to (0, 1] (a pool
 * cannot hold more than the whole supply); the holder share is capped at 100%
 * (shares above 100% are not a valid fraction of supply).
 */
export function computeSingleBlockDumpImpact(input: WhaleImpactInput): WhaleImpactMetrics | null {
  const holderSharePct = positiveFinite(input.holderSharePct);
  const poolTvlUsd = positiveFinite(input.poolTvlUsd);
  const tokenMarketCapUsd = positiveFinite(input.tokenMarketCapUsd);
  if (holderSharePct === null || poolTvlUsd === null || tokenMarketCapUsd === null) {
    return null;
  }
  const rawPoolShare = poolTvlUsd / 2 / tokenMarketCapUsd;
  const poolShare = Math.min(rawPoolShare, 1);
  if (poolShare <= 0) return null;
  const holderShare = Math.min(holderSharePct, 100) / 100;
  const sellToPoolRatio = holderShare / poolShare;
  const rawDrop = 1 - 1 / (1 + sellToPoolRatio) ** 2;
  // The closed form is strictly below 1, but IEEE-754 rounds extreme ratios to
  // exactly 1; clamp to the largest double below 1 so the contract holds.
  const priceDropPct = rawDrop >= 1 ? 1 - Number.EPSILON : rawDrop;
  return {
    poolSupplySharePct: poolShare * 100,
    sellToPoolRatio,
    priceDropPct,
  };
}

/** The worse (higher-share) known concentration fact, or null when unknown. */
function worstHolderShare(
  singleOwnerPct: number | null,
  insiderPct: number | null,
): { readonly trigger: WhalePoolImpactTrigger; readonly holderSharePct: number } | null {
  if (singleOwnerPct === null) {
    return insiderPct === null ? null : { trigger: "insider-cluster", holderSharePct: insiderPct };
  }
  if (insiderPct === null || singleOwnerPct >= insiderPct) {
    return { trigger: "single-owner", holderSharePct: singleOwnerPct };
  }
  return { trigger: "insider-cluster", holderSharePct: insiderPct };
}

function triggerLabel(trigger: WhalePoolImpactTrigger): string {
  return trigger === "single-owner" ? "single-owner cluster" : "insider cluster";
}

interface KnownHolderShare {
  readonly trigger: WhalePoolImpactTrigger;
  readonly holderSharePct: number;
}

function thresholdEnabled(threshold: number | null | undefined): threshold is number {
  return (
    threshold !== null && threshold !== undefined && Number.isFinite(threshold) && threshold > 0
  );
}

function whaleMetrics(
  worst: KnownHolderShare | null,
  input: WhalePoolImpactInput,
): WhaleImpactMetrics | null {
  if (worst === null) return null;
  return computeSingleBlockDumpImpact({
    holderSharePct: worst.holderSharePct,
    poolTvlUsd: input.poolTvlUsd,
    tokenMarketCapUsd: input.tokenMarketCapUsd,
  });
}

function disabledVerdict(
  metrics: WhaleImpactMetrics | null,
  worst: KnownHolderShare | null,
): WhalePoolImpactVerdict {
  return {
    allowed: true,
    trigger: null,
    reasoning: "disabled",
    metrics,
    holderSharePct: worst === null ? null : worst.holderSharePct,
  };
}

function unknownInputVerdict(worst: KnownHolderShare | null): WhalePoolImpactVerdict {
  return {
    allowed: true,
    trigger: null,
    reasoning: "[whale-dump-impact] unknown holder, pool TVL or market-cap input — allowing entry",
    metrics: null,
    holderSharePct: worst === null ? null : worst.holderSharePct,
  };
}

function withinLimitVerdict(
  worst: KnownHolderShare,
  metrics: WhaleImpactMetrics,
  threshold: number,
): WhalePoolImpactVerdict {
  return {
    allowed: true,
    trigger: null,
    reasoning:
      `[whale-dump-impact] ${triggerLabel(worst.trigger)} ` +
      `${worst.holderSharePct.toFixed(1)}% of supply → ` +
      `${(metrics.priceDropPct * 100).toFixed(1)}% single-block drop ≤ ` +
      `${(threshold * 100).toFixed(1)}% limit`,
    metrics,
    holderSharePct: worst.holderSharePct,
  };
}

function blockedVerdict(
  worst: KnownHolderShare,
  metrics: WhaleImpactMetrics,
  threshold: number,
): WhalePoolImpactVerdict {
  return {
    allowed: false,
    trigger: worst.trigger,
    reasoning:
      `[whale-dump-impact] ${triggerLabel(worst.trigger)} ` +
      `${worst.holderSharePct.toFixed(1)}% of supply vs ` +
      `${metrics.poolSupplySharePct.toFixed(2)}% pool supply share ` +
      `(sell-to-pool ${metrics.sellToPoolRatio.toFixed(2)}x) → ` +
      `${(metrics.priceDropPct * 100).toFixed(1)}% single-block price drop > ` +
      `${(threshold * 100).toFixed(1)}% limit`,
    metrics,
    holderSharePct: worst.holderSharePct,
  };
}

/**
 * Evaluate the opt-in whale-to-pool dump-impact gate.
 *
 * `maxDumpImpactPct <= 0`, non-finite, or absent disables enforcement while
 * still returning the computed metrics (shadow / telemetry). Unknown mcap,
 * pool TVL, or holder facts fail OPEN with `metrics: null`, matching the
 * holder-cluster gate conventions.
 */
export function evaluateWhalePoolImpact(input: WhalePoolImpactInput): WhalePoolImpactVerdict {
  const worst = worstHolderShare(
    positiveFinite(input.singleOwnerPct),
    positiveFinite(input.insiderPct),
  );
  const metrics = whaleMetrics(worst, input);
  const threshold = input.maxDumpImpactPct;
  if (!thresholdEnabled(threshold)) return disabledVerdict(metrics, worst);
  if (worst === null || metrics === null) return unknownInputVerdict(worst);
  return metrics.priceDropPct > threshold
    ? blockedVerdict(worst, metrics, threshold)
    : withinLimitVerdict(worst, metrics, threshold);
}
