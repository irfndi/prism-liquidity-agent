/**
 * Internal pool-level momentum ("Degen-style") score diagnostic.
 *
 * Fabriq publishes a proprietary Degen Score over recent trading activity,
 * recent LP activity, fees paid to LPs, and liquidity; its exact curves are
 * not public. This module builds Prism's own heuristic aligned to those
 * documented INPUTS from certified data already fetched (Meteora Data API
 * universe/detail payloads + pool snapshots the caller already holds). It is
 * not an official Fabriq score, makes no extra RPC/HTTP calls, and is
 * diagnostic only: nothing here gates ENTER/EXIT, sizing, or System One.
 *
 * Honesty contract (mirrors `engine/lp-score.ts`):
 * - A component scores ONLY from data the caller actually supplies; absent
 *   data reports `known: false` and the component is renormalized out of the
 *   weighted average instead of being fabricated as 0 or 50.
 * - Fees score only when MEASURED (Data API). Modeled secondary/heuristic
 *   fees never enter the LP-fee component (same certified-data rule as the
 *   fee/IL and paper-accrual consumers).
 * - LP fees prefer fees-minus-protocol-fees per window when both windows are
 *   plumbed; gross fees are used only with `lpFeesSource` saying so.
 * - Tx/unique-trader counts score only when the caller supplies them (no
 *   fetch here); otherwise the known flag is false.
 * - Anti-wash / anti-thin penalties are integer basis-point tiers (worst tier
 *   wins) so the final clamp has a Lean twin (`pool_score_penalty_bps` /
 *   `pool_score_final` in `native/lean/PrismFormal/Kernels.lean`). The fee-rate
 *   tier reuses the #710 configured ceiling
 *   `max(2%, baseFeePct + dynamicFeePct + 1pp)`, so a legitimate
 *   binStep-100 high-fee pool (SOLC/SOL style) is not penalized for its
 *   configured fee rate.
 */
import type { DiscoveredPool } from "./contracts/adapter-types.js";
import {
  evaluatePoolScoreKernel,
  evaluatePoolScoreKernelBatch,
  type PoolScoreKernelDeps,
  type PoolScoreKernelInput,
  type PoolScoreKernelVerdict,
} from "./blood-pool-score-kernels.js";
import { feeMomentumFactor } from "./fee-capture.js";

const POOL_SCORE_MODEL_VERSION = "prism-pool-score-v1";
const POOL_SCORE_NOTE =
  "Internal Prism diagnostic aligned to Fabriq's documented Degen inputs (trading activity, " +
  "LP activity, LP fees, liquidity). Not an official Fabriq score; curves are heuristic. " +
  "Certified data only: unknown components are renormalized out, never fabricated. " +
  "Diagnostic only — no ENTER/EXIT, sizing, or System One authority; calibrate against " +
  "forward fee capture / markout / realized PnL before any gating use.";

export type PoolScoreWindow = "30m" | "1h" | "2h" | "4h" | "12h" | "24h";

const WINDOW_ORDER: ReadonlyArray<PoolScoreWindow> = ["30m", "1h", "2h", "4h", "12h", "24h"];
const WINDOW_MINUTES: Readonly<Record<PoolScoreWindow, number>> = {
  "30m": 30,
  "1h": 60,
  "2h": 120,
  "4h": 240,
  "12h": 720,
  "24h": 1440,
};
/** Annualize one window's percent-per-window ratio to a daily percent. */
const WINDOW_DAY_FACTORS: Readonly<Record<PoolScoreWindow, number>> = {
  "30m": 48,
  "1h": 24,
  "2h": 12,
  "4h": 6,
  "12h": 2,
  "24h": 1,
};

const WEIGHTS = {
  tradingActivity: 0.3,
  lpActivity: 0.2,
  lpFees: 0.3,
  liquidity: 0.2,
} as const;

/** Minimum snapshot span before an LP-activity trend reads as known (15m). */
const LP_ACTIVITY_MIN_SPAN_MS = 15 * 60_000;
/** Daily-turnover saturation reference: 150% daily turnover scores ~63. */
const TURNOVER_REFERENCE = 1.5;
/** Stable daily LP-fee yield saturation reference, percent of TVL per day. */
const LP_FEE_DAILY_PCT_REFERENCE = 0.5;
const PENALTY_NONE_BPS = 10_000;

export interface PoolScoreSnapshot {
  readonly timestampMs: number;
  readonly tvlUsd: number;
  readonly currentPriceUsd?: number | null | undefined;
  readonly binUtilization?: number | null | undefined;
}

export interface PoolScoreInput {
  readonly poolAddress?: string | null | undefined;
  readonly tvlUsd?: number | null | undefined;
  /** Reserve depth (USD) used only when TVL is unknown/non-positive. */
  readonly reserveUsd?: number | null | undefined;
  readonly volume24hUsd?: number | null | undefined;
  readonly fees24hUsd?: number | null | undefined;
  /** Stats provenance; fees count as measured only for "datapi" (or the explicit flag). */
  readonly statsSource?: string | null | undefined;
  /** Explicit measured-fee adjudication; overrides `statsSource` when present. */
  readonly feesMeasured?: boolean | undefined;
  /** Volume USD per rolling window (Data API `volume` map), when plumbed. */
  readonly volumeWindowsUsd?: Readonly<Partial<Record<PoolScoreWindow, number>>> | null | undefined;
  /** Gross fee/TVL ratios, percent per window (Data API `fee_tvl_ratio` map). */
  readonly feeYieldWindowsPct?:
    | Readonly<Partial<Record<PoolScoreWindow, number>>>
    | null
    | undefined;
  /** Gross fee USD per rolling window, when plumbed (for protocol subtraction). */
  readonly feeWindowsUsd?: Readonly<Partial<Record<PoolScoreWindow, number>>> | null | undefined;
  /** Protocol-fee USD per rolling window, when plumbed (Data API `protocol_fees`). */
  readonly protocolFeeWindowsUsd?:
    | Readonly<Partial<Record<PoolScoreWindow, number>>>
    | null
    | undefined;
  readonly baseFeePct?: number | null | undefined;
  readonly dynamicFeePct?: number | null | undefined;
  /** Bin utilization in [0, 1]; counts as known only when finite in range and not ruled unknown. */
  readonly binUtilization?: number | null | undefined;
  readonly binUtilizationKnown?: boolean | undefined;
  readonly createdAtMs?: number | null | undefined;
  /** Explicit clock for age computation; the module never reads the wall clock. */
  readonly nowMs?: number | null | undefined;
  /** Caller-held pool snapshots, oldest-to-newest or any order (sorted here). */
  readonly snapshots?: ReadonlyArray<PoolScoreSnapshot> | null | undefined;
  /** Recent trade counts, only when the caller already holds them; never fetched here. */
  readonly recentTxCount?: number | null | undefined;
  readonly recentUniqueTraders?: number | null | undefined;
}

export interface PoolScoreComponents {
  readonly tradingActivity: number | null;
  readonly lpActivity: number | null;
  readonly lpFees: number | null;
  readonly liquidity: number | null;
}

export interface PoolScoreKnown {
  readonly tradingActivity: boolean;
  readonly lpActivity: boolean;
  readonly lpFees: boolean;
  readonly liquidity: boolean;
  readonly protocolFees: boolean;
  readonly binUtilization: boolean;
  readonly txCounts: boolean;
  readonly age: boolean;
  readonly snapshotHistory: boolean;
}

export type PoolScoreLpFeesSource = "fees-minus-protocol" | "gross-fees-protocol-unknown";

export interface PoolScoreMetrics {
  readonly depthUsd: number | null;
  readonly turnover24h: number | null;
  readonly recentDailyTurnover: number | null;
  readonly turnoverAcceleration: number | null;
  readonly ageHours: number | null;
  readonly lpFeeDailyPctStable: number | null;
  readonly lpFeeDailyPctMin: number | null;
  readonly lpFeeDailyPctHarmonic: number | null;
  readonly lpFeesSource: PoolScoreLpFeesSource | null;
  readonly feeMomentumFactor: number | null;
  readonly feeRateBps: number | null;
  readonly feeRateCeilingBps: number | null;
  readonly snapshotCount: number;
  readonly snapshotSpanMs: number | null;
  /** Price-deflated TVL trend over the snapshot span, percent; null when unknown. */
  readonly snapshotTvlChangePct: number | null;
  readonly snapshotPriceAdjusted: boolean;
}

export interface PoolScoreResult {
  readonly modelVersion: typeof POOL_SCORE_MODEL_VERSION;
  readonly official: false;
  readonly note: string;
  readonly poolAddress: string | null;
  readonly status: "ready" | "provisional" | "insufficient_data";
  readonly score: number | null;
  readonly components: PoolScoreComponents;
  readonly known: PoolScoreKnown;
  /** Share of total component weight that was known, in [0, 1] (renormalized out when < 1). */
  readonly knownWeight: number;
  readonly penalties: ReadonlyArray<string>;
  readonly penaltyBps: number;
  readonly metrics: PoolScoreMetrics;
  readonly windowsUsed: {
    readonly fee: ReadonlyArray<PoolScoreWindow>;
    readonly volume: ReadonlyArray<PoolScoreWindow>;
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  const resolved = finiteOrNull(value);
  return resolved !== null && resolved >= 0 ? resolved : null;
}

function finitePositiveOrNull(value: number | null | undefined): number | null {
  const resolved = finiteOrNull(value);
  return resolved !== null && resolved > 0 ? resolved : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function round4(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function saturating(value: number, reference: number): number {
  return 100 * (1 - Math.exp(-Math.max(value, 0) / reference));
}

function validBinUtilization(input: PoolScoreInput): number | null {
  if (input.binUtilizationKnown === false) return null;
  const value = finiteOrNull(input.binUtilization);
  return value !== null && value >= 0 && value <= 1 ? value : null;
}

function windowValue(
  windows: Readonly<Partial<Record<PoolScoreWindow, number>>> | null | undefined,
  label: PoolScoreWindow,
): number | null {
  return windows == null ? null : finiteNonNegativeOrNull(windows[label]);
}

function presentWindows(
  windows: Readonly<Partial<Record<PoolScoreWindow, number>>> | null | undefined,
): ReadonlyArray<PoolScoreWindow> {
  return WINDOW_ORDER.filter((label) => windowValue(windows, label) !== null);
}

// ─── Component 1: recent trading activity ────────────────────────────────────

interface TradingActivity {
  readonly score: number | null;
  readonly turnover24h: number | null;
  readonly recentDailyTurnover: number | null;
  readonly acceleration: number | null;
  readonly txKnown: boolean;
}

function dailyTurnover(
  windows: PoolScoreInput["volumeWindowsUsd"],
  label: PoolScoreWindow,
  tvlUsd: number,
): number | null {
  const volume = windowValue(windows, label);
  if (volume === null) return null;
  const daily = (volume * 1440) / WINDOW_MINUTES[label];
  return Number.isFinite(daily) ? daily / tvlUsd : null;
}

interface WeightedPart {
  readonly score: number;
  readonly weight: number;
}

function weightedAverage(parts: ReadonlyArray<WeightedPart>): number | null {
  if (parts.length === 0) return null;
  const weightSum = parts.reduce((sum, part) => sum + part.weight, 0);
  if (!(weightSum > 0)) return null;
  return parts.reduce((sum, part) => sum + part.score * part.weight, 0) / weightSum;
}

function pushPart(parts: WeightedPart[], score: number | null, weight: number): void {
  if (score !== null) parts.push({ score, weight });
}

function turnover24hOf(input: PoolScoreInput, tvlUsd: number): number | null {
  const fromWindow = dailyTurnover(input.volumeWindowsUsd, "24h", tvlUsd);
  if (fromWindow !== null) return fromWindow;
  const volume24h = finiteNonNegativeOrNull(input.volume24hUsd);
  return volume24h === null ? null : volume24h / tvlUsd;
}

function accelerationOf(
  input: PoolScoreInput,
  tvlUsd: number,
  turnover24h: number | null,
  recentDailyTurnover: number | null,
): number | null {
  if (recentDailyTurnover === null) return null;
  const baseline =
    dailyTurnover(input.volumeWindowsUsd, "24h", tvlUsd) ??
    dailyTurnover(input.volumeWindowsUsd, "12h", tvlUsd) ??
    turnover24h;
  if (baseline === null || !(baseline > 0)) return null;
  const ratio = recentDailyTurnover / baseline;
  return Number.isFinite(ratio) ? ratio : null;
}

interface TxSubscore {
  readonly score: number | null;
  readonly known: boolean;
}

function txSubscoreOf(input: PoolScoreInput): TxSubscore {
  const scores: number[] = [];
  const txCount = finiteNonNegativeOrNull(input.recentTxCount);
  const uniques = finiteNonNegativeOrNull(input.recentUniqueTraders);
  if (txCount !== null) scores.push(saturating(txCount, 500));
  if (uniques !== null) scores.push(saturating(uniques, 100));
  if (scores.length === 0) return { score: null, known: false };
  return { score: scores.reduce((sum, value) => sum + value, 0) / scores.length, known: true };
}

function tradingActivity(input: PoolScoreInput, tvlUsd: number | null): TradingActivity {
  const tx = txSubscoreOf(input);
  if (tvlUsd === null) {
    return {
      score: null,
      turnover24h: null,
      recentDailyTurnover: null,
      acceleration: null,
      txKnown: tx.known,
    };
  }
  const turnover24h = turnover24hOf(input, tvlUsd);
  const recentDailyTurnover =
    dailyTurnover(input.volumeWindowsUsd, "1h", tvlUsd) ??
    dailyTurnover(input.volumeWindowsUsd, "30m", tvlUsd);
  const acceleration = accelerationOf(input, tvlUsd, turnover24h, recentDailyTurnover);
  const parts: WeightedPart[] = [];
  pushPart(parts, turnover24h === null ? null : saturating(turnover24h, TURNOVER_REFERENCE), 0.5);
  pushPart(parts, acceleration === null ? null : clamp01(acceleration / 2) * 100, 0.3);
  pushPart(parts, tx.score, 0.2);
  return {
    score: weightedAverage(parts),
    turnover24h,
    recentDailyTurnover,
    acceleration,
    txKnown: tx.known,
  };
}

// ─── Component 2: recent LP activity proxy ───────────────────────────────────

interface LpActivity {
  readonly score: number | null;
  readonly known: boolean;
  readonly snapshotCount: number;
  readonly spanMs: number | null;
  readonly tvlChangePct: number | null;
  readonly priceAdjusted: boolean;
  readonly binUtilization: number | null;
}

interface ValidSnapshot {
  readonly timestampMs: number;
  readonly tvlUsd: number;
  readonly currentPriceUsd: number | null;
  readonly binUtilization: number | null;
}

function validSnapshotsOf(input: PoolScoreInput): ValidSnapshot[] {
  return (input.snapshots ?? [])
    .filter(
      (snapshot) =>
        finiteOrNull(snapshot.timestampMs) !== null &&
        finitePositiveOrNull(snapshot.tvlUsd) !== null,
    )
    .map((snapshot) => ({
      timestampMs: snapshot.timestampMs,
      tvlUsd: snapshot.tvlUsd,
      currentPriceUsd: finitePositiveOrNull(snapshot.currentPriceUsd),
      binUtilization: finiteOrNull(snapshot.binUtilization),
    }))
    .sort((left, right) => left.timestampMs - right.timestampMs);
}

function snapshotBinUtilization(
  last: ValidSnapshot | undefined,
  input: PoolScoreInput,
): number | null {
  const raw = last?.binUtilization ?? null;
  const fromSnapshot = raw !== null && raw >= 0 && raw <= 1 ? raw : null;
  return fromSnapshot ?? validBinUtilization(input);
}

function unknownLpActivity(
  snapshotCount: number,
  spanMs: number | null,
  binUtilization: number | null,
): LpActivity {
  return {
    score: null,
    known: false,
    snapshotCount,
    spanMs,
    tvlChangePct: null,
    priceAdjusted: false,
    binUtilization,
  };
}

interface SnapshotTrend {
  readonly change: number;
  readonly priceAdjusted: boolean;
}

function snapshotTrend(first: ValidSnapshot, last: ValidSnapshot): SnapshotTrend {
  const priceAdjusted = first.currentPriceUsd !== null && last.currentPriceUsd !== null;
  const change = priceAdjusted
    ? last.tvlUsd / (last.currentPriceUsd ?? 1) / (first.tvlUsd / (first.currentPriceUsd ?? 1)) - 1
    : last.tvlUsd / first.tvlUsd - 1;
  return { change, priceAdjusted };
}

function lpActivityScore(trend: SnapshotTrend, binUtilization: number | null): number {
  const trendScore = clamp01(trend.change + 0.5) * 100;
  return binUtilization === null ? trendScore : 0.6 * trendScore + 0.4 * binUtilization * 100;
}

function lpActivity(input: PoolScoreInput): LpActivity {
  const valid = validSnapshotsOf(input);
  const first = valid[0];
  const last = valid[valid.length - 1];
  const spanMs =
    first !== undefined && last !== undefined && valid.length >= 2
      ? last.timestampMs - first.timestampMs
      : null;
  const binUtilization = snapshotBinUtilization(last, input);
  if (
    first === undefined ||
    last === undefined ||
    spanMs === null ||
    spanMs < LP_ACTIVITY_MIN_SPAN_MS
  ) {
    return unknownLpActivity(valid.length, spanMs, binUtilization);
  }
  const trend = snapshotTrend(first, last);
  return {
    score: lpActivityScore(trend, binUtilization),
    known: true,
    snapshotCount: valid.length,
    spanMs,
    tvlChangePct: Number.isFinite(trend.change) ? trend.change * 100 : null,
    priceAdjusted: trend.priceAdjusted,
    binUtilization,
  };
}

// ─── Component 3: LP fees paid to LPs ────────────────────────────────────────

/** #710 configured fee-rate ceiling in bps (shared shape with strategy-service). */
function feeRateCeilingBps(input: PoolScoreInput): number {
  const basePct = finitePositiveOrNull(input.baseFeePct);
  if (basePct === null) return 200;
  const baseBps = Math.round(basePct * 100);
  const dynamicBps = Math.round((finitePositiveOrNull(input.dynamicFeePct) ?? 0) * 100);
  return Math.max(200, baseBps + dynamicBps + 100);
}

interface LpFees {
  readonly score: number | null;
  readonly known: boolean;
  readonly protocolKnown: boolean;
  readonly source: PoolScoreLpFeesSource | null;
  readonly dailyPctStable: number | null;
  readonly dailyPctMin: number | null;
  readonly dailyPctHarmonic: number | null;
  readonly feeRateBps: number | null;
  readonly feeRateCeilingBps: number;
  readonly windowsUsed: ReadonlyArray<PoolScoreWindow>;
  readonly momentumFactor: number | null;
}

function harmonicMean(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  if (values.some((value) => value <= 0)) return 0;
  const reciprocalSum = values.reduce((sum, value) => sum + 1 / value, 0);
  return reciprocalSum > 0 ? values.length / reciprocalSum : 0;
}

interface LpFeesBase {
  readonly feeRateBps: number | null;
  readonly feeRateCeilingBps: number;
  readonly momentumFactor: number | null;
}

function measFeeRateBps(input: PoolScoreInput, feesMeasured: boolean): number | null {
  const volume24h = finiteNonNegativeOrNull(input.volume24hUsd);
  const fees24h = finiteNonNegativeOrNull(input.fees24hUsd);
  if (!feesMeasured || volume24h === null || !(volume24h > 0) || fees24h === null) return null;
  return Math.round((fees24h / volume24h) * 10_000);
}

function momentumOf(input: PoolScoreInput): number | null {
  if (presentWindows(input.feeYieldWindowsPct).length === 0) return null;
  return feeMomentumFactor(input.feeYieldWindowsPct ?? null);
}

function grossDailyPctOf(
  input: PoolScoreInput,
  label: PoolScoreWindow,
  tvlUsd: number,
  fees24h: number | null,
): number | null {
  const ratioPct = windowValue(input.feeYieldWindowsPct, label);
  if (ratioPct !== null) return ratioPct * WINDOW_DAY_FACTORS[label];
  if (label === "24h" && fees24h !== null) return (fees24h / tvlUsd) * 100;
  return null;
}

interface LpDailyWindow {
  readonly lpDailyPct: number;
  readonly protocolKnown: boolean;
}

function lpDailyWindowOf(
  input: PoolScoreInput,
  label: PoolScoreWindow,
  grossDailyPct: number,
  fees24h: number | null,
): LpDailyWindow {
  const grossWindowUsd =
    windowValue(input.feeWindowsUsd, label) ?? (label === "24h" ? fees24h : null);
  const protocolWindowUsd = windowValue(input.protocolFeeWindowsUsd, label);
  if (protocolWindowUsd === null || grossWindowUsd === null || !(grossWindowUsd > 0)) {
    return { lpDailyPct: grossDailyPct, protocolKnown: false };
  }
  return {
    lpDailyPct: grossDailyPct * clamp01(1 - protocolWindowUsd / grossWindowUsd),
    protocolKnown: true,
  };
}

interface LpDailyPcts {
  readonly pcts: ReadonlyArray<number>;
  readonly windowsUsed: ReadonlyArray<PoolScoreWindow>;
  readonly protocolKnown: boolean;
}

function collectLpDailyPcts(input: PoolScoreInput, tvlUsd: number): LpDailyPcts {
  const fees24h = finiteNonNegativeOrNull(input.fees24hUsd);
  const pcts: number[] = [];
  const windowsUsed: PoolScoreWindow[] = [];
  let protocolKnown = false;
  for (const label of WINDOW_ORDER) {
    const grossDailyPct = grossDailyPctOf(input, label, tvlUsd, fees24h);
    if (grossDailyPct === null || !Number.isFinite(grossDailyPct)) continue;
    const window = lpDailyWindowOf(input, label, grossDailyPct, fees24h);
    pcts.push(window.lpDailyPct);
    windowsUsed.push(label);
    protocolKnown = protocolKnown || window.protocolKnown;
  }
  return { pcts, windowsUsed, protocolKnown };
}

function unknownLpFees(base: LpFeesBase): LpFees {
  return {
    ...base,
    score: null,
    known: false,
    protocolKnown: false,
    source: null,
    dailyPctStable: null,
    dailyPctMin: null,
    dailyPctHarmonic: null,
    windowsUsed: [],
  };
}

function lpFees(input: PoolScoreInput, tvlUsd: number | null, feesMeasured: boolean): LpFees {
  const base: LpFeesBase = {
    feeRateBps: measFeeRateBps(input, feesMeasured),
    feeRateCeilingBps: feeRateCeilingBps(input),
    momentumFactor: momentumOf(input),
  };
  if (!feesMeasured || tvlUsd === null) return unknownLpFees(base);
  const collected = collectLpDailyPcts(input, tvlUsd);
  if (collected.pcts.length === 0) return unknownLpFees(base);
  const minDailyPct = Math.min(...collected.pcts);
  const harmonicDailyPct = harmonicMean(collected.pcts);
  // Stable = mean of the spike-proof minimum and the harmonic mean: sustained
  // windows (min ≈ harmonic) score near their level; a one-window spike
  // (min ≪ harmonic) is damped instead of crowned.
  const stableDailyPct = (minDailyPct + harmonicDailyPct) / 2;
  return {
    ...base,
    score: saturating(stableDailyPct, LP_FEE_DAILY_PCT_REFERENCE),
    known: true,
    protocolKnown: collected.protocolKnown,
    source: collected.protocolKnown ? "fees-minus-protocol" : "gross-fees-protocol-unknown",
    dailyPctStable: stableDailyPct,
    dailyPctMin: minDailyPct,
    dailyPctHarmonic: harmonicDailyPct,
    windowsUsed: collected.windowsUsed,
  };
}

// ─── Component 4: liquidity depth ────────────────────────────────────────────

function liquidityScore(depthUsd: number | null, binUtilization: number | null): number | null {
  if (depthUsd === null) return null;
  const logScore = clamp01((Math.log10(depthUsd) - 2) / 4) * 100;
  return binUtilization === null ? logScore : 0.7 * logScore + 0.3 * binUtilization * 100;
}

// ─── Penalties (integer bps tiers; Blood `pool-score` family is primary) ────

function penaltyFlagsFor(params: PoolScoreKernelInput): ReadonlyArray<string> {
  const candidates: ReadonlyArray<readonly [boolean, string]> = [
    [params.depthKnown && params.depthUsd < 5000, "thin-tvl"],
    [params.turnoverMilli > 5_000, "volume-turnover-outlier"],
    [
      params.feesMeasured && (params.feeBps < 2 || params.feeBps > params.feeCeilingBps),
      "fee-rate-outlier",
    ],
    [
      params.depthKnown && params.depthUsd < 5000 && params.volume24hUsd > 100_000,
      "low-tvl-high-volume",
    ],
    [params.ageKnown && params.ageHours < 24, "young-pool"],
    [params.snapshotsProvided && params.validSnapshots < 2, "insufficient-snapshot-history"],
  ];
  return candidates.filter(([fired]) => fired).map(([, flag]) => flag);
}

function ageHoursOf(input: PoolScoreInput): number | null {
  const createdAtMs = finiteOrNull(input.createdAtMs);
  const nowMs = finiteOrNull(input.nowMs);
  if (createdAtMs === null || nowMs === null || createdAtMs <= 0 || nowMs < createdAtMs)
    return null;
  return Math.floor((nowMs - createdAtMs) / 3_600_000);
}

function round4OrNull(value: number | null): number | null {
  return value === null ? null : round4(value);
}

function buildComponents(
  trading: TradingActivity,
  lp: LpActivity,
  fees: LpFees,
  liquidity: number | null,
): PoolScoreComponents {
  return {
    tradingActivity: trading.score === null ? null : round2(trading.score),
    lpActivity: lp.score === null ? null : round2(lp.score),
    lpFees: fees.score === null ? null : round2(fees.score),
    liquidity: liquidity === null ? null : round2(liquidity),
  };
}

interface KnownParams {
  readonly components: PoolScoreComponents;
  readonly fees: LpFees;
  readonly trading: TradingActivity;
  readonly lp: LpActivity;
  readonly binUtilization: number | null;
  readonly ageHours: number | null;
}

function buildKnown(params: KnownParams): PoolScoreKnown {
  const { components } = params;
  return {
    tradingActivity: components.tradingActivity !== null,
    lpActivity: components.lpActivity !== null,
    lpFees: components.lpFees !== null,
    liquidity: components.liquidity !== null,
    protocolFees: params.fees.protocolKnown,
    binUtilization: params.binUtilization !== null,
    txCounts: params.trading.txKnown,
    age: params.ageHours !== null,
    snapshotHistory: params.lp.known,
  };
}

function turnoverMilliOf(
  input: PoolScoreInput,
  tvlUsd: number | null,
  turnover24h: number | null,
): number {
  if (turnover24h !== null) return Math.round(turnover24h * 1000);
  if (tvlUsd === null) return 0;
  const volume24h = finiteNonNegativeOrNull(input.volume24hUsd);
  return volume24h === null ? 0 : Math.round((volume24h / tvlUsd) * 1000);
}

interface PenaltiesParams {
  readonly input: PoolScoreInput;
  readonly depthUsd: number | null;
  readonly tvlUsd: number | null;
  readonly trading: TradingActivity;
  readonly fees: LpFees;
  readonly lp: LpActivity;
  readonly ageHours: number | null;
}

function nonNegativeIntOrZero(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function penaltyRowOf(params: PenaltiesParams, weightedCenti: number): PoolScoreKernelInput {
  const depthKnown = params.depthUsd !== null;
  const volume24hUsd = nonNegativeIntOrZero(
    finiteNonNegativeOrNull(params.input.volume24hUsd) ?? 0,
  );
  const feeBps = params.fees.feeRateBps;
  return {
    depthKnown,
    depthUsd: depthKnown ? nonNegativeIntOrZero(params.depthUsd) : 0,
    turnoverMilli: nonNegativeIntOrZero(
      turnoverMilliOf(params.input, params.tvlUsd, params.trading.turnover24h),
    ),
    feeBps: feeBps === null ? 0 : nonNegativeIntOrZero(feeBps),
    feeCeilingBps: nonNegativeIntOrZero(params.fees.feeRateCeilingBps),
    feesMeasured: feeBps !== null,
    ageKnown: params.ageHours !== null,
    ageHours: params.ageHours === null ? 0 : nonNegativeIntOrZero(params.ageHours),
    snapshotsProvided: params.input.snapshots != null,
    validSnapshots: nonNegativeIntOrZero(params.lp.snapshotCount),
    volume24hUsd,
    weightedCenti,
  };
}

interface WeightedScore {
  readonly weightedCenti: number | null;
  readonly knownWeightSum: number;
}

function weightedScoreOf(components: PoolScoreComponents): WeightedScore {
  const parts: WeightedPart[] = [];
  pushPart(parts, components.tradingActivity, WEIGHTS.tradingActivity);
  pushPart(parts, components.lpActivity, WEIGHTS.lpActivity);
  pushPart(parts, components.lpFees, WEIGHTS.lpFees);
  pushPart(parts, components.liquidity, WEIGHTS.liquidity);
  const knownWeightSum = parts.reduce((sum, part) => sum + part.weight, 0);
  const weighted = weightedAverage(parts);
  if (weighted === null || !(knownWeightSum > 0)) {
    return { weightedCenti: null, knownWeightSum };
  }
  return { weightedCenti: Math.round(weighted * 100), knownWeightSum };
}

interface FinalScore {
  readonly score: number | null;
  readonly status: PoolScoreResult["status"];
}

function finalScoreOf(
  weighted: WeightedScore,
  verdict: { readonly finalCenti: number } | null,
): FinalScore {
  if (verdict === null || weighted.weightedCenti === null) {
    return { score: null, status: "insufficient_data" };
  }
  return {
    score: round2(verdict.finalCenti / 100),
    status: weighted.knownWeightSum >= 1 - 1e-9 ? "ready" : "provisional",
  };
}

interface MetricsParams {
  readonly depthUsd: number | null;
  readonly trading: TradingActivity;
  readonly fees: LpFees;
  readonly lp: LpActivity;
  readonly ageHours: number | null;
}

function buildMetrics(params: MetricsParams): PoolScoreMetrics {
  return {
    depthUsd: params.depthUsd,
    turnover24h: round4OrNull(params.trading.turnover24h),
    recentDailyTurnover: round4OrNull(params.trading.recentDailyTurnover),
    turnoverAcceleration: round4OrNull(params.trading.acceleration),
    ageHours: params.ageHours,
    lpFeeDailyPctStable: round4OrNull(params.fees.dailyPctStable),
    lpFeeDailyPctMin: round4OrNull(params.fees.dailyPctMin),
    lpFeeDailyPctHarmonic: round4OrNull(params.fees.dailyPctHarmonic),
    lpFeesSource: params.fees.source,
    feeMomentumFactor: round4OrNull(params.fees.momentumFactor),
    feeRateBps: params.fees.feeRateBps,
    feeRateCeilingBps: params.fees.feeRateCeilingBps,
    snapshotCount: params.lp.snapshotCount,
    snapshotSpanMs: params.lp.spanMs,
    snapshotTvlChangePct: round4OrNull(params.lp.tvlChangePct),
    snapshotPriceAdjusted: params.lp.priceAdjusted,
  };
}

/**
 * Compute the internal pool momentum score from caller-held certified data.
 * Pure computation (no IO, no wall-clock reads — `nowMs` is an explicit
 * input), dispatching the integer-exact penalty ladder and final centi clamp
 * to the Blood `pool-score` kernel. Unknown components renormalize out; modeled
 * fees never score; the returned `known`/`knownWeight` state exactly what data
 * existed. A missing kernel fails CLOSED to an unscored result (`score: null`,
 * `status: "insufficient_data"`) rather than fabricating a score.
 */
interface PreparedPoolScore {
  readonly input: PoolScoreInput;
  readonly depthUsd: number | null;
  readonly trading: TradingActivity;
  readonly fees: LpFees;
  readonly lp: LpActivity;
  readonly ageHours: number | null;
  readonly components: PoolScoreComponents;
  readonly known: PoolScoreKnown;
  readonly weighted: WeightedScore;
  readonly penaltyRow: PoolScoreKernelInput;
}

function preparePoolScore(input: PoolScoreInput): PreparedPoolScore {
  const tvlUsd = finitePositiveOrNull(input.tvlUsd);
  const depthUsd = tvlUsd ?? finitePositiveOrNull(input.reserveUsd);
  const feesMeasured = input.feesMeasured ?? input.statsSource === "datapi";
  const trading = tradingActivity(input, tvlUsd);
  const lp = lpActivity(input);
  const fees = lpFees(input, tvlUsd, feesMeasured);
  const binUtilization = lp.binUtilization ?? validBinUtilization(input);
  const liquidity = liquidityScore(depthUsd, binUtilization);
  const components = buildComponents(trading, lp, fees, liquidity);
  const ageHours = ageHoursOf(input);
  const known = buildKnown({ components, fees, trading, lp, binUtilization, ageHours });
  const weighted = weightedScoreOf(components);
  const penaltyRow = penaltyRowOf(
    { input, depthUsd, tvlUsd, trading, fees, lp, ageHours },
    weighted.weightedCenti ?? 0,
  );
  return { input, depthUsd, trading, fees, lp, ageHours, components, known, weighted, penaltyRow };
}

function finishPoolScore(
  prepared: PreparedPoolScore,
  verdict: PoolScoreKernelVerdict | null,
): PoolScoreResult {
  const { input, depthUsd, trading, fees, lp, ageHours, components, known, weighted, penaltyRow } =
    prepared;
  const final = finalScoreOf(weighted, verdict);
  return {
    modelVersion: POOL_SCORE_MODEL_VERSION,
    official: false,
    note: POOL_SCORE_NOTE,
    poolAddress: input.poolAddress ?? null,
    status: final.status,
    score: final.score,
    components,
    known,
    knownWeight: round4(weighted.knownWeightSum),
    penalties: penaltyFlagsFor(penaltyRow),
    penaltyBps: verdict?.penaltyBps ?? PENALTY_NONE_BPS,
    metrics: buildMetrics({ depthUsd, trading, fees, lp, ageHours }),
    windowsUsed: { fee: fees.windowsUsed, volume: presentWindows(input.volumeWindowsUsd) },
  };
}

/**
 * Compute the internal pool momentum score from caller-held certified data.
 * Pure computation (no IO, no wall-clock reads — `nowMs` is an explicit
 * input), dispatching the integer-exact penalty ladder and final centi clamp
 * to the Blood `pool-score` kernel. Unknown components renormalize out; modeled
 * fees never score; the returned `known`/`knownWeight` state exactly what data
 * existed. A missing kernel fails CLOSED to an unscored result (`score: null`,
 * `status: "insufficient_data"`) rather than fabricating a score.
 */
export async function computePoolScore(
  input: PoolScoreInput,
  deps: PoolScoreKernelDeps = {},
): Promise<PoolScoreResult> {
  const prepared = preparePoolScore(input);
  const verdict = await evaluatePoolScoreKernel(prepared.penaltyRow, deps);
  return finishPoolScore(prepared, verdict);
}

/**
 * Batched `computePoolScore` for callers scoring many pools in one pass (the
 * active scan-set rebuild): one Blood `pool-score` round-trip for every row.
 */
export async function computePoolScores(
  inputs: ReadonlyArray<PoolScoreInput>,
  deps: PoolScoreKernelDeps = {},
): Promise<Array<PoolScoreResult>> {
  if (inputs.length === 0) return [];
  const prepared = inputs.map(preparePoolScore);
  const verdicts = await evaluatePoolScoreKernelBatch(
    prepared.map((item) => item.penaltyRow),
    deps,
  );
  return prepared.map((item, index) => finishPoolScore(item, verdicts[index] ?? null));
}

export interface PoolScoreDiscoveredExtras {
  readonly nowMs?: number | null | undefined;
  readonly binUtilization?: number | null | undefined;
  readonly binUtilizationKnown?: boolean | undefined;
  readonly snapshots?: ReadonlyArray<PoolScoreSnapshot> | null | undefined;
  readonly recentTxCount?: number | null | undefined;
  readonly recentUniqueTraders?: number | null | undefined;
  readonly reserveUsd?: number | null | undefined;
}

/**
 * Map one Data API universe row (`DiscoveredPool`) to a `PoolScoreInput`.
 * The row is certified Data API data already fetched by the universe
 * refresh, so fees count as measured and no extra fetch happens here.
 * Optional extras (snapshots, bin utilization, tx counts) plug caller-held
 * data in without new RPC. Callers compose with `computePoolScore`.
 */
export function poolScoreInputFromDiscoveredPool(
  pool: DiscoveredPool,
  extras: PoolScoreDiscoveredExtras = {},
): PoolScoreInput {
  const feeWindowsUsd: Partial<Record<PoolScoreWindow, number>> =
    pool.feeWindowsUsd === undefined ? {} : { ...pool.feeWindowsUsd };
  if (feeWindowsUsd["1h"] === undefined && pool.fees1hUsd !== undefined) {
    feeWindowsUsd["1h"] = pool.fees1hUsd;
  }
  if (feeWindowsUsd["24h"] === undefined) feeWindowsUsd["24h"] = pool.fees24hUsd;
  return {
    poolAddress: pool.address,
    tvlUsd: pool.tvlUsd,
    reserveUsd: extras.reserveUsd,
    volume24hUsd: pool.volume24hUsd,
    fees24hUsd: pool.fees24hUsd,
    statsSource: "datapi",
    feesMeasured: true,
    volumeWindowsUsd: pool.volumeWindows,
    feeYieldWindowsPct: pool.feeYieldWindows,
    feeWindowsUsd,
    protocolFeeWindowsUsd: pool.protocolFeeWindowsUsd,
    baseFeePct: pool.baseFeePct,
    dynamicFeePct: pool.dynamicFeePct,
    binUtilization: extras.binUtilization,
    binUtilizationKnown: extras.binUtilizationKnown,
    createdAtMs: pool.createdAtMs,
    nowMs: extras.nowMs,
    snapshots: extras.snapshots,
    recentTxCount: extras.recentTxCount,
    recentUniqueTraders: extras.recentUniqueTraders,
  };
}

// ─── Candidate triage (pure ordering helper; no live-gate authority) ─────────

export type PoolScoreTriageTier = "held" | "watchlist" | "score" | "exploration";

export interface PoolScoreCandidate {
  readonly poolAddress: string;
  /** Pool score in [0, 100]; null = unknown score (ranks after every scored pool). */
  readonly score: number | null;
}

export interface PoolScoreTriageEntry {
  readonly poolAddress: string;
  readonly tier: PoolScoreTriageTier;
  readonly score: number | null;
}

export interface PoolScoreTriageOptions {
  readonly heldPoolAddresses?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  readonly watchlistPoolAddresses?: ReadonlyArray<string> | ReadonlySet<string> | undefined;
  /**
   * Selection cap for non-mandatory tiers. Absent/0/non-finite = unlimited.
   * Held and watchlist pools are ALWAYS selected (never skipped), so the
   * selected list may exceed `limit` when mandatory pools alone do.
   */
  readonly limit?: number | null | undefined;
  /**
   * Slots reserved (within `limit`) for exploration candidates — unknown-score
   * pools first, then the lowest-scored remaining pools — so the score cannot
   * become a closed feedback loop. Default 0.
   */
  readonly explorationQuota?: number | null | undefined;
}

export interface PoolScoreTriageResult {
  readonly selected: ReadonlyArray<PoolScoreTriageEntry>;
  readonly deferred: ReadonlyArray<PoolScoreTriageEntry>;
  readonly heldCount: number;
  readonly watchlistCount: number;
  readonly explorationSelected: number;
}

function scoreRank(score: number | null): number {
  return score !== null && Number.isFinite(score) ? score : Number.NEGATIVE_INFINITY;
}

/** Score desc (null last), then address asc — fully deterministic. */
function compareCandidates(left: PoolScoreCandidate, right: PoolScoreCandidate): number {
  const byScore = scoreRank(right.score) - scoreRank(left.score);
  if (byScore !== 0) return byScore;
  return left.poolAddress < right.poolAddress ? -1 : left.poolAddress > right.poolAddress ? 1 : 0;
}

function explorationOrder(candidates: ReadonlyArray<PoolScoreCandidate>): PoolScoreCandidate[] {
  const unknown = candidates
    .filter((candidate) => candidate.score === null || !Number.isFinite(candidate.score))
    .sort((left, right) =>
      left.poolAddress < right.poolAddress ? -1 : left.poolAddress > right.poolAddress ? 1 : 0,
    );
  const scoredAscending = candidates
    .filter((candidate) => candidate.score !== null && Number.isFinite(candidate.score))
    .sort((left, right) => {
      const byScore = (left.score ?? 0) - (right.score ?? 0);
      if (byScore !== 0) return byScore;
      return left.poolAddress < right.poolAddress
        ? -1
        : left.poolAddress > right.poolAddress
          ? 1
          : 0;
    });
  return [...unknown, ...scoredAscending];
}

function triageEntry(
  candidate: PoolScoreCandidate,
  tier: PoolScoreTriageTier,
): PoolScoreTriageEntry {
  return { poolAddress: candidate.poolAddress, tier, score: candidate.score };
}

interface TriagePartitions {
  readonly held: ReadonlyArray<PoolScoreCandidate>;
  readonly watched: ReadonlyArray<PoolScoreCandidate>;
  readonly rest: ReadonlyArray<PoolScoreCandidate>;
  readonly mandatory: ReadonlyArray<PoolScoreTriageEntry>;
}

function dedupeCandidates(candidates: ReadonlyArray<PoolScoreCandidate>): PoolScoreCandidate[] {
  const deduped = new Map<string, PoolScoreCandidate>();
  for (const candidate of candidates) {
    if (!deduped.has(candidate.poolAddress)) deduped.set(candidate.poolAddress, candidate);
  }
  return [...deduped.values()];
}

function partitionCandidates(
  candidates: ReadonlyArray<PoolScoreCandidate>,
  options: PoolScoreTriageOptions,
): TriagePartitions {
  const heldSet = new Set(options.heldPoolAddresses ?? []);
  const watchSet = new Set(options.watchlistPoolAddresses ?? []);
  const unique = dedupeCandidates(candidates);
  const held = unique.filter((c) => heldSet.has(c.poolAddress)).sort(compareCandidates);
  const watched = unique
    .filter((c) => !heldSet.has(c.poolAddress) && watchSet.has(c.poolAddress))
    .sort(compareCandidates);
  const rest = unique
    .filter((c) => !heldSet.has(c.poolAddress) && !watchSet.has(c.poolAddress))
    .sort(compareCandidates);
  return {
    held,
    watched,
    rest,
    mandatory: [
      ...held.map((c) => triageEntry(c, "held")),
      ...watched.map((c) => triageEntry(c, "watchlist")),
    ],
  };
}

function resolveLimit(raw: number | null | undefined): number | null {
  return raw != null && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : null;
}

function resolveQuota(raw: number | null | undefined): number {
  return raw != null && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function unlimitedTriage(parts: TriagePartitions, quota: number): PoolScoreTriageResult {
  const picks = explorationOrder(parts.rest).slice(0, Math.min(quota, parts.rest.length));
  const pickAddresses = new Set(picks.map((c) => c.poolAddress));
  const selectedRest = parts.rest.map((c) =>
    triageEntry(c, pickAddresses.has(c.poolAddress) ? "exploration" : "score"),
  );
  return {
    selected: [...parts.mandatory, ...selectedRest],
    deferred: [],
    heldCount: parts.held.length,
    watchlistCount: parts.watched.length,
    explorationSelected: picks.length,
  };
}

function limitedTriage(
  parts: TriagePartitions,
  limit: number,
  quota: number,
): PoolScoreTriageResult {
  const remaining = Math.max(0, limit - parts.mandatory.length);
  const quotaEff = Math.min(quota, remaining, parts.rest.length);
  const exploration = explorationOrder(parts.rest).slice(0, quotaEff);
  const explorationAddresses = new Set(exploration.map((c) => c.poolAddress));
  const scoredPicks = parts.rest
    .filter((c) => !explorationAddresses.has(c.poolAddress))
    .slice(0, remaining - quotaEff);
  const picked = new Set([...scoredPicks.map((c) => c.poolAddress), ...explorationAddresses]);
  return {
    selected: [
      ...parts.mandatory,
      ...scoredPicks.map((c) => triageEntry(c, "score")),
      ...exploration.map((c) => triageEntry(c, "exploration")),
    ],
    deferred: parts.rest
      .filter((c) => !picked.has(c.poolAddress))
      .map((c) => triageEntry(c, "score")),
    heldCount: parts.held.length,
    watchlistCount: parts.watched.length,
    explorationSelected: exploration.length,
  };
}

/**
 * Rank/limit scan candidates for triage: held pools first, then watchlist,
 * then score-descending new pools, with an exploration quota reserved under
 * a limit. Held/watchlist pools are never deferred. This is an ordering
 * helper only — it never admits, rejects, or sizes a trade; callers keep the
 * full gate chain downstream.
 */
export function triagePoolCandidates(
  candidates: ReadonlyArray<PoolScoreCandidate>,
  options: PoolScoreTriageOptions = {},
): PoolScoreTriageResult {
  const parts = partitionCandidates(candidates, options);
  const limit = resolveLimit(options.limit);
  const quota = resolveQuota(options.explorationQuota);
  return limit === null ? unlimitedTriage(parts, quota) : limitedTriage(parts, limit, quota);
}
