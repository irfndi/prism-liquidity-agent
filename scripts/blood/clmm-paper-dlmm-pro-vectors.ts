// Shared DLMM Pro paper vectors for the clmm-paper Blood fixture generator,
// parity check and Lean twin. Mirrors the #1193 filter matrix (owner, access,
// safety, market floors, fast-window/launch filters).
import type { DlmmProPoolObservation } from "../../engine/contracts/market-and-external.js";
import type { DlmmProPaperConfig } from "../../engine/dlmm-pro-paper-service.js";
import type { FeeSchedule } from "../../engine/pool-kind.js";

export const DLMM_PRO_NOW = Date.parse("2026-12-15T00:00:00Z");
export const DLMM_PRO_SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

export const DLMM_PRO_FEE_SCHEDULE: FeeSchedule = {
  mode: "fixed",
  cliffFeePct: 1,
  floorFeePct: 1,
};

export function dlmmProConfig(overrides: Partial<DlmmProPaperConfig> = {}): DlmmProPaperConfig {
  return {
    portfolioUsd: 1_000,
    entrySizeUsd: 100,
    maxOpenPositions: 1,
    refreshIntervalMs: 10_000,
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    rangeHalfWidthPct: 0.15,
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    maxHoldMs: 12 * 3_600_000,
    holdHorizonMs: 12 * 3_600_000,
    maxPoolAgeHours: 0,
    solQuoteOnly: false,
    minVolume30mUsd: 0,
    minFeeTvl30mPct: 0,
    minFeeTvl1hPct: 0,
    minBaseFeePct: 0,
    requireLaunchpad: false,
    requireFeeScheduler: false,
    schedulerMeasuredFeeBasis: false,
    ...overrides,
  };
}

export function dlmmProObservation(
  overrides: Partial<DlmmProPoolObservation> = {},
): DlmmProPoolObservation {
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: "DlmmProParityPool111111111111111111111111",
    pairName: "BONK/USDC",
    tokenX: { mint: BONK_MINT, symbol: "BONK", decimals: 6 },
    tokenY: { mint: USDC_MINT, symbol: "USDC", decimals: 6 },
    priceNative: 100,
    currentTick: 0,
    tickSpacing: 4,
    spacingBps: 4,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 500,
    volume30mUsd: 25_000,
    volume1hUsd: 50_000,
    feeTvlRatio30mPct: 12,
    feeTvlRatio1hPct: 8,
    hasFeeScheduler: false,
    feeSchedulerActive: false,
    launchpad: "pump.fun",
    baseFeePct: 3,
    feeSchedule: DLMM_PRO_FEE_SCHEDULE,
    activationTimeMs: DLMM_PRO_NOW - 96 * 3_600_000,
    isActive: true,
    circuitBreakerTripped: false,
    actionsDisabled: false,
    poolEnterEligibility: { eligible: true, reasons: [] },
    supportsNativeLimitOrders: true,
    feePctNow: 1,
    expectedAverageFeePct: 1,
    expectedFeeAprPct: 73,
    expectedFees24hUsd: 1_000,
    tokenXPriceUsd: 0.01,
    tokenYPriceUsd: 1,
    poolCreatedAtMs: DLMM_PRO_NOW - 96 * 3_600_000,
    poolAgeHours: 96,
    observedAt: DLMM_PRO_NOW,
    holdHorizonMs: 12 * 3_600_000,
    statsSource: "dlmm-pro-api",
    warnings: [],
    ...overrides,
  };
}

const solQuoted = dlmmProObservation({
  tokenY: { mint: DLMM_PRO_SOL_MINT, symbol: "SOL", decimals: 9 },
});

const schedulerMeasured = dlmmProObservation({
  feeSchedule: null,
  hasFeeScheduler: true,
  expectedAverageFeePct: null,
  expectedFeeAprPct: null,
  expectedFees24hUsd: null,
  feeTvlRatio30mPct: 1,
  feeTvlRatio1hPct: 2,
});

export interface DlmmProCandidateVector {
  readonly name: string;
  readonly observation: DlmmProPoolObservation;
  readonly config: DlmmProPaperConfig;
  readonly now: number;
}

export const DLMM_PRO_CANDIDATE_VECTORS: ReadonlyArray<DlmmProCandidateVector> = [
  { name: "base", observation: dlmmProObservation(), config: dlmmProConfig(), now: DLMM_PRO_NOW },
  {
    name: "price_unknown",
    observation: dlmmProObservation({ priceNative: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "price_zero",
    observation: dlmmProObservation({ priceNative: 0 }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "tick_spacing_unknown",
    observation: dlmmProObservation({ tickSpacing: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "current_tick_fractional",
    observation: dlmmProObservation({ currentTick: 1.5 }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "decimals_unknown",
    observation: dlmmProObservation({
      tokenX: { mint: BONK_MINT, symbol: "BONK", decimals: null },
    }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "schedule_unknown",
    observation: dlmmProObservation({
      feeSchedule: null,
      expectedAverageFeePct: null,
      expectedFeeAprPct: null,
      expectedFees24hUsd: null,
    }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "schedule_unknown_scheduler_basis",
    observation: schedulerMeasured,
    config: dlmmProConfig({ schedulerMeasuredFeeBasis: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "schedule_unknown_scheduler_no_basis",
    observation: schedulerMeasured,
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "inactive",
    observation: dlmmProObservation({ isActive: false }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "active_unknown",
    observation: dlmmProObservation({ isActive: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "not_eligible",
    observation: dlmmProObservation({
      poolEnterEligibility: { eligible: false, reasons: ["not eligible"] },
    }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "activation_unknown",
    observation: dlmmProObservation({ activationTimeMs: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "activation_future",
    observation: dlmmProObservation({ activationTimeMs: DLMM_PRO_NOW + 60_000 }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "breaker_tripped",
    observation: dlmmProObservation({ circuitBreakerTripped: true }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "breaker_unknown",
    observation: dlmmProObservation({ circuitBreakerTripped: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "actions_disabled",
    observation: dlmmProObservation({ actionsDisabled: true }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "actions_unknown",
    observation: dlmmProObservation({ actionsDisabled: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "safety_blacklisted",
    observation: dlmmProObservation({
      safety: {
        blacklisted: true,
        verifiedX: true,
        verifiedY: true,
        freezeDisabledX: false,
        freezeDisabledY: false,
      },
    }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "safety_freeze_unverified",
    observation: dlmmProObservation({
      safety: {
        blacklisted: false,
        verifiedX: null,
        verifiedY: true,
        freezeDisabledX: false,
        freezeDisabledY: false,
      },
    }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "tvl_unknown",
    observation: dlmmProObservation({ tvlUsd: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "tvl_low",
    observation: dlmmProObservation({ tvlUsd: 10_000 }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "volume24_unknown",
    observation: dlmmProObservation({ volume24hUsd: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "volume24_zero",
    observation: dlmmProObservation({ volume24hUsd: 0 }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "age_unknown",
    observation: dlmmProObservation({ poolAgeHours: null, poolCreatedAtMs: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "age_low",
    observation: dlmmProObservation({ poolAgeHours: 1 }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "max_age_armed_old",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ maxPoolAgeHours: 24 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "max_age_armed_at_ceiling",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ maxPoolAgeHours: 96 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "max_age_armed_unknown",
    observation: dlmmProObservation({ poolAgeHours: null, poolCreatedAtMs: null }),
    config: dlmmProConfig({ maxPoolAgeHours: 24 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "sol_quote_only_usdc",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ solQuoteOnly: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "sol_quote_only_sol",
    observation: solQuoted,
    config: dlmmProConfig({ solQuoteOnly: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "volume30m_pass",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ minVolume30mUsd: 20_000 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "volume30m_fail",
    observation: dlmmProObservation({ volume30mUsd: 19_999 }),
    config: dlmmProConfig({ minVolume30mUsd: 20_000 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "volume30m_unknown",
    observation: dlmmProObservation({ volume30mUsd: null }),
    config: dlmmProConfig({ minVolume30mUsd: 20_000 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "fee_tvl30m_pass",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ minFeeTvl30mPct: 10 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "fee_tvl30m_fail",
    observation: dlmmProObservation({ feeTvlRatio30mPct: 9 }),
    config: dlmmProConfig({ minFeeTvl30mPct: 10 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "fee_tvl30m_unknown",
    observation: dlmmProObservation({ feeTvlRatio30mPct: null }),
    config: dlmmProConfig({ minFeeTvl30mPct: 10 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "fee_tvl1h_pass",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ minFeeTvl1hPct: 8 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "fee_tvl1h_fail",
    observation: dlmmProObservation({ feeTvlRatio1hPct: 7 }),
    config: dlmmProConfig({ minFeeTvl1hPct: 8 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "fee_tvl1h_unknown",
    observation: dlmmProObservation({ feeTvlRatio1hPct: null }),
    config: dlmmProConfig({ minFeeTvl1hPct: 8 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "base_fee_pass",
    observation: dlmmProObservation(),
    config: dlmmProConfig({ minBaseFeePct: 2 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "base_fee_fail",
    observation: dlmmProObservation({ baseFeePct: 1 }),
    config: dlmmProConfig({ minBaseFeePct: 2 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "base_fee_unknown",
    observation: dlmmProObservation({ baseFeePct: null }),
    config: dlmmProConfig({ minBaseFeePct: 2 }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "require_launchpad_present",
    observation: dlmmProObservation({ launchpad: "pump.fun" }),
    config: dlmmProConfig({ requireLaunchpad: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "require_launchpad_missing",
    observation: dlmmProObservation({ launchpad: null }),
    config: dlmmProConfig({ requireLaunchpad: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "require_launchpad_blank",
    observation: dlmmProObservation({ launchpad: "  " }),
    config: dlmmProConfig({ requireLaunchpad: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "require_fee_scheduler_true",
    observation: dlmmProObservation({ hasFeeScheduler: true }),
    config: dlmmProConfig({ requireFeeScheduler: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "require_fee_scheduler_false",
    observation: dlmmProObservation({ hasFeeScheduler: false }),
    config: dlmmProConfig({ requireFeeScheduler: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "require_fee_scheduler_unknown",
    observation: dlmmProObservation({ hasFeeScheduler: null }),
    config: dlmmProConfig({ requireFeeScheduler: true }),
    now: DLMM_PRO_NOW,
  },
  {
    name: "defaults_unknown_short_windows",
    observation: dlmmProObservation({ volume30mUsd: null, feeTvlRatio30mPct: null }),
    config: dlmmProConfig(),
    now: DLMM_PRO_NOW,
  },
  {
    name: "combined_filters_pass",
    observation: dlmmProObservation({
      ...solQuoted,
      poolCreatedAtMs: DLMM_PRO_NOW - 2 * 3_600_000,
      activationTimeMs: DLMM_PRO_NOW - 2 * 3_600_000,
      poolAgeHours: 2,
      tokenY: { mint: DLMM_PRO_SOL_MINT, symbol: "SOL", decimals: 9 },
      launchpad: "pump.fun",
      hasFeeScheduler: true,
    }),
    config: dlmmProConfig({
      minPoolAgeHours: 0,
      maxPoolAgeHours: 3,
      solQuoteOnly: true,
      minVolume30mUsd: 25_000,
      minFeeTvl30mPct: 10,
      minFeeTvl1hPct: 8,
      minBaseFeePct: 2,
      requireLaunchpad: true,
      requireFeeScheduler: true,
    }),
    now: DLMM_PRO_NOW,
  },
];

export interface DlmmProMaxHoldVector {
  readonly name: string;
  readonly ageMs: number;
  readonly maxHoldMs: number;
}

export const DLMM_PRO_MAX_HOLD_VECTORS: ReadonlyArray<DlmmProMaxHoldVector> = [
  { name: "minute_short_of_half_hour", ageMs: 29 * 60_000, maxHoldMs: 30 * 60_000 },
  { name: "at_half_hour", ageMs: 30 * 60_000, maxHoldMs: 30 * 60_000 },
  { name: "past_half_hour", ageMs: 30 * 60_000 + 1, maxHoldMs: 30 * 60_000 },
  { name: "zero_age", ageMs: 0, maxHoldMs: 1 },
  { name: "zero_hold", ageMs: 0, maxHoldMs: 0 },
];
