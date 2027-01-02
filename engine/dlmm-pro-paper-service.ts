import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import {
  evaluateClmmPaperVerdictRows,
  type ClmmPaperKernelDeps,
} from "./blood-clmm-paper-kernels.js";
import type { AppConfig } from "./config-service.js";
import { SOL_MINT } from "./constants.js";
import { computeStableDailyFeesUsd } from "./dlmm-pro-capital-efficiency.js";
import type { DlmmProPoolObservation } from "./dlmm-pro-market-service.js";
import type { DlmmProPaperPositionRecord } from "./types.js";
import { expectedAverageFeePctFromNow, feePctAtTime } from "./venues/dlmm-pro-readonly.js";
import {
  alignedTickRangeForPriceBand,
  belowMarketQuoteRange,
  computeClmmLpValueUsd,
  computeClmmPaperFlatFeeAccrual,
  computeClmmSingleSidedYValueUsd,
  evaluateClmmPaperLane,
  finitePositive,
  normalizeClmmPaperObservation,
  priceBandAround,
  resolveClmmPaperConfig,
  summarizeClmmPaperBook,
  type ClmmPaperBookSummary,
  type ClmmPaperConfig,
  type ClmmPaperLaneAdapter,
  type ClmmPaperLaneChanges,
  type ClmmPaperObservationView,
} from "./venues/clmm-paper-kernel.js";
import { feeAprPctFrom24h } from "./venues/readonly-http.js";

/**
 * Paper-only Meteora DLMM Pro lane over the shared CLMM paper kernel
 * (`engine/venues/clmm-paper-kernel.ts`). Venue-specific admission stays here:
 *
 * - Fail-closed access gate: `poolEnterEligibility.eligible === true` plus an
 *   explicitly active pool, a known activation timestamp at or before now, a
 *   known-clear breaker, and clear action-disabled state (unknown or disabled
 *   blocks ENTER). The live API exposes `pool_config.is_activated` and
 *   per-action switches instead of an activation timestamp or breaker field,
 *   and a blacklisted pool is never enter-eligible. This mirrors the Lean
 *   `dlmm_pro_access_open` kernel exactly: `breakerTripped === null` and
 *   `activationTimeMs === null` reject.
 * - Token-safety parity with live: an explicitly blacklisted pool is refused,
 *   and a freeze-enabled leg whose provider record is not verified is refused
 *   (SOL and the configured stablecoin allowlist stay exempt). Unknown safety
 *   metadata fails open, exactly like the live screen.
 * - Scheduled-fee admission: the fee APR floor is evaluated on the
 *   time-weighted `expectedAverageFeePct` over the configured hold horizon
 *   (fee% × measured 24h volume / TVL), NEVER on a transient cliff-fee print,
 *   matching the live admission gate. Candidates are ORDERED by the measured
 *   stable windowed fee APR when the API publishes 1h/4h/12h/24h prints
 *   (mirroring the live `candidateOrder`), falling back to the scheduled APR.
 * - Geometry/accounting mirror live execution: a SOL-quoted pool (tokenY =
 *   SOL) opens the same below-market single-sided SOL bid the live cycle
 *   opens (out of range above at entry, $0 fees until price dips). Paper fees
 *   accrue at the honest flat `deposited / TVL` share (no concentration
 *   multiplier) from the conservative stable windowed daily fee when present,
 *   and the live `~0.005 SOL` entry overhead is debited from realized PnL.
 *
 * Pure simulation — no wallet/tx/ledger side effects; rows persist only to
 * the isolated `dlmm_pro_paper_positions` table via `DbService`.
 */

export type DlmmProPaperConfig = ClmmPaperConfig & {
  /** Hold horizon over which the scheduled fee average is evaluated (ms). */
  readonly holdHorizonMs: number;
  /**
   * Allowlisted stablecoin mints exempt from the freeze screen (same list the
   * live cycle passes). Optional so existing callers/tests keep compiling;
   * absent = only SOL is exempt.
   */
  readonly stablecoinMints?: ReadonlySet<string>;
  /** Pool-age ceiling in hours (young-pool launch mode). 0/absent = off. */
  readonly maxPoolAgeHours?: number;
  /** Restrict admission to SOL-quoted pools (tokenY = SOL). false/absent = off. */
  readonly solQuoteOnly?: boolean;
  /**
   * Shortest-window volume floor (DLMM Pro API `volume["30m"]`, USD). The API
   * publishes 30m/1h/2h/4h/12h/24h only (no 1m/5m), so 30m is the tightest
   * native volume window. 0/absent = off; unknown fails closed when armed.
   */
  readonly minVolume30mUsd?: number;
  /** Measured fee/TVL floor on API `fee_tvl_ratio["30m"]` percent. 0/absent = off. */
  readonly minFeeTvl30mPct?: number;
  /** Measured fee/TVL floor on API `fee_tvl_ratio["1h"]` percent. 0/absent = off. */
  readonly minFeeTvl1hPct?: number;
  /** Measured base-fee floor percent (`pool_config.base_fee_pct`). 0/absent = off. */
  readonly minBaseFeePct?: number;
  /** Require a non-empty launchpad provenance (post-graduation). false/absent = off. */
  readonly requireLaunchpad?: boolean;
  /** Require the provider's fee-scheduler flag (`has_fee_scheduler`). false/absent = off. */
  readonly requireFeeScheduler?: boolean;
  /**
   * Admit fee-scheduler-flagged pools whose schedule curve is not exposed by
   * the API using the measured short-window fee/TVL annualized as the
   * admission fee basis. false/absent = current fail-closed behavior.
   */
  readonly schedulerMeasuredFeeBasis?: boolean;
};

export type DlmmProPaperLaneChanges = ClmmPaperLaneChanges<DlmmProPaperPositionRecord>;
export type DlmmProPaperBookSummary = ClmmPaperBookSummary;

/** DLMM Pro `CollectFeeMode`: `output-token` (0) or `only-y` (1). */
type DlmmProFeeCollectMode = "output-token" | "only-y";

/**
 * Direction of the price move over the accrual interval. A dump sells token X
 * for token Y; a pump buys X with Y.
 */
type DlmmProFeePriceDirection = "dump" | "pump" | "flat";

interface DlmmProOutputTokenFee {
  /** Token the fee is collected in (DLMM Pro output-token semantics). */
  readonly feeToken: "x" | "y";
  /** Accrued fee amount in the output token's own units. */
  readonly feeTokenAmount: number;
  /** USD value of the accrued fee at the observation's token price. */
  readonly accrualUsd: number;
}

/** Map the provider `collect_fee_mode` integer onto the typed mode. */
function dlmmProFeeCollectModeOf(value: number | null | undefined): DlmmProFeeCollectMode | null {
  if (value === 0) return "output-token";
  if (value === 1) return "only-y";
  return null;
}

/**
 * Price direction proxy for fee-token attribution. The live-mirror shape is a
 * below-market single-sided quote (Y) bid, so only X→Y sells can fill it and
 * every fill pays its fee in Y. A legacy two-sided row has no stored last
 * price, so its net move since entry is the only direction evidence; a flat
 * interval is attributed to the quote side (the conservative cash basis).
 */
function dlmmProFeePriceDirection(
  position: Pick<
    DlmmProPaperPositionRecord,
    "tokenYMint" | "entryTick" | "lowerTick" | "upperTick" | "entryPriceNative"
  >,
  currentPrice: number,
): DlmmProFeePriceDirection {
  if (isLiveMirrorSingleSidedY(position)) return "dump";
  if (!finitePositive(position.entryPriceNative) || !finitePositive(currentPrice)) return "flat";
  if (currentPrice < position.entryPriceNative) return "dump";
  if (currentPrice > position.entryPriceNative) return "pump";
  return "flat";
}

/**
 * Value an accrued fee in its DLMM Pro output token.
 *
 * Output-token pools take the fee from the token the trader RECEIVES: an X→Y
 * dump pays Y (the quote, usually SOL), while a Y→X pump pays X. `OnlyY`
 * pools always pay Y. The pool's measured fee flow is already a USD figure,
 * so the token conversion is an identity at the observation price; the value
 * of the model is the explicit token attribution (a dump's fee is quote cash,
 * it does not depreciate with the crashing X mark) and the fail-closed gate:
 * an unpriced output token credits nothing rather than a fabricated USD fee.
 */
function resolveDlmmProOutputTokenFee(input: {
  readonly baseAccrualUsd: number;
  readonly collectFeeMode: DlmmProFeeCollectMode | null;
  readonly direction: DlmmProFeePriceDirection;
  readonly tokenXPriceUsd: number | null;
  readonly tokenYPriceUsd: number | null;
}): DlmmProOutputTokenFee {
  const feeToken =
    input.collectFeeMode === "output-token" && input.direction === "pump" ? "x" : "y";
  const baseAccrualUsd =
    Number.isFinite(input.baseAccrualUsd) && input.baseAccrualUsd > 0 ? input.baseAccrualUsd : 0;
  const feeTokenPriceUsd = feeToken === "x" ? input.tokenXPriceUsd : input.tokenYPriceUsd;
  if (baseAccrualUsd <= 0 || !finitePositive(feeTokenPriceUsd)) {
    return { feeToken, feeTokenAmount: 0, accrualUsd: 0 };
  }
  const feeTokenAmount = baseAccrualUsd / feeTokenPriceUsd;
  // The measured pool fee is already a USD figure, so the token round-trip is
  // an identity; return the base exactly (no float drift in the ledger).
  return {
    feeToken,
    feeTokenAmount,
    accrualUsd: Number.isFinite(feeTokenAmount) && feeTokenAmount > 0 ? baseAccrualUsd : 0,
  };
}

export interface EvaluateDlmmProPaperLaneInput {
  readonly now: number;
  readonly config: DlmmProPaperConfig;
  readonly positions: ReadonlyArray<DlmmProPaperPositionRecord>;
  readonly observations: ReadonlyArray<DlmmProPoolObservation>;
  /** Injectable id factory for deterministic tests. */
  readonly makePositionId?: (poolAddress: string) => string;
}

export type DlmmProPaperKernelDeps = ClmmPaperKernelDeps;

/** Map resolved AppConfig fields to the pure paper-lane configuration. */
export function dlmmProPaperConfigFrom(
  config: AppConfig,
  refreshIntervalMs: number,
): DlmmProPaperConfig {
  const resolved = resolveClmmPaperConfig({
    portfolioUsd: config.dlmmProPaperPortfolioUsd,
    entrySizeUsd: config.dlmmProPaperEntrySizeUsd,
    maxOpenPositions: config.dlmmProPaperMaxOpenPositions,
    refreshIntervalMs,
    minTvlUsd: config.dlmmProPaperMinTvlUsd,
    minFeeAprPct: config.dlmmProPaperMinFeeAprPct,
    minPoolAgeHours: config.dlmmProPaperMinPoolAgeHours,
    rangeHalfWidthPct: config.dlmmProPaperRangeHalfWidthPct,
    takeProfitPct: config.dlmmProPaperTakeProfitPct,
    stopLossPct: config.dlmmProPaperStopLossPct,
    maxHoldHours: config.dlmmProPaperMaxHoldHours,
    lossCooldownMs: config.dlmmProPaperLossCooldownMs,
    trailingTpActivationPct: config.dlmmProPaperTrailingTpActivationPct,
    trailingTpDropPct: config.dlmmProPaperTrailingTpDropPct,
  });
  const holdHorizonHours = config.dlmmProPaperHoldHorizonHours ?? 12;
  return {
    ...resolved,
    holdHorizonMs: holdHorizonHours * 3_600_000,
    stablecoinMints: config.stablecoinMints,
    maxPoolAgeHours: numberOrZero(config.dlmmProPaperMaxPoolAgeHours),
    solQuoteOnly: booleanOrFalse(config.dlmmProPaperSolQuoteOnly),
    minVolume30mUsd: numberOrZero(config.dlmmProPaperMinVolume30mUsd),
    minFeeTvl30mPct: numberOrZero(config.dlmmProPaperMinFeeTvl30mPct),
    minFeeTvl1hPct: numberOrZero(config.dlmmProPaperMinFeeTvl1hPct),
    minBaseFeePct: numberOrZero(config.dlmmProPaperMinBaseFeePct),
    requireLaunchpad: booleanOrFalse(config.dlmmProPaperRequireLaunchpad),
    requireFeeScheduler: booleanOrFalse(config.dlmmProPaperRequireFeeScheduler),
    schedulerMeasuredFeeBasis: booleanOrFalse(config.dlmmProPaperSchedulerMeasuredFeeBasis),
  };
}

function numberOrZero(value: number | undefined): number {
  return value ?? 0;
}

function booleanOrFalse(value: boolean | undefined): boolean {
  return value ?? false;
}

interface ScheduledFeeMetrics {
  readonly expectedAverageFeePct: number | null;
  readonly expectedFees24hUsd: number | null;
  readonly expectedFeeAprPct: number | null;
}

function scheduledFeeMetrics(
  observation: DlmmProPoolObservation,
  holdHorizonMs: number,
  nowMs: number,
): ScheduledFeeMetrics {
  if (observation.feeSchedule === null) {
    return { expectedAverageFeePct: null, expectedFees24hUsd: null, expectedFeeAprPct: null };
  }
  const expectedAverageFeePct = expectedAverageFeePctFromNow(
    observation.feeSchedule,
    observation.activationTimeMs,
    nowMs,
    holdHorizonMs,
  );
  if (expectedAverageFeePct === null) {
    return { expectedAverageFeePct: null, expectedFees24hUsd: null, expectedFeeAprPct: null };
  }
  const rawFees =
    observation.volume24hUsd === null
      ? null
      : (expectedAverageFeePct / 100) * observation.volume24hUsd;
  const expectedFees24hUsd =
    rawFees !== null && Number.isFinite(rawFees) && rawFees >= 0 ? rawFees : null;
  return {
    expectedAverageFeePct,
    expectedFees24hUsd,
    expectedFeeAprPct: feeAprPctFrom24h(expectedFees24hUsd, observation.tvlUsd),
  };
}

/**
 * Conservative measured daily fee rate from the API's windowed prints
 * (`min(fees1h × 24, fees4h × 6, fees12h × 2, fees24h)`) — the shared live
 * helper, so paper ordering and accrual cannot drift from live. Null when no
 * window is usable; a 24h burst that already decayed is rejected by the
 * shorter windows.
 */
function stableWindowedDailyFeesUsd(observation: DlmmProPoolObservation): number | null {
  return computeStableDailyFeesUsd({
    fees1hUsd: observation.fees1hUsd ?? null,
    fees4hUsd: observation.fees4hUsd ?? null,
    fees12hUsd: observation.fees12hUsd ?? null,
    fees24hUsd: observation.fees24hUsd,
  });
}

function stableFeeAprPct(stableDailyFeesUsd: number | null, tvlUsd: number | null): number | null {
  if (stableDailyFeesUsd === null || !finitePositive(tvlUsd)) return null;
  const aprPct = (stableDailyFeesUsd / tvlUsd) * 365 * 100;
  return Number.isFinite(aprPct) && aprPct >= 0 ? aprPct : null;
}

const HOURS_PER_YEAR = 365 * 24;
const THIRTY_MINUTES_PER_HOUR = 2;

/** Measured fee/TVL ratio percent windows annualized to APR percent (min of windows). */
function measuredFeeTvlAprPct(observation: DlmmProPoolObservation): number | null {
  const rates: number[] = [];
  const ratio30m = observation.feeTvlRatio30mPct;
  if (ratio30m !== null && ratio30m !== undefined && Number.isFinite(ratio30m) && ratio30m >= 0) {
    rates.push(ratio30m * THIRTY_MINUTES_PER_HOUR * HOURS_PER_YEAR);
  }
  const ratio1h = observation.feeTvlRatio1hPct;
  if (ratio1h !== null && ratio1h !== undefined && Number.isFinite(ratio1h) && ratio1h >= 0) {
    rates.push(ratio1h * HOURS_PER_YEAR);
  }
  return rates.length === 0 ? null : Math.min(...rates);
}

/**
 * Opt-in measured fee basis for fee-scheduler-flagged pools: the live API
 * exposes `has_fee_scheduler` but no schedule curve, so admission stays
 * fail-closed (null fee schedule) unless this mode is armed, in which case
 * the measured short-window fee/TVL annualized drives the fee basis.
 */
function schedulerMeasuredFeeAprPct(
  observation: DlmmProPoolObservation,
  config: DlmmProPaperConfig,
): number | null {
  if (config.schedulerMeasuredFeeBasis !== true) return null;
  if (observation.feeSchedule !== null) return null;
  if (observation.hasFeeScheduler !== true) return null;
  const ratioApr = measuredFeeTvlAprPct(observation);
  if (ratioApr !== null) return ratioApr;
  return stableFeeAprPct(stableWindowedDailyFeesUsd(observation), observation.tvlUsd);
}

function dlmmProObservationView(
  observation: DlmmProPoolObservation,
  holdHorizonMs: number,
  nowMs: number,
  config?: DlmmProPaperConfig,
): ClmmPaperObservationView {
  const metrics = scheduledFeeMetrics(observation, holdHorizonMs, nowMs);
  const stableDailyFeesUsd = stableWindowedDailyFeesUsd(observation);
  const measuredBasisApr =
    config === undefined ? null : schedulerMeasuredFeeAprPct(observation, config);
  const admissionFeeAprPct = metrics.expectedFeeAprPct ?? measuredBasisApr;
  const accrualFees24hUsd =
    metrics.expectedFees24hUsd ?? (measuredBasisApr !== null ? stableDailyFeesUsd : null);
  const rankAprPct =
    stableFeeAprPct(stableDailyFeesUsd, observation.tvlUsd) ?? admissionFeeAprPct ?? undefined;
  return normalizeClmmPaperObservation({
    poolAddress: observation.poolAddress,
    priceNative: observation.priceNative,
    tvlUsd: observation.tvlUsd,
    // The scheduled expected fees stay the view's accrual base for legacy
    // two-sided rows; the honest measured base travels separately so only
    // live-mirror positions read it.
    fees24hUsd: accrualFees24hUsd,
    volume24hUsd: observation.volume24hUsd,
    feeAprPct: admissionFeeAprPct,
    poolAgeHours: observation.poolAgeHours,
    quotePriceUsd: observation.tokenYPriceUsd,
    stableDailyFeesUsd: stableDailyFeesUsd ?? undefined,
    rankAprPct,
  });
}

/**
 * Token-safety screen mirroring the live cycle's `freezeRefusal`: an explicit
 * blacklist rejects, and a non-SOL / non-stablecoin leg with a live freeze
 * authority that the provider did not verify rejects. Unknown metadata fails
 * open (the live screen only rejects on explicit evidence).
 */
function safetyAllowsEntry(
  observation: DlmmProPoolObservation,
  config: DlmmProPaperConfig,
): boolean {
  const safety = observation.safety;
  if (safety === undefined) return true;
  if (safety.blacklisted === true) return false;
  const stablecoinMints = config.stablecoinMints;
  const legs: ReadonlyArray<{
    readonly mint: string;
    readonly freezeDisabled: boolean | null;
    readonly verified: boolean | null;
  }> = [
    {
      mint: observation.tokenX.mint,
      freezeDisabled: safety.freezeDisabledX,
      verified: safety.verifiedX,
    },
    {
      mint: observation.tokenY.mint,
      freezeDisabled: safety.freezeDisabledY,
      verified: safety.verifiedY,
    },
  ];
  for (const leg of legs) {
    if (leg.mint === SOL_MINT || stablecoinMints?.has(leg.mint) === true) continue;
    if (leg.freezeDisabled === false && leg.verified !== true) return false;
  }
  return true;
}

export interface DlmmProCandidateKernelProjection {
  readonly is_venue: boolean;
  readonly price_pos: boolean;
  readonly tick_pos: boolean;
  readonly tick_int: boolean;
  readonly decimals_known: boolean;
  readonly schedule_known: boolean;
  readonly is_active: boolean;
  readonly eligible: boolean;
  readonly activation_known: boolean;
  readonly breaker_clear: boolean;
  readonly actions_clear: boolean;
  readonly safe: boolean;
  readonly tvl_known: boolean;
  readonly volume_pos: boolean;
  readonly fee_apr_known: boolean;
  readonly age_known: boolean;
  readonly sol_quote: boolean;
  readonly sol_quote_only: boolean;
  readonly volume30m_known: boolean;
  readonly fee_tvl30m_known: boolean;
  readonly fee_tvl1h_known: boolean;
  readonly base_fee_known: boolean;
  readonly launchpad_present: boolean;
  readonly require_launchpad: boolean;
  readonly has_fee_scheduler: boolean;
  readonly require_fee_scheduler: boolean;
  readonly tvl_cents: number;
  readonly fee_apr_hundredths: number;
  readonly age_seconds: number;
  readonly volume30m_cents: number;
  readonly fee_tvl30m_ppm: number;
  readonly fee_tvl1h_ppm: number;
  readonly base_fee_ppm: number;
  readonly now_ms: number;
  readonly activation_ms: number;
  readonly min_tvl_cents: number;
  readonly min_fee_apr_hundredths: number;
  readonly min_pool_age_seconds: number;
  readonly max_pool_age_seconds: number;
  readonly min_volume30m_cents: number;
  readonly min_fee_tvl30m_ppm: number;
  readonly min_fee_tvl1h_ppm: number;
  readonly min_base_fee_ppm: number;
}

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/** Conservative downward quantization: an off-grid value never rounds up past a floor. */
function usdCents(value: number | null | undefined): number {
  const finite = finiteNonNegativeOrNull(value);
  return finite === null ? 0 : Math.floor(finite * 100 + 1e-6);
}

function floorUsdCents(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.ceil(value * 100 - 1e-6));
}

function ageSeconds(value: number | null | undefined): number {
  const finite = finiteNonNegativeOrNull(value);
  return finite === null ? 0 : Math.floor(finite * 3_600 + 1e-6);
}

/** Minimum-age floor rounds up; the age ceiling rounds down (both stricter off-grid). */
function floorAgeSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.ceil(value * 3_600 - 1e-6));
}

function ceilingAgeSeconds(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.floor(value * 3_600 + 1e-6));
}

function floorPercentHundredths(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.ceil(value * 100 - 1e-6));
}

function percentPpm(value: number | null | undefined): number {
  const finite = finiteNonNegativeOrNull(value);
  return finite === null ? 0 : Math.floor(finite * 10_000 + 1e-6);
}

function floorPercentPpm(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.max(1, Math.ceil(value * 10_000 - 1e-6));
}

/**
 * Project the DLMM Pro observation + config to the integer-exact Blood
 * `dlmm_pro_candidate_admitted` inputs. Floats (API USD/TVL/volume, fee-TVL
 * ratios, age hours) are converted to the kernel's integer grid here; unknown
 * optional fields project to `*_known = false` so an armed floor fails closed.
 */
// oxlint-disable-next-line complexity -- host projection of every observation/config guard to its kernel field.
export function projectDlmmProCandidateKernel(
  observation: DlmmProPoolObservation,
  config: DlmmProPaperConfig,
  nowMs: number,
): DlmmProCandidateKernelProjection {
  const view = dlmmProObservationView(observation, config.holdHorizonMs, nowMs, config);
  const feeApr = finiteNonNegativeOrNull(view.feeAprPct);
  const ageHours = finiteNonNegativeOrNull(view.poolAgeHours);
  const volume30m = finiteNonNegativeOrNull(observation.volume30mUsd);
  const feeTvl30m = finiteNonNegativeOrNull(observation.feeTvlRatio30mPct);
  const feeTvl1h = finiteNonNegativeOrNull(observation.feeTvlRatio1hPct);
  const baseFee = finiteNonNegativeOrNull(observation.baseFeePct);
  const activationMs =
    observation.activationTimeMs !== null &&
    Number.isFinite(observation.activationTimeMs) &&
    observation.activationTimeMs >= 0
      ? Math.round(observation.activationTimeMs)
      : 0;
  const hasFeeScheduler = observation.hasFeeScheduler === true;
  const scheduleKnown =
    observation.feeSchedule !== null ||
    (config.schedulerMeasuredFeeBasis === true && hasFeeScheduler);
  const launchpad = observation.launchpad;
  return {
    is_venue: observation.venue === "meteora-dlmm-pro",
    price_pos: finitePositive(observation.priceNative),
    tick_pos: finitePositive(observation.tickSpacing),
    tick_int: observation.currentTick !== null && Number.isSafeInteger(observation.currentTick),
    decimals_known: observation.tokenX.decimals !== null && observation.tokenY.decimals !== null,
    schedule_known: scheduleKnown,
    is_active: observation.isActive === true,
    eligible: observation.poolEnterEligibility.eligible === true,
    activation_known:
      observation.activationTimeMs !== null && Number.isFinite(observation.activationTimeMs),
    breaker_clear: observation.circuitBreakerTripped === false,
    actions_clear: observation.actionsDisabled === false,
    safe: safetyAllowsEntry(observation, config),
    tvl_known: view.tvlUsd !== null,
    volume_pos: view.volume24hUsd !== null && view.volume24hUsd > 0,
    fee_apr_known: feeApr !== null,
    age_known: ageHours !== null,
    sol_quote: observation.tokenY.mint === SOL_MINT,
    sol_quote_only: config.solQuoteOnly === true,
    volume30m_known: volume30m !== null,
    fee_tvl30m_known: feeTvl30m !== null,
    fee_tvl1h_known: feeTvl1h !== null,
    base_fee_known: baseFee !== null,
    launchpad_present: launchpad !== null && launchpad !== undefined && launchpad.trim().length > 0,
    require_launchpad: config.requireLaunchpad === true,
    has_fee_scheduler: hasFeeScheduler,
    require_fee_scheduler: config.requireFeeScheduler === true,
    tvl_cents: usdCents(view.tvlUsd),
    fee_apr_hundredths: feeApr === null ? 0 : Math.floor(feeApr * 100 + 1e-6),
    age_seconds: ageSeconds(ageHours),
    volume30m_cents: usdCents(volume30m),
    fee_tvl30m_ppm: percentPpm(feeTvl30m),
    fee_tvl1h_ppm: percentPpm(feeTvl1h),
    base_fee_ppm: percentPpm(baseFee),
    now_ms: Math.max(0, Math.round(Number.isFinite(nowMs) ? nowMs : 0)),
    activation_ms: activationMs,
    min_tvl_cents: floorUsdCents(config.minTvlUsd),
    min_fee_apr_hundredths: floorPercentHundredths(config.minFeeAprPct),
    min_pool_age_seconds: floorAgeSeconds(config.minPoolAgeHours),
    max_pool_age_seconds: ceilingAgeSeconds(config.maxPoolAgeHours),
    min_volume30m_cents: floorUsdCents(config.minVolume30mUsd),
    min_fee_tvl30m_ppm: floorPercentPpm(config.minFeeTvl30mPct),
    min_fee_tvl1h_ppm: floorPercentPpm(config.minFeeTvl1hPct),
    min_base_fee_ppm: floorPercentPpm(config.minBaseFeePct),
  };
}

function alignedTicksForBand(
  observation: DlmmProPoolObservation,
  band: { readonly lowerPrice: number; readonly upperPrice: number },
): { readonly lowerTick: number; readonly upperTick: number } | null {
  return alignedTickRangeForPriceBand({
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    tickSpacing: observation.tickSpacing,
    decimalsX: observation.tokenX.decimals,
    decimalsY: observation.tokenY.decimals,
  });
}

interface DlmmProPaperEntryGeometry {
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly lowerTick: number | null;
  readonly upperTick: number | null;
}

/**
 * The two-sided straddle live opens on non-SOL-quoted pools: a symmetric price
 * band around the active price, tick-aligned when the grid allows.
 */
function straddleEntryGeometry(
  observation: DlmmProPoolObservation,
  price: number,
  rangeHalfWidthPct: number,
): DlmmProPaperEntryGeometry | null {
  const band = priceBandAround(price, rangeHalfWidthPct);
  if (band === null) return null;
  const alignedTicks = alignedTicksForBand(observation, band);
  return {
    lowerPrice: band.lowerPrice,
    upperPrice: band.upperPrice,
    lowerTick: alignedTicks?.lowerTick ?? null,
    upperTick: alignedTicks?.upperTick ?? null,
  };
}

/**
 * The below-market single-sided SOL bid live opens on SOL-quoted pools:
 * strictly below the active tick, recording the exact live ticks and the
 * human prices they encode. Null when the grid/decimals make the live band
 * impossible (live refuses ENTER in the same cases).
 */
function liveMirrorEntryGeometry(
  observation: DlmmProPoolObservation,
  price: number,
  rangeHalfWidthPct: number,
): DlmmProPaperEntryGeometry | null {
  const currentTick = observation.currentTick;
  const tickSpacing = observation.tickSpacing;
  if (currentTick === null || !Number.isSafeInteger(currentTick)) return null;
  if (!finitePositive(tickSpacing)) return null;
  const range = belowMarketQuoteRange({
    priceNative: price,
    currentTick,
    tickSpacing,
    halfWidthPct: rangeHalfWidthPct,
    decimalsX: observation.tokenX.decimals,
    decimalsY: observation.tokenY.decimals,
  });
  if (range === null) return null;
  return {
    lowerPrice: range.lowerPrice,
    upperPrice: range.upperPrice,
    lowerTick: range.lowerTick,
    upperTick: range.upperTick,
  };
}

/**
 * A live-mirror position is a SOL-quoted band opened strictly BELOW the
 * recorded entry tick (`entryTick` is the active tick at ENTER). Legacy rows
 * (the earlier two-sided straddle at market) fail this predicate and keep the
 * shared mark, so existing books stay readable until reset.
 */
function isLiveMirrorSingleSidedY(
  position: Pick<
    DlmmProPaperPositionRecord,
    "tokenYMint" | "entryTick" | "lowerTick" | "upperTick"
  >,
): boolean {
  return (
    position.tokenYMint === SOL_MINT &&
    position.entryTick !== null &&
    position.lowerTick !== null &&
    position.upperTick !== null &&
    Number.isSafeInteger(position.entryTick) &&
    Number.isSafeInteger(position.lowerTick) &&
    Number.isSafeInteger(position.upperTick) &&
    position.lowerTick < position.upperTick &&
    position.upperTick < position.entryTick
  );
}

/** Measured entry overhead live pays on every funded DLMM Pro entry. */
const DLMM_PRO_PAPER_ENTRY_OVERHEAD_SOL = 0.005;
/** Finite fallback (~0.005 SOL at a typical SOL price) when SOL is unpriceable. */
const DLMM_PRO_PAPER_ENTRY_OVERHEAD_FALLBACK_USD = 0.3;

/**
 * Live entry overhead in USD. A SOL-quoted position stores the entry SOL
 * price on `entryQuotePriceUsd`; elsewhere the SOL price is unavailable to the
 * paper row, so the finite `$0.30` fallback applies (never a fabricated SOL
 * price).
 */
function dlmmProPaperEntryOverheadUsd(position: DlmmProPaperPositionRecord): number {
  const entrySolPriceUsd =
    position.tokenYMint === SOL_MINT && finitePositive(position.entryQuotePriceUsd)
      ? position.entryQuotePriceUsd
      : null;
  if (entrySolPriceUsd === null) return DLMM_PRO_PAPER_ENTRY_OVERHEAD_FALLBACK_USD;
  const overheadUsd = DLMM_PRO_PAPER_ENTRY_OVERHEAD_SOL * entrySolPriceUsd;
  return Number.isFinite(overheadUsd) && overheadUsd > 0
    ? overheadUsd
    : DLMM_PRO_PAPER_ENTRY_OVERHEAD_FALLBACK_USD;
}

function entryFeeRatePpm(feePctNow: number | null): number | null {
  return feePctNow !== null && Number.isFinite(feePctNow) ? Math.round(feePctNow * 10_000) : null;
}

function buildDlmmProPaperPosition(
  observation: DlmmProPoolObservation,
  view: ClmmPaperObservationView,
  config: ClmmPaperConfig,
  holdHorizonMs: number,
  now: number,
  makePositionId: (poolAddress: string) => string,
): DlmmProPaperPositionRecord | null {
  const price = view.priceNative;
  if (!finitePositive(price) || !finitePositive(config.entrySizeUsd)) return null;
  // SOL-quoted pools mirror live's single-sided below-market SOL bid; every
  // other pool keeps live's two-sided straddle at market.
  const geometry =
    observation.tokenY.mint === SOL_MINT
      ? liveMirrorEntryGeometry(observation, price, config.rangeHalfWidthPct)
      : straddleEntryGeometry(observation, price, config.rangeHalfWidthPct);
  if (geometry === null) return null;
  const { lowerPrice, upperPrice, lowerTick, upperTick } = geometry;
  const metrics = scheduledFeeMetrics(observation, holdHorizonMs, now);
  const feePctNow = feePctAtTime(observation.feeSchedule, observation.activationTimeMs, now);
  return {
    positionId: makePositionId(observation.poolAddress),
    poolAddress: observation.poolAddress,
    venue: "meteora-dlmm-pro",
    pairName: observation.pairName,
    tokenXMint: observation.tokenX.mint,
    tokenXSymbol: observation.tokenX.symbol,
    tokenXDecimals: observation.tokenX.decimals,
    tokenYMint: observation.tokenY.mint,
    tokenYSymbol: observation.tokenY.symbol,
    tokenYDecimals: observation.tokenY.decimals,
    entryPriceNative: price,
    entryQuotePriceUsd: view.quotePriceUsd,
    entryTick: observation.currentTick,
    lowerTick,
    upperTick,
    tickSpacing: finitePositive(observation.tickSpacing) ? observation.tickSpacing : null,
    lowerPrice,
    upperPrice,
    depositedUsd: config.entrySizeUsd,
    currentValueUsd: config.entrySizeUsd,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: metrics.expectedFeeAprPct ?? view.feeAprPct,
    entryTvlUsd: observation.tvlUsd ?? 0,
    entryFeeRatePpm: entryFeeRatePpm(feePctNow),
    entryPoolAgeHours: observation.poolAgeHours,
    openedAt: now,
    lastAccruedAt: now,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    peakEquityUsd: null,
  };
}

/**
 * Lane mark: a live-mirror below-market quote-only bid is valued with the
 * exact single-sided-Y curve (100% SOL above the band, full X downside below
 * it); legacy two-sided rows keep the shared concentrated-LP mark.
 */
function dlmmProPaperMarkValueUsd(
  position: DlmmProPaperPositionRecord,
  view: ClmmPaperObservationView,
  currentPrice: number,
): number {
  if (isLiveMirrorSingleSidedY(position)) {
    return computeClmmSingleSidedYValueUsd({
      depositedUsd: position.depositedUsd,
      lowerPrice: position.lowerPrice,
      upperPrice: position.upperPrice,
      currentPrice,
      entryQuotePriceUsd: position.entryQuotePriceUsd,
      currentQuotePriceUsd: view.quotePriceUsd,
    });
  }
  return computeClmmLpValueUsd({
    depositedUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    entryQuotePriceUsd: position.entryQuotePriceUsd,
    currentQuotePriceUsd: view.quotePriceUsd,
  });
}

/** Honest daily fee base: measured stable windows for a live-mirror row, scheduled base otherwise. */
function dlmmProPaperDailyFeesUsd(
  position: DlmmProPaperPositionRecord,
  view: ClmmPaperObservationView,
): number {
  return isLiveMirrorSingleSidedY(position)
    ? (view.stableDailyFeesUsd ?? view.fees24hUsd ?? 0)
    : (view.fees24hUsd ?? 0);
}

/**
 * Lane accrual: the honest flat TVL share (no concentration multiplier),
 * strictly in range. A live-mirror position books the measured stable windowed
 * daily fee when the API publishes windows; legacy rows keep the scheduled
 * expected base. The fee is then attributed to its DLMM Pro output token and
 * valued at that token's observation price (see
 * `resolveDlmmProOutputTokenFee`): on a dump the fee is quote cash and does not
 * depreciate with the crashing X mark, while an unpriced output token credits
 * nothing.
 */
function dlmmProPaperFeeAccrualUsd(
  position: DlmmProPaperPositionRecord,
  view: ClmmPaperObservationView,
  config: ClmmPaperConfig,
  currentPrice: number,
  elapsedMs: number,
  observation: DlmmProPoolObservation | undefined,
): number {
  const baseAccrualUsd = computeClmmPaperFlatFeeAccrual({
    fees24hUsd: dlmmProPaperDailyFeesUsd(position, view),
    poolTvlUsd: view.tvlUsd ?? 0,
    positionSizeUsd: position.depositedUsd,
    entryPrice: position.entryPriceNative,
    lowerPrice: position.lowerPrice,
    upperPrice: position.upperPrice,
    currentPrice,
    elapsedMs,
    refreshIntervalMs: config.refreshIntervalMs,
  });
  if (!(baseAccrualUsd > 0)) return 0;
  return resolveDlmmProOutputTokenFee({
    baseAccrualUsd,
    collectFeeMode: dlmmProFeeCollectModeOf(observation?.collectFeeMode),
    direction: dlmmProFeePriceDirection(position, currentPrice),
    tokenXPriceUsd: observation?.tokenXPriceUsd ?? null,
    tokenYPriceUsd: observation?.tokenYPriceUsd ?? view.quotePriceUsd,
  }).accrualUsd;
}

function defaultPositionId(poolAddress: string): string {
  return `dlmm-pro-paper-${poolAddress}-${randomUUID()}`;
}

/**
 * Advance the paper-only DLMM Pro book by one refresh with explicit candidate
 * admission and max-hold verdicts: mark/accrue/exits for open positions, then
 * open qualified candidates while slots and virtual cash remain. Pure: returns
 * rows to persist; the caller owns DB writes and logging.
 */
function runDlmmProPaperLane(
  input: EvaluateDlmmProPaperLaneInput,
  candidateVerdicts: ReadonlyMap<string, boolean>,
  timeboxDue: ReadonlyMap<string, boolean>,
): DlmmProPaperLaneChanges {
  const config = input.config;
  const evaluationNow = input.now;
  const observationsByPool = new Map<string, DlmmProPoolObservation>();
  for (const observation of input.observations) {
    observationsByPool.set(observation.poolAddress, observation);
  }
  const adapter: ClmmPaperLaneAdapter<DlmmProPoolObservation, DlmmProPaperPositionRecord> = {
    viewObservation: (observation) =>
      dlmmProObservationView(observation, config.holdHorizonMs, evaluationNow, config),
    isCandidate: (observation) => candidateVerdicts.get(observation.poolAddress) === true,
    timeboxDue: (position) => timeboxDue.get(position.positionId),
    buildPosition: (observation, view, laneConfig, now, makePositionId) =>
      buildDlmmProPaperPosition(
        observation,
        view,
        laneConfig,
        config.holdHorizonMs,
        now,
        makePositionId,
      ),
    markValueUsd: dlmmProPaperMarkValueUsd,
    feeAccrualUsd: (position, view, laneConfig, currentPrice, elapsedMs) =>
      dlmmProPaperFeeAccrualUsd(
        position,
        view,
        laneConfig,
        currentPrice,
        elapsedMs,
        observationsByPool.get(position.poolAddress),
      ),
    entryOverheadUsd: dlmmProPaperEntryOverheadUsd,
  };
  return evaluateClmmPaperLane({
    now: input.now,
    config,
    positions: input.positions,
    observations: input.observations,
    makePositionId: input.makePositionId ?? defaultPositionId,
    adapter,
  });
}

export function summarizeDlmmProPaperBook(
  positions: ReadonlyArray<DlmmProPaperPositionRecord>,
): DlmmProPaperBookSummary {
  return summarizeClmmPaperBook(positions);
}

/**
 * DLMM Pro paper candidate admission, Blood primary (`clmm-paper` family's
 * `dlmm_pro_candidate_admitted`). Failure policy: fail closed — an unavailable
 * or malformed kernel admits no new candidates.
 */
async function evaluateDlmmProPaperCandidatesKernel(
  observations: ReadonlyArray<DlmmProPoolObservation>,
  config: DlmmProPaperConfig,
  nowMs: number,
  deps: DlmmProPaperKernelDeps = {},
): Promise<ReadonlyMap<string, boolean>> {
  const unique = new Map<string, DlmmProPoolObservation>();
  for (const observation of observations) {
    unique.set(observation.poolAddress, observation);
  }
  const rows = [...unique.values()].map((observation) => ({
    name: observation.poolAddress,
    ...projectDlmmProCandidateKernel(observation, config, nowMs),
    expected_admitted: false,
  }));
  return evaluateClmmPaperVerdictRows("dlmm_pro_candidates", rows, deps);
}

/**
 * DLMM Pro paper max-hold (timebox) predicate, Blood primary
 * (`clmm_timebox_hit`) with the exact host comparison as the documented
 * worker-absent fallback. The kernel timebox boundary is quantized
 * conservatively (age floored, max-hold ceilinged) so an off-grid max-hold
 * never closes a position early.
 */
async function evaluateDlmmProPaperMaxHoldKernel(
  positions: ReadonlyArray<DlmmProPaperPositionRecord>,
  now: number,
  config: DlmmProPaperConfig,
  deps: DlmmProPaperKernelDeps = {},
): Promise<ReadonlyMap<string, boolean>> {
  const due = new Map<string, boolean>();
  if (!Number.isFinite(now) || !Number.isFinite(config.maxHoldMs)) return due;
  const entries = positions.filter(
    (position) => position.closedAt === null && Number.isFinite(position.openedAt),
  );
  if (entries.length === 0) return due;
  const maxHoldMs = config.maxHoldMs > 0 ? Math.max(1, Math.ceil(config.maxHoldMs - 1e-6)) : 0;
  const rows = entries.map((position) => ({
    name: position.positionId,
    age_ms: Math.max(0, Math.floor(now - position.openedAt + 1e-6)),
    max_hold_ms: maxHoldMs,
    expected_hit: false,
  }));
  const verdicts = await evaluateClmmPaperVerdictRows("dlmm_pro_max_holds", rows, deps);
  for (const position of entries) {
    const verdict = verdicts.get(position.positionId);
    due.set(
      position.positionId,
      verdict ?? Math.max(now - position.openedAt, 0) >= config.maxHoldMs,
    );
  }
  return due;
}

/**
 * Advance the paper-only DLMM Pro book by one refresh: mark/accrue/exits for
 * open positions, then open qualified candidates while slots and virtual cash
 * remain. Candidate admission and max-hold verdicts are evaluated Blood
 * primary; a kernel outage fails admission closed and keeps marks/exits local.
 */
export async function evaluateDlmmProPaperLane(
  input: EvaluateDlmmProPaperLaneInput,
  deps: DlmmProPaperKernelDeps = {},
): Promise<DlmmProPaperLaneChanges> {
  const candidateVerdicts = await evaluateDlmmProPaperCandidatesKernel(
    input.observations,
    input.config,
    input.now,
    deps,
  );
  const timeboxDue = await evaluateDlmmProPaperMaxHoldKernel(
    input.positions,
    input.now,
    input.config,
    deps,
  );
  return runDlmmProPaperLane(input, candidateVerdicts, timeboxDue);
}

/**
 * Effect bridge for the kernel paper-lane refresh: a rejected worker promise
 * still evaluates marks/exits with fail-closed admission (no new entry).
 */
export function evaluateDlmmProPaperLaneWithKernelsEffect(
  input: EvaluateDlmmProPaperLaneInput,
  deps: DlmmProPaperKernelDeps = {},
): Effect.Effect<DlmmProPaperLaneChanges> {
  return Effect.tryPromise({
    try: () => evaluateDlmmProPaperLane(input, deps),
    catch: (error) => new Error(String(error)),
  }).pipe(Effect.catch(() => Effect.sync(() => runDlmmProPaperLane(input, new Map(), new Map()))));
}
