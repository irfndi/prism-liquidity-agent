/**
 * Opt-in support-anchored asymmetric range mode (paper-first).
 *
 * Operator playbook: normal-lane LP ranges usually sit about −50% below the
 * active bin on the lower side with a 50:50 quote/base USD split; at an
 * extreme peak after a significant rally (or when credible support sits far
 * below), widen the lower side up to about −70% so the correction bounce stays
 * inside the range. The upper side stays a modest, configurable band around
 * the active bin.
 *
 * Fail-closed rules:
 * - Unknown TA/history never widens: it uses the configured default lower
 *   band (−50%) and never fabricates a support level.
 * - A broken daily Fib support is not a credible support anchor.
 * - Invalid bin/price/config inputs return null (caller falls back to the
 *   standard risk-capped symmetric range instead of broadcasting a guess).
 * - Every range is aligned to integer bin bounds, keeps the active bin
 *   strictly inside with at least 2 bins on each side (the SDK two-sided
 *   entry-range guard requires an active-bin slippage margin ≥ 1 bin), and
 *   is clamped to the inclusive width cap (single-position on-chain cap and
 *   the rebalance risk cap).
 * - Support-invalidation and timebox exits only fire when enabled, the
 *   persisted support-range metadata parses exactly, and inputs are finite.
 */

import { computeSupertrendState, type TaSignal } from "./ta-signals.js";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "./strategy-service.js";
import { TWO_SIDED_ENTRY_LEG_SPLIT_PCT } from "./entry-sizing.js";

export const SUPPORT_RANGE_DEFAULT_LOWER_PCT = 0.5;
export const SUPPORT_RANGE_EXTENDED_LOWER_PCT = 0.7;
export const SUPPORT_RANGE_DEFAULT_UPPER_PCT = 0.05;
export const SUPPORT_RANGE_DEFAULT_ATH_EXTREME_PROXIMITY = 0.95;
export const SUPPORT_RANGE_DEFAULT_INVALIDATION_STOP_PCT = 0.08;
/** Minimum bins on each side: the SDK entry-range guard needs margin ≥ 1. */
export const SUPPORT_RANGE_MIN_SIDE_BINS = 2;

export type SupportRangeReason =
  | "default"
  | "support"
  | "support-far-below"
  | "support-far-capped"
  | "extended-peak";

export interface SupportRangeConfig {
  readonly defaultLowerPct: number;
  readonly extendedLowerPct: number;
  readonly upperPct: number;
  readonly athExtremeProximity: number;
  /** Inclusive width cap in bins (upper - lower + 1). */
  readonly maxWidthBins: number;
}

export interface SupportRangeTimeframe {
  readonly label: string;
  readonly closes: ReadonlyArray<number>;
  readonly highs?: ReadonlyArray<number> | undefined;
  readonly lows?: ReadonlyArray<number> | undefined;
}

export interface SupportRangeSupport {
  readonly level: number;
  readonly source: string;
  /** Fraction below currentPrice (0..1). */
  readonly dropPct: number;
}

function isRuntimeNumber(value: number | null | undefined): boolean {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function finitePositive(value: number | null | undefined): value is number {
  return isRuntimeNumber(value) && value != null && Number.isFinite(value) && value > 0;
}

function finiteInteger(value: number | null | undefined): value is number {
  return isRuntimeNumber(value) && value != null && Number.isInteger(value);
}

function validFraction(value: number | null | undefined): value is number {
  return (
    isRuntimeNumber(value) && value != null && Number.isFinite(value) && value > 0 && value < 1
  );
}

/** Paper-first lane guard: config load dies outside paper; this is defense in depth. */
export function supportRangeActive(enabled: boolean | undefined, paperTrading: boolean): boolean {
  return enabled === true && paperTrading === true;
}

interface SupportCandidate {
  readonly level: number;
  readonly source: string;
}

function dailySupportCandidate(
  dailySignal: TaSignal | null,
  currentPrice: number,
): SupportCandidate | null {
  if (dailySignal === null || dailySignal.brokenSupport === true) return null;
  const level = dailySignal.supportPrice;
  if (level === null || !finitePositive(level) || level >= currentPrice) return null;
  return { level, source: "daily-fib" };
}

function supertrendSupportCandidates(
  timeframes: ReadonlyArray<SupportRangeTimeframe>,
  currentPrice: number,
): SupportCandidate[] {
  const candidates: SupportCandidate[] = [];
  for (const tf of timeframes) {
    const state = computeSupertrendState(tf.closes, tf.highs, tf.lows);
    if (state === null || state.direction !== "up") continue;
    if (!finitePositive(state.value) || state.value >= currentPrice) continue;
    candidates.push({ level: state.value, source: `supertrend-${tf.label}` });
  }
  return candidates;
}

function nearestSupportCandidate(
  candidates: ReadonlyArray<SupportCandidate>,
): SupportCandidate | null {
  let best: SupportCandidate | null = null;
  for (const candidate of candidates) {
    if (best === null || candidate.level > best.level) best = candidate;
  }
  return best;
}

/**
 * Select the nearest credible support below current price from daily Fib
 * support plus optional up-direction Supertrend lines. Null on unknown/junk
 * history, broken daily support, or when no level sits strictly below price.
 */
export function selectNearestCredibleSupport(input: {
  readonly currentPrice: number;
  readonly dailySignal: TaSignal | null;
  readonly timeframes?: ReadonlyArray<SupportRangeTimeframe> | undefined;
}): SupportRangeSupport | null {
  const { currentPrice, dailySignal } = input;
  if (!finitePositive(currentPrice)) return null;
  if (dailySignal?.brokenSupport === true) return null;
  const candidates: SupportCandidate[] = [];
  const daily = dailySupportCandidate(dailySignal, currentPrice);
  if (daily !== null) candidates.push(daily);
  candidates.push(...supertrendSupportCandidates(input.timeframes ?? [], currentPrice));
  const best = nearestSupportCandidate(candidates);
  if (best === null) return null;
  const dropPct = 1 - best.level / currentPrice;
  if (!(dropPct > 0 && dropPct < 1) || !Number.isFinite(dropPct)) return null;
  return { level: best.level, source: best.source, dropPct };
}

/**
 * TA "extreme peak/extreme rally" predicate: exhaustion top, price above the
 * upper Bollinger band (%B ≥ 1), or near-ATH proximity at/above threshold.
 * Null/unknown signals return false so they never widen the range.
 */
export function isSupportRangeExtendedPeak(
  signal: TaSignal | null,
  athExtremeProximity: number,
): boolean {
  if (signal === null) return false;
  if (signal.extendedTop === true) return true;
  if (Number.isFinite(signal.percentB) && signal.percentB >= 1) return true;
  if (signal.athProximity == null || !Number.isFinite(signal.athProximity)) return false;
  return Number.isFinite(athExtremeProximity) && signal.athProximity >= athExtremeProximity;
}

export interface SupportRangeTargetDecision {
  readonly targetLowerPct: number;
  readonly reason: SupportRangeReason;
  readonly widened: boolean;
  readonly extendedPeak: boolean;
  readonly support: SupportRangeSupport | null;
}

function targetConfigValid(defaultLowerPct: number, extendedLowerPct: number): boolean {
  if (!validFraction(defaultLowerPct) || !validFraction(extendedLowerPct)) return false;
  return extendedLowerPct >= defaultLowerPct;
}

function validSupportBelowPrice(
  support: { readonly level: number; readonly source?: string | undefined } | null,
  currentPrice: number,
): SupportRangeSupport | null {
  if (support === null || !finitePositive(support.level)) return null;
  if (!finitePositive(currentPrice) || support.level >= currentPrice) return null;
  const dropPct = 1 - support.level / currentPrice;
  if (!(dropPct > 0 && dropPct < 1)) return null;
  return { level: support.level, source: support.source ?? "support", dropPct };
}

function targetFromSupport(
  support: SupportRangeSupport,
  defaultLowerPct: number,
  extendedLowerPct: number,
): Omit<SupportRangeTargetDecision, "extendedPeak" | "support"> {
  if (support.dropPct > extendedLowerPct) {
    return {
      targetLowerPct: extendedLowerPct,
      reason: "support-far-capped",
      widened: extendedLowerPct > defaultLowerPct,
    };
  }
  if (support.dropPct < defaultLowerPct) {
    return { targetLowerPct: support.dropPct, reason: "support", widened: false };
  }
  return {
    targetLowerPct: support.dropPct,
    reason: "support-far-below",
    // At the exact default-band boundary the reason is far-below while the
    // band is not widened beyond the default.
    widened: support.dropPct > defaultLowerPct,
  };
}

/**
 * Resolve the target lower-band fraction. Order: unknown defaults, credible
 * support location, support beyond the default band (widen up to extended),
 * and an extreme-peak TA signal (widen to the extended band).
 */
export function resolveSupportRangeTarget(input: {
  readonly currentPrice: number;
  readonly support: { readonly level: number; readonly source?: string | undefined } | null;
  readonly taSignal: TaSignal | null;
  readonly config: Pick<
    SupportRangeConfig,
    "defaultLowerPct" | "extendedLowerPct" | "athExtremeProximity"
  >;
}): SupportRangeTargetDecision | null {
  const { defaultLowerPct, extendedLowerPct, athExtremeProximity } = input.config;
  if (!targetConfigValid(defaultLowerPct, extendedLowerPct)) return null;
  if (!finitePositive(input.currentPrice)) return null;
  const support = validSupportBelowPrice(input.support, input.currentPrice);
  const extendedPeak = isSupportRangeExtendedPeak(input.taSignal, athExtremeProximity);
  if (extendedPeak) {
    return {
      targetLowerPct: extendedLowerPct,
      reason: "extended-peak",
      widened: extendedLowerPct > defaultLowerPct,
      extendedPeak: true,
      support,
    };
  }
  if (support === null) {
    return {
      targetLowerPct: defaultLowerPct,
      reason: "default",
      widened: false,
      extendedPeak: false,
      support: null,
    };
  }
  const fromSupport = targetFromSupport(support, defaultLowerPct, extendedLowerPct);
  return { ...fromSupport, extendedPeak: false, support };
}

export interface SupportRangePlan {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly lowerBins: number;
  readonly upperBins: number;
  readonly widthBins: number;
  readonly targetLowerPct: number;
  readonly actualLowerDropPct: number;
  readonly actualUpperRisePct: number;
  readonly supportLevel: number | null;
  readonly supportSource: string | null;
  readonly widened: boolean;
  readonly extendedPeak: boolean;
  readonly widthClamped: boolean;
  readonly reason: SupportRangeReason;
  readonly allocation: { readonly basePct: number; readonly quotePct: number };
}

export interface SupportRangePlanInput {
  readonly activeBinId: number;
  readonly binStep: number;
  readonly currentPrice: number;
  readonly support: { readonly level: number; readonly source?: string | undefined } | null;
  readonly taSignal: TaSignal | null;
  readonly config: SupportRangeConfig;
}

/** Inclusive width invariant mirrored by Lean `support_range_width_ok`. */
export function supportRangeWidthOk(
  lowerBins: number,
  upperBins: number,
  maxWidthBins: number,
): boolean {
  if (!finiteInteger(lowerBins) || !finiteInteger(upperBins) || !finiteInteger(maxWidthBins)) {
    return false;
  }
  return (
    lowerBins >= SUPPORT_RANGE_MIN_SIDE_BINS &&
    upperBins >= SUPPORT_RANGE_MIN_SIDE_BINS &&
    lowerBins + upperBins + 1 <= maxWidthBins
  );
}

interface SupportRangeWidthClamp {
  readonly lowerBins: number;
  readonly upperBins: number;
  readonly clamped: boolean;
}

function shrinkWidthToCap(
  lowerBinsRaw: number,
  upperBinsRaw: number,
  maxWidthBins: number,
): SupportRangeWidthClamp {
  const lowerBins = Math.max(SUPPORT_RANGE_MIN_SIDE_BINS, lowerBinsRaw);
  const upperBins = Math.max(SUPPORT_RANGE_MIN_SIDE_BINS, upperBinsRaw);
  if (lowerBins + upperBins + 1 <= maxWidthBins) {
    return { lowerBins, upperBins, clamped: false };
  }
  const maxUpperKeepingLower = maxWidthBins - lowerBins - 1;
  if (maxUpperKeepingLower >= SUPPORT_RANGE_MIN_SIDE_BINS) {
    return {
      lowerBins,
      upperBins: Math.min(upperBins, maxUpperKeepingLower),
      clamped: true,
    };
  }
  const cappedUpper = SUPPORT_RANGE_MIN_SIDE_BINS;
  return {
    lowerBins: Math.min(lowerBins, maxWidthBins - cappedUpper - 1),
    upperBins: cappedUpper,
    clamped: true,
  };
}

interface RawBinWidths {
  readonly lowerBins: number;
  readonly upperBins: number;
  readonly step: number;
}

function rawBinWidths(
  targetLowerPct: number,
  upperPct: number,
  binStep: number,
): RawBinWidths | null {
  const step = 1 + binStep / 10_000;
  if (!(step > 1) || !Number.isFinite(step)) return null;
  const logStep = Math.log(step);
  const lower = Math.ceil(-Math.log(1 - targetLowerPct) / logStep);
  const upper = upperPct > 0 ? Math.ceil(Math.log(1 + upperPct) / logStep) : 0;
  if (!Number.isFinite(lower) || lower < 1 || !Number.isFinite(upper) || upper < 0) {
    return null;
  }
  return { lowerBins: lower, upperBins: upper, step };
}

function planConfigValid(config: SupportRangeConfig): number | null {
  if (!Number.isFinite(config.upperPct) || config.upperPct < 0 || config.upperPct > 0.5) {
    return null;
  }
  if (!Number.isFinite(config.maxWidthBins)) return null;
  const maxWidthBins = Math.floor(config.maxWidthBins);
  return maxWidthBins < SUPPORT_RANGE_MIN_SIDE_BINS * 2 + 1 ? null : maxWidthBins;
}

function planInputsValid(input: SupportRangePlanInput): boolean {
  if (!finiteInteger(input.activeBinId)) return false;
  if (!finitePositive(input.binStep) || input.binStep > 10_000) return false;
  return finitePositive(input.currentPrice);
}

function buildSupportRangePlan(args: {
  readonly activeBinId: number;
  readonly width: SupportRangeWidthClamp;
  readonly step: number;
  readonly target: SupportRangeTargetDecision;
}): SupportRangePlan | null {
  const { activeBinId, width, step, target } = args;
  if (!supportRangeWidthOk(width.lowerBins, width.upperBins, Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  const lowerBinId = activeBinId - width.lowerBins;
  const upperBinId = activeBinId + width.upperBins;
  if (!Number.isSafeInteger(lowerBinId) || !Number.isSafeInteger(upperBinId)) return null;
  const actualLowerDropPct = 1 - Math.pow(step, -width.lowerBins);
  const actualUpperRisePct = Math.pow(step, width.upperBins) - 1;
  if (
    !Number.isFinite(actualLowerDropPct) ||
    !Number.isFinite(actualUpperRisePct) ||
    actualLowerDropPct <= 0 ||
    actualUpperRisePct <= 0
  ) {
    return null;
  }
  const support = target.support;
  return {
    lowerBinId,
    upperBinId,
    lowerBins: width.lowerBins,
    upperBins: width.upperBins,
    widthBins: upperBinId - lowerBinId + 1,
    targetLowerPct: target.targetLowerPct,
    actualLowerDropPct,
    actualUpperRisePct,
    supportLevel: support === null ? null : support.level,
    supportSource: support === null ? null : support.source,
    widened: target.widened,
    extendedPeak: target.extendedPeak,
    widthClamped: width.clamped,
    reason: target.reason,
    allocation: {
      basePct: TWO_SIDED_ENTRY_LEG_SPLIT_PCT,
      quotePct: 1 - TWO_SIDED_ENTRY_LEG_SPLIT_PCT,
    },
  };
}

/**
 * Resolve the support-anchored asymmetric bin range. Null when any input or
 * config is unusable or the width cap cannot hold a valid two-sided range.
 */
export function resolveSupportRangePlan(input: SupportRangePlanInput): SupportRangePlan | null {
  if (!planInputsValid(input)) return null;
  const maxWidthBins = planConfigValid(input.config);
  if (maxWidthBins === null) return null;
  const target = resolveSupportRangeTarget({
    currentPrice: input.currentPrice,
    support: input.support,
    taSignal: input.taSignal,
    config: input.config,
  });
  if (target === null) return null;
  const rawBins = rawBinWidths(target.targetLowerPct, input.config.upperPct, input.binStep);
  if (rawBins === null) return null;
  const width = shrinkWidthToCap(rawBins.lowerBins, rawBins.upperBins, maxWidthBins);
  if (!supportRangeWidthOk(width.lowerBins, width.upperBins, maxWidthBins)) return null;
  return buildSupportRangePlan({
    activeBinId: input.activeBinId,
    width,
    step: rawBins.step,
    target,
  });
}

/** Inclusive width cap from the venue single-position cap + risk cap. */
export function supportRangeMaxWidthBins(maxRebalanceRangeBins: number | undefined): number {
  const riskMax = Number.isFinite(maxRebalanceRangeBins) ? (maxRebalanceRangeBins ?? 0) : 0;
  return Math.min(MAX_SINGLE_POSITION_WIDTH_BINS, Math.max(0, Math.floor(riskMax) + 1));
}

/** Persisted support-range entry metadata (for support-invalidation/timebox). */
export interface SupportRangeEntryMeta {
  readonly entryPriceUsd: number;
  readonly targetLowerPct: number;
  readonly actualLowerDropPct: number;
  readonly actualUpperRisePct: number;
  readonly supportLevel: number | null;
  readonly supportSource: string | null;
  readonly widened: boolean;
  readonly extendedPeak: boolean;
  readonly widthClamped: boolean;
  readonly widthBins: number;
  readonly reason: SupportRangeReason;
  readonly allocation: { readonly basePct: number; readonly quotePct: number };
  readonly recordedAtMs: number;
}

export function buildSupportRangeEntryMeta(
  plan: SupportRangePlan,
  entryPriceUsd: number,
  recordedAtMs = Date.now(),
): SupportRangeEntryMeta {
  return {
    entryPriceUsd,
    targetLowerPct: plan.targetLowerPct,
    actualLowerDropPct: plan.actualLowerDropPct,
    actualUpperRisePct: plan.actualUpperRisePct,
    supportLevel: plan.supportLevel,
    supportSource: plan.supportSource,
    widened: plan.widened,
    extendedPeak: plan.extendedPeak,
    widthClamped: plan.widthClamped,
    widthBins: plan.widthBins,
    reason: plan.reason,
    allocation: { ...plan.allocation },
    recordedAtMs,
  };
}

export function supportRangeMetaKey(positionId: string): string {
  return `support_range:${positionId}`;
}

export function serializeSupportRangeEntryMeta(meta: SupportRangeEntryMeta): string {
  return JSON.stringify(meta);
}

const SUPPORT_RANGE_REASONS: ReadonlySet<string> = new Set([
  "default",
  "support",
  "support-far-below",
  "support-far-capped",
  "extended-peak",
]);

function runtimeString(value: string | null | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function runtimeBoolean(value: boolean | undefined): value is boolean {
  return value === true || value === false;
}

interface RawSupportRangeAllocation {
  readonly basePct?: number;
  readonly quotePct?: number;
}

interface RawSupportRangeEntryMeta {
  readonly entryPriceUsd?: number;
  readonly targetLowerPct?: number;
  readonly actualLowerDropPct?: number;
  readonly actualUpperRisePct?: number;
  readonly supportLevel?: number | null;
  readonly supportSource?: string | null;
  readonly widened?: boolean;
  readonly extendedPeak?: boolean;
  readonly widthClamped?: boolean;
  readonly widthBins?: number;
  readonly reason?: string;
  readonly allocation?: RawSupportRangeAllocation | null;
  readonly recordedAtMs?: number;
}

interface ParsedMetaCore {
  readonly entryPriceUsd: number;
  readonly targetLowerPct: number;
  readonly actualLowerDropPct: number;
  readonly actualUpperRisePct: number;
  readonly widthBins: number;
  readonly recordedAtMs: number;
}

function parseMetaCore(record: RawSupportRangeEntryMeta): ParsedMetaCore | null {
  const { entryPriceUsd, targetLowerPct, actualLowerDropPct, actualUpperRisePct } = record;
  const { widthBins, recordedAtMs } = record;
  if (!finitePositive(entryPriceUsd)) return null;
  if (!validFraction(targetLowerPct)) return null;
  if (!validFraction(actualLowerDropPct)) return null;
  // Upper price rise can exceed 100% on coarse binStep pools (e.g. binStep
  // 5000 with the 2-bin minimum margin → 1.25); require finite positive only.
  if (!finitePositive(actualUpperRisePct)) return null;
  if (!finiteInteger(widthBins) || widthBins < SUPPORT_RANGE_MIN_SIDE_BINS * 2 + 1) return null;
  if (!finitePositive(recordedAtMs)) return null;
  return {
    entryPriceUsd,
    targetLowerPct,
    actualLowerDropPct,
    actualUpperRisePct,
    widthBins,
    recordedAtMs,
  };
}

function parseMetaSupportLevel(raw: RawSupportRangeEntryMeta): number | null | undefined {
  if (raw.supportLevel === null) return null;
  return finitePositive(raw.supportLevel) ? raw.supportLevel : undefined;
}

function parseMetaSupportSource(raw: RawSupportRangeEntryMeta): string | null | undefined {
  if (raw.supportSource === null) return null;
  return runtimeString(raw.supportSource) ? raw.supportSource : undefined;
}

function parseMetaReason(raw: string | undefined): SupportRangeReason | null {
  if (!runtimeString(raw) || !SUPPORT_RANGE_REASONS.has(raw)) return null;
  // SAFETY: the closed SUPPORT_RANGE_REASONS membership check above narrows raw to the union.
  return raw as SupportRangeReason;
}

function parseMetaAllocation(
  raw: RawSupportRangeAllocation | null | undefined,
): { readonly basePct: number; readonly quotePct: number } | null {
  if (raw == null) return null;
  const basePct = raw.basePct;
  const quotePct = raw.quotePct;
  if (!validFraction(basePct) || !validFraction(quotePct)) return null;
  if (Math.abs(basePct + quotePct - 1) > 1e-6) return null;
  return { basePct, quotePct };
}

function parseMetaRecord(raw: string | null): RawSupportRangeEntryMeta | null {
  if (raw === null || raw.trim().length === 0) return null;
  try {
    // SAFETY: metadata is written by serializeSupportRangeEntryMeta; every field is runtime-validated below before use.
    const record = JSON.parse(raw) as RawSupportRangeEntryMeta;
    if (record === null || Object.prototype.toString.call(record) !== "[object Object]") {
      return null;
    }
    return record;
  } catch {
    return null;
  }
}

interface ParsedMetaSupport {
  readonly supportLevel: number | null;
  readonly supportSource: string | null;
}

function parseMetaSupport(record: RawSupportRangeEntryMeta): ParsedMetaSupport | null {
  const supportLevel = parseMetaSupportLevel(record);
  const supportSource = parseMetaSupportSource(record);
  if (supportLevel === undefined || supportSource === undefined) return null;
  return { supportLevel, supportSource };
}

interface ParsedMetaFlags {
  readonly widened: boolean;
  readonly extendedPeak: boolean;
  readonly widthClamped: boolean;
}

function parseMetaFlags(record: RawSupportRangeEntryMeta): ParsedMetaFlags | null {
  const { widened, extendedPeak, widthClamped } = record;
  if (!runtimeBoolean(widened)) return null;
  if (!runtimeBoolean(extendedPeak)) return null;
  if (!runtimeBoolean(widthClamped)) return null;
  return { widened, extendedPeak, widthClamped };
}

/** Parse persisted support-range metadata fail-closed (null on any malformed field). */
export function parseSupportRangeEntryMeta(raw: string | null): SupportRangeEntryMeta | null {
  const record = parseMetaRecord(raw);
  if (record === null) return null;
  const core = parseMetaCore(record);
  if (core === null) return null;
  const support = parseMetaSupport(record);
  if (support === null) return null;
  const reason = parseMetaReason(record.reason);
  if (reason === null) return null;
  const allocation = parseMetaAllocation(record.allocation);
  if (allocation === null) return null;
  const flags = parseMetaFlags(record);
  if (flags === null) return null;
  return { ...core, ...support, ...flags, reason, allocation };
}

export interface SupportRangeLifecycleFacts {
  readonly enabled: boolean;
  readonly meta: SupportRangeEntryMeta | null;
  readonly positionTimestampMs: number;
  readonly currentPrice: number;
  readonly nowMs: number;
  readonly invalidationStopPct: number;
  readonly maxHoldMs: number;
}

export type SupportRangeExitReason = "support-invalidated" | "timebox";

export interface SupportRangeLifecycleVerdict {
  readonly exit: boolean;
  readonly reason: SupportRangeExitReason | null;
  readonly reasoning: string | null;
}

const NO_SUPPORT_RANGE_EXIT: SupportRangeLifecycleVerdict = {
  exit: false,
  reason: null,
  reasoning: null,
};

function lifecycleInputsValid(facts: SupportRangeLifecycleFacts): boolean {
  if (!finitePositive(facts.positionTimestampMs)) return false;
  return finitePositive(facts.nowMs);
}

function supportInvalidated(
  meta: SupportRangeEntryMeta,
  currentPrice: number,
  invalidationStopPct: number,
): boolean {
  // Invalidation is mark-dependent: unknown/non-positive price never fires
  // it (timebox below is age-based and still evaluates independently).
  if (!finitePositive(currentPrice)) return false;
  if (meta.supportLevel === null || !finitePositive(meta.supportLevel)) return false;
  if (!finitePositive(invalidationStopPct) || invalidationStopPct >= 1) return false;
  return currentPrice < meta.supportLevel * (1 - invalidationStopPct);
}

function invalidationVerdict(
  facts: SupportRangeLifecycleFacts,
  meta: SupportRangeEntryMeta,
): SupportRangeLifecycleVerdict {
  if (!supportInvalidated(meta, facts.currentPrice, facts.invalidationStopPct)) {
    return NO_SUPPORT_RANGE_EXIT;
  }
  const level = meta.supportLevel ?? 0;
  const shortfallPct = (1 - facts.currentPrice / level) * 100;
  return {
    exit: true,
    reason: "support-invalidated",
    reasoning: `[support-range-invalidation] price ${facts.currentPrice.toFixed(6)} fell ${shortfallPct.toFixed(1)}% below anchored ${meta.supportSource ?? "support"} ${level.toFixed(6)} (> ${(facts.invalidationStopPct * 100).toFixed(1)}% stop) — support thesis invalidated`,
  };
}

function timeboxVerdict(facts: SupportRangeLifecycleFacts): SupportRangeLifecycleVerdict {
  if (!Number.isFinite(facts.maxHoldMs) || facts.maxHoldMs <= 0) return NO_SUPPORT_RANGE_EXIT;
  const ageMs = facts.nowMs - facts.positionTimestampMs;
  if (ageMs < facts.maxHoldMs) return NO_SUPPORT_RANGE_EXIT;
  return {
    exit: true,
    reason: "timebox",
    reasoning: `[support-range-timebox] held ${(ageMs / 3_600_000).toFixed(1)}h >= ${(facts.maxHoldMs / 3_600_000).toFixed(1)}h paper A/B timebox — closing to compare cohorts`,
  };
}

/**
 * Deterministic support-invalidation / timebox lifecycle for a position
 * opened by the support-range lane. Uses ONLY persisted entry metadata (the
 * support anchored at entry), never re-derives support from current TA.
 */
export function evaluateSupportRangeLifecycleExit(
  facts: SupportRangeLifecycleFacts,
): SupportRangeLifecycleVerdict {
  if (!facts.enabled || facts.meta === null) return NO_SUPPORT_RANGE_EXIT;
  if (!lifecycleInputsValid(facts)) return NO_SUPPORT_RANGE_EXIT;
  const invalidation = invalidationVerdict(facts, facts.meta);
  if (invalidation.exit) return invalidation;
  return timeboxVerdict(facts);
}

/**
 * Fail-closed decision-bounds check for dispatch: only accept an explicit
 * support-range bound when it is integer, keeps the active bin strictly
 * inside with the SDK-required margin and respects the venue width cap.
 */
export function supportRangeBoundsUsable(
  plan: Pick<SupportRangePlan, "lowerBinId" | "upperBinId"> | null | undefined,
  activeBinId: number,
  maxWidthBins = MAX_SINGLE_POSITION_WIDTH_BINS,
): plan is Pick<SupportRangePlan, "lowerBinId" | "upperBinId"> {
  if (plan == null) return false;
  if (!finiteInteger(plan.lowerBinId) || !finiteInteger(plan.upperBinId)) return false;
  if (!finiteInteger(activeBinId)) return false;
  if (plan.lowerBinId > activeBinId - SUPPORT_RANGE_MIN_SIDE_BINS) return false;
  if (plan.upperBinId < activeBinId + SUPPORT_RANGE_MIN_SIDE_BINS) return false;
  const maxWidth = Math.floor(maxWidthBins);
  if (!Number.isFinite(maxWidth) || maxWidth < SUPPORT_RANGE_MIN_SIDE_BINS * 2 + 1) return false;
  return plan.upperBinId - plan.lowerBinId + 1 <= maxWidth;
}
