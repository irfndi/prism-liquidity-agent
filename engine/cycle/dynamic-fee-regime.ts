import {
  computeDynamicFeeVolRatio,
  dampBurstVolRatio,
  detectFeeDeath,
  type BurstDamperResult,
  type BurstDamperConfig,
  type FeeDeathConfig,
  type FeeDeathResult,
} from "../markout.js";

/**
 * Per-pool dynamic-fee regime memory + extent wiring (`engine/markout.ts` is
 * the pure kernel).
 *
 * Meteora's `dynamic_fee_pct` is the VARIABLE fee only, so the regime load is
 * `dynamicFeePct / baseFeePct` (no base subtraction). Two opt-in signals ride
 * on that ratio:
 *
 * - burst damper: a print above its own trailing p95 is a transient fee spike,
 *   not a durable regime. An ENTER whose economics depend on the spike is
 *   skipped (capacity-style, `[fee-burst]`), never rejected as a failure.
 * - fee death: the ratio staying under a floor for consecutive observations
 *   means the pool stopped paying variable fees — a dead pool for entries and
 *   a fee-yield EXIT signal for held positions (`[fee-death]`).
 *
 * The history is a bounded per-pool ring (LRU-capped) so a long-running daemon
 * cannot grow RSS with one array per discovered pool. Unknown inputs never
 * fabricate a signal: a burst/fee-death conclusion requires real datapi
 * prints.
 */

/** Max pools tracked; oldest-observed pool is evicted beyond this. */
export const DYNAMIC_FEE_REGIME_MAX_POOLS = 512;
/** Max ratio samples retained per pool (newest last). */
export const DYNAMIC_FEE_REGIME_MAX_HISTORY = 32;
export const FEE_BURST_DEFAULT_PERCENTILE = 95;
export const FEE_BURST_DEFAULT_MIN_HISTORY = 8;
export const FEE_DEATH_DEFAULT_RATIO_FLOOR = 0.05;
export const FEE_DEATH_DEFAULT_CONFIRM_TICKS = 3;

const ratioHistory = new Map<string, number[]>();

/** Test/maintenance hook. */
export function resetDynamicFeeRegime(): void {
  ratioHistory.clear();
}

/** Current tracked pool count (bounded; diagnostics/tests). */
export function dynamicFeeRegimePoolCount(): number {
  return ratioHistory.size;
}

/** Newest-last copy of one pool's observed ratio history (never mutated). */
export function dynamicFeeRatioHistory(poolAddress: string): ReadonlyArray<number> {
  const history = ratioHistory.get(poolAddress);
  // Unknown observation slots (NaN) mark a broken fee-death streak; they are
  // not prices, so diagnostics report only the real prints.
  return history === undefined ? [] : history.filter((sample) => Number.isFinite(sample));
}

function rememberRatio(poolAddress: string, ratio: number): ReadonlyArray<number> {
  const prior = ratioHistory.get(poolAddress) ?? [];
  const next = [...prior, ratio].slice(-DYNAMIC_FEE_REGIME_MAX_HISTORY);
  // Refresh recency (Map preserves insertion order) and evict the oldest
  // tracked pool beyond the cap.
  ratioHistory.delete(poolAddress);
  ratioHistory.set(poolAddress, next);
  while (ratioHistory.size > DYNAMIC_FEE_REGIME_MAX_POOLS) {
    const oldest = ratioHistory.keys().next().value;
    if (oldest === undefined) break;
    ratioHistory.delete(oldest);
  }
  return prior;
}

export interface DynamicFeeRegimeConfig {
  readonly enabled: boolean;
  /** Self-percentile burst threshold (default 95). */
  readonly burstPercentile?: number | undefined;
  /** Minimum samples before damping engages (default 8). */
  readonly burstMinHistory?: number | undefined;
  /** Ratio below which an observation counts as fee-dead (default 0.05). */
  readonly feeDeathRatioFloor?: number | undefined;
  /** Consecutive fee-dead observations required (default 3). */
  readonly feeDeathConfirmTicks?: number | undefined;
}

/** Narrow source shape (AppConfig-compatible) for the gate builder. */
export interface DynamicFeeRegimeConfigSource {
  readonly dynamicFeeRegimeEnabled?: boolean | undefined;
  readonly feeBurstPercentile?: number | undefined;
  readonly feeBurstMinHistory?: number | undefined;
  readonly feeDeathRatioFloor?: number | undefined;
  readonly feeDeathConfirmTicks?: number | undefined;
}

/** Resolve AppConfig knobs into one concrete regime config. */
export function dynamicFeeRegimeGateConfig(
  source: DynamicFeeRegimeConfigSource,
): DynamicFeeRegimeConfig {
  return {
    enabled: source.dynamicFeeRegimeEnabled === true,
    burstPercentile: source.feeBurstPercentile ?? FEE_BURST_DEFAULT_PERCENTILE,
    burstMinHistory: source.feeBurstMinHistory ?? FEE_BURST_DEFAULT_MIN_HISTORY,
    feeDeathRatioFloor: source.feeDeathRatioFloor ?? FEE_DEATH_DEFAULT_RATIO_FLOOR,
    feeDeathConfirmTicks: source.feeDeathConfirmTicks ?? FEE_DEATH_DEFAULT_CONFIRM_TICKS,
  };
}

export interface DynamicFeeRegimeVerdict {
  /** This observation's variable/base ratio; null when inputs are unknown. */
  readonly ratio: number | null;
  /** Burst-damped ratio (equals `ratio` unless a burst was detected). */
  readonly dampedRatio: number | null;
  readonly burst: boolean;
  readonly burstDetail: BurstDamperResult | null;
  readonly feeDeath: FeeDeathResult;
  /** ENTER is skipped only when the flag is on and a burst/death was proven. */
  readonly blockEnter: boolean;
  readonly enterBlockReason: string | null;
  /** Held-position fee-yield exit signal (flag on + proven fee death). */
  readonly exitSignal: boolean;
  readonly reason: string;
}

interface ResolvedRegimeConfig {
  readonly burstPercentile: number;
  readonly burstMinHistory: number;
  readonly feeDeathRatioFloor: number;
  readonly feeDeathConfirmTicks: number;
}

export function resolveDynamicFeeRegimeConfig(
  config: DynamicFeeRegimeConfig,
): ResolvedRegimeConfig {
  return {
    burstPercentile: config.burstPercentile ?? FEE_BURST_DEFAULT_PERCENTILE,
    burstMinHistory: config.burstMinHistory ?? FEE_BURST_DEFAULT_MIN_HISTORY,
    feeDeathRatioFloor: config.feeDeathRatioFloor ?? FEE_DEATH_DEFAULT_RATIO_FLOOR,
    feeDeathConfirmTicks: config.feeDeathConfirmTicks ?? FEE_DEATH_DEFAULT_CONFIRM_TICKS,
  };
}

function burstConfig(resolved: ResolvedRegimeConfig): BurstDamperConfig {
  return {
    percentile: resolved.burstPercentile,
    minHistory: resolved.burstMinHistory,
  };
}

function deathConfig(resolved: ResolvedRegimeConfig): FeeDeathConfig {
  return {
    ratioFloor: resolved.feeDeathRatioFloor,
    confirmationTicks: resolved.feeDeathConfirmTicks,
  };
}

const NO_DEATH: FeeDeathResult = {
  feeDeath: false,
  consecutiveTicks: 0,
  reason: "ratio unknown — fee death not assessable",
};

function unknownVerdict(): DynamicFeeRegimeVerdict {
  return {
    ratio: null,
    dampedRatio: null,
    burst: false,
    burstDetail: null,
    feeDeath: NO_DEATH,
    blockEnter: false,
    enterBlockReason: null,
    exitSignal: false,
    reason: "dynamic fee ratio unknown",
  };
}

export interface DynamicFeeRegimeInput {
  readonly config: DynamicFeeRegimeConfig;
  readonly poolAddress: string;
  readonly dynamicFeePct: number | null | undefined;
  readonly baseFeePct: number | null | undefined;
}

function enterBlockReasonFor(input: {
  readonly ratio: number;
  readonly burstDetail: BurstDamperResult;
  readonly feeDeath: FeeDeathResult;
  readonly percentile: number;
}): string | null {
  if (input.feeDeath.feeDeath) return `[fee-death] ${input.feeDeath.reason}`;
  if (!input.burstDetail.burst) return null;
  const threshold = (input.burstDetail.historyPercentile ?? 0).toFixed(3);
  return (
    `[fee-burst] dynamic-fee ratio ${input.ratio.toFixed(3)} above own ` +
    `p${Math.round(input.percentile)} ${threshold} — transient fee spike`
  );
}

function regimeReason(input: {
  readonly ratio: number;
  readonly historyLength: number;
  readonly burstDetail: BurstDamperResult;
  readonly percentile: number;
}): string {
  if (input.burstDetail.historyPercentile === null) {
    return `ratio ${input.ratio.toFixed(3)} (history ${input.historyLength} — damper warming up)`;
  }
  return (
    `ratio ${input.ratio.toFixed(3)} within own p${Math.round(input.percentile)} ` +
    input.burstDetail.historyPercentile.toFixed(3)
  );
}

/**
 * Observe one pool's current print and evaluate the regime.
 *
 * The ratio is inserted AFTER its own burst/fee-death evaluation so a spike is
 * compared to its own past, not to itself (a single print can never both raise
 * and satisfy the p95). Disabled → no observation is recorded and the verdict
 * is inert, so existing behavior is untouched unless opted in.
 */
export function observeDynamicFeeRegime(input: DynamicFeeRegimeInput): DynamicFeeRegimeVerdict {
  if (!input.config.enabled) return unknownVerdict();
  const ratio = computeDynamicFeeVolRatio({
    dynamicFeePct: input.dynamicFeePct,
    baseFeePct: input.baseFeePct,
  });
  if (ratio === null) {
    // Record the unknown slot so a fee-death streak cannot bridge a cycle the
    // engine could not observe (the kernel treats a non-finite sample as a
    // break; unknown is never death).
    rememberRatio(input.poolAddress, Number.NaN);
    return unknownVerdict();
  }
  const history = rememberRatio(input.poolAddress, ratio);
  const resolved = resolveDynamicFeeRegimeConfig(input.config);
  const burstDetail = dampBurstVolRatio(ratio, history, burstConfig(resolved));
  const feeDeath = detectFeeDeath([...history, ratio], deathConfig(resolved));
  const enterBlockReason = enterBlockReasonFor({
    ratio,
    burstDetail,
    feeDeath,
    percentile: resolved.burstPercentile,
  });
  return {
    ratio,
    dampedRatio: burstDetail.dampedRatio,
    burst: burstDetail.burst,
    burstDetail,
    feeDeath,
    blockEnter: enterBlockReason !== null,
    enterBlockReason,
    exitSignal: feeDeath.feeDeath,
    reason:
      enterBlockReason ??
      regimeReason({
        ratio,
        historyLength: history.length,
        burstDetail,
        percentile: resolved.burstPercentile,
      }),
  };
}
