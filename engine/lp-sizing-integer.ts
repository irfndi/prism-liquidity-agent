/**
 * Integer micro-USD / basis-point twin of the two opt-in LP sizing ceilings in
 * `engine/lp-position-sizing.ts`:
 *
 * - `computeRiskBudgetSizeUsd` — a stop-loss risk budget cap
 *   `min(equity, (floor(equity × riskBps / 10000) − overhead) × 10000 / lossBps)`
 * - `computeFractionalKellyScale` — a ledger-edge throttle in `[minScale, 1]`
 *
 * This module is the TypeScript oracle for the `risk-budget-kelly` Blood family
 * and the Lean `risk_budget_kelly` kernel. It quantizes the float inputs once
 * (micro-USD / bps) and then computes with exact `bigint` integer arithmetic,
 * so the three legs agree bit for bit. The float functions stay the caller of
 * record in the synchronous entry-sizing path; the bridge
 * (`engine/blood-lp-sizing-kernels.ts`) dispatches this oracle as the parity
 * reference and the worker-absent fallback.
 *
 * Safety contract (proved in Lean and replayed against Blood):
 *
 * - `kellyMultiplierBps <= 10000` always — Kelly can only shrink, never inflate.
 * - `finalSizeMicroUsd <= staticCeilingMicro` always — no path exceeds the
 *   caller's configured hard ticket ceiling.
 * - `finalSizeMicroUsd <= riskBudgetSizeMicro` always.
 * - A tighter static ceiling never produces a larger final size (monotone).
 * - An insufficient sample or a non-positive edge never inflates above 10000 bps.
 *
 * Domain: every operand is non-negative and at most `MAX_KERNEL_MICRO` for USD
 * fields / `MAX_KERNEL_BPS` for rates, so the Blood u64 arithmetic cannot
 * overflow (`equity × riskBps` stays below `u64::MAX`).
 */
import type { FractionalKellyInput, RiskBudgetInput } from "./lp-position-sizing.js";

const BPS_DENOMINATOR = 10_000n;
const MICRO_USD_PER_USD = 1_000_000;
const MAX_MULTIPLIER_BPS = 10_000n;
const KELLY_FRACTION_MIN_BPS = 500n;
const KELLY_FRACTION_MAX_BPS = 5_000n;
const KELLY_MIN_SAMPLES_DEFAULT = 20;
const KELLY_MIN_SCALE_BPS = 2_500n;
const KELLY_MAX_SCALE_BPS = 10_000n;
/** $1M in micro-USD: far above every measured ticket, still u64-safe. */
const MAX_KERNEL_MICRO = 1_000_000_000_000n;
/** 10000 bps = 100%; rates above this are clamped by the kernel, never trusted. */
const MAX_KERNEL_BPS = 10_000n;
/** Absorbs binary-float noise on exact-decimal config values. */
const GRID_EPSILON = 1e-6;

export interface LpSizingIntegerInput {
  readonly equityMicro: bigint;
  readonly staticCeilingMicro: bigint;
  readonly riskBudgetBps: bigint;
  readonly stopLossBps: bigint;
  readonly roundTripCostBps: bigint;
  readonly fixedOverheadMicro: bigint;
  readonly winRateBps: bigint;
  readonly avgWinBps: bigint;
  readonly avgLossBps: bigint;
  readonly kellyFractionBps: bigint;
  readonly sampleCount: bigint;
  readonly minSamples: bigint;
  readonly minScaleBps: bigint;
  readonly maxScaleBps: bigint;
}

export interface LpSizingIntegerResult {
  readonly riskBudgetSizeMicroUsd: bigint;
  readonly kellyMultiplierBps: bigint;
  readonly finalSizeMicroUsd: bigint;
}

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

function clampBig(value: bigint, min: bigint, max: bigint): bigint {
  return minBig(maxBig(value, min), max);
}

function requireNonNegative(value: bigint, label: string): bigint {
  if (value < 0n) throw new Error(`${label} must be non-negative`);
  return value;
}

/**
 * Risk-budget ceiling. `riskBudgetBps = 0` or `stopLossBps = 0` disables the
 * knob: the cap is NON-BINDING and reports the static ceiling (the caller's
 * ticket ceiling), never a fabricated risk size. Once enabled, the overhead is
 * subtracted from the risk amount and floored at zero, and the raw size is
 * capped at equity.
 */
function computeRiskBudgetSizeMicroUsd(input: LpSizingIntegerInput): bigint {
  const equity = requireNonNegative(input.equityMicro, "equityMicro");
  const staticCeiling = requireNonNegative(input.staticCeilingMicro, "staticCeilingMicro");
  const riskBps = requireNonNegative(input.riskBudgetBps, "riskBudgetBps");
  const stopBps = requireNonNegative(input.stopLossBps, "stopLossBps");
  const costBps = requireNonNegative(input.roundTripCostBps, "roundTripCostBps");
  const overhead = requireNonNegative(input.fixedOverheadMicro, "fixedOverheadMicro");
  if (riskBps === 0n || stopBps === 0n) return staticCeiling;
  const grossRiskMicro = (equity * riskBps) / BPS_DENOMINATOR;
  const riskMicro = grossRiskMicro > overhead ? grossRiskMicro - overhead : 0n;
  const lossBps = stopBps + costBps;
  if (riskMicro === 0n || lossBps === 0n) return 0n;
  const rawSizeMicro = (riskMicro * BPS_DENOMINATOR) / lossBps;
  return minBig(equity, rawSizeMicro);
}

function kellyEdgePositive(winBps: bigint, winReturnBps: bigint, lossReturnBps: bigint): boolean {
  return (BPS_DENOMINATOR - winBps) * lossReturnBps < winBps * winReturnBps;
}

/**
 * Fractional-Kelly multiplier in bps. An insufficient sample is a no-op
 * (10000). A non-positive measured edge throttles to the configured minimum.
 * A positive edge uses `floor(fullKellyBps × fractionBps / 10000)` clamped to
 * `[minScale, maxScale]`; `maxScale` is hard-capped at 10000 so the result can
 * never amplify a ticket. Degenerate legs are handled without a division by
 * zero: no losses is an unbounded positive edge (max scale), no wins is a
 * negative edge (min scale).
 */
function computeKellyMultiplierBps(input: LpSizingIntegerInput): bigint {
  const sampleCount = requireNonNegative(input.sampleCount, "sampleCount");
  const minSamples = requireNonNegative(input.minSamples, "minSamples");
  if (minSamples === 0n || sampleCount < minSamples) return MAX_MULTIPLIER_BPS;
  const minScale = clampBig(input.minScaleBps, 0n, MAX_MULTIPLIER_BPS);
  const maxScale = clampBig(input.maxScaleBps, minScale, MAX_MULTIPLIER_BPS);
  const fractionBps = clampBig(
    input.kellyFractionBps,
    KELLY_FRACTION_MIN_BPS,
    KELLY_FRACTION_MAX_BPS,
  );
  const winBps = clampBig(input.winRateBps, 0n, MAX_KERNEL_BPS);
  const winReturnBps = requireNonNegative(input.avgWinBps, "avgWinBps");
  const lossReturnBps = requireNonNegative(input.avgLossBps, "avgLossBps");
  if (lossReturnBps === 0n) {
    if (winReturnBps === 0n) return winBps > 5_000n ? maxScale : minScale;
    return winBps === 0n ? minScale : maxScale;
  }
  if (winReturnBps === 0n) return minScale;
  if (!kellyEdgePositive(winBps, winReturnBps, lossReturnBps)) return minScale;
  const edgeNumerator = winBps * winReturnBps - (BPS_DENOMINATOR - winBps) * lossReturnBps;
  const edgeDenominator = lossReturnBps * winReturnBps;
  const fullKellyBps = (BPS_DENOMINATOR * edgeNumerator) / edgeDenominator;
  const fractionalKellyBps = (fullKellyBps * fractionBps) / BPS_DENOMINATOR;
  return clampBig(fractionalKellyBps, minScale, maxScale);
}

/** Exact integer twin of both ceilings; `finalSizeMicroUsd` is the cap to apply. */
export function computeRiskBudgetKellyInteger(input: LpSizingIntegerInput): LpSizingIntegerResult {
  const staticCeiling = requireNonNegative(input.staticCeilingMicro, "staticCeilingMicro");
  const riskBudgetSizeMicroUsd = computeRiskBudgetSizeMicroUsd(input);
  const kellyMultiplierBps = computeKellyMultiplierBps(input);
  const baseMicro = minBig(staticCeiling, riskBudgetSizeMicroUsd);
  return {
    riskBudgetSizeMicroUsd,
    kellyMultiplierBps,
    finalSizeMicroUsd: (baseMicro * kellyMultiplierBps) / BPS_DENOMINATOR,
  };
}

export interface LpSizingCapsFloat {
  readonly riskBudget?: RiskBudgetInput | null | undefined;
  readonly fractionalKelly?: FractionalKellyInput | null | undefined;
  readonly staticCeilingUsd: number;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

function microFromUsd(value: number | null | undefined): bigint | null {
  if (!isFiniteNumber(value)) return null;
  if (value < 0) return null;
  const scaled = value * MICRO_USD_PER_USD;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) return null;
  if (Math.abs(scaled - rounded) > GRID_EPSILON) return null;
  const micro = BigInt(rounded);
  if (micro > MAX_KERNEL_MICRO) return null;
  return micro;
}

function bpsFromFraction(
  value: number | null | undefined,
  options: { readonly allowNegative?: boolean | undefined } = {},
): bigint | null {
  if (!isFiniteNumber(value)) return null;
  if (value < 0 && options.allowNegative !== true) return null;
  const scaled = value * 10_000;
  const rounded = Math.round(scaled);
  if (!Number.isSafeInteger(rounded)) return null;
  if (Math.abs(scaled - rounded) > GRID_EPSILON) return null;
  return BigInt(rounded);
}

/**
 * Ledger-derived ratios (win rate, mean win/loss return) are computed as
 * floating-point quotients and are quantized once to the nearest basis point.
 * Config knobs use the exact-grid `bpsFromFraction` above instead, so an
 * off-grid operator value still falls back to the float sizing path.
 */
function ratioBpsFromFraction(value: number): bigint | null {
  if (!Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value * 10_000);
  if (!Number.isSafeInteger(rounded)) return null;
  return BigInt(rounded);
}

function optionBps(value: number | null | undefined, fallback: bigint): bigint | null {
  if (value === undefined || value === null || !Number.isFinite(value)) return fallback;
  return bpsFromFraction(value);
}

function nonNegativeOptionBps(value: number | null | undefined, fallback: bigint): bigint | null {
  const bps = optionBps(value, fallback);
  if (bps === null || bps < 0n) return 0n;
  return bps;
}

function countFrom(value: number | null | undefined): bigint | null {
  if (!isFiniteNumber(value) || value < 0) return 0n;
  const floored = Math.floor(value);
  if (!Number.isSafeInteger(floored)) return null;
  return BigInt(floored);
}

interface RiskBudgetProjection {
  readonly equityMicro: bigint;
  readonly riskBudgetBps: bigint;
  readonly stopLossBps: bigint;
  readonly roundTripCostBps: bigint;
  readonly fixedOverheadMicro: bigint;
}

const RISK_OFF: RiskBudgetProjection = {
  equityMicro: 0n,
  riskBudgetBps: 0n,
  stopLossBps: 0n,
  roundTripCostBps: 0n,
  fixedOverheadMicro: 0n,
};

function riskBudgetDisabled(input: RiskBudgetInput): boolean {
  return (
    !isFiniteNumber(input.equityUsd) ||
    input.equityUsd <= 0 ||
    !isFiniteNumber(input.maxRiskPerTradePct) ||
    input.maxRiskPerTradePct <= 0 ||
    !isFiniteNumber(input.stopLossPct) ||
    input.stopLossPct <= 0 ||
    !isFiniteNumber(input.roundTripCostPct) ||
    input.roundTripCostPct < 0
  );
}

// oxlint-disable-next-line complexity -- flat integer-grid projection of one cap; a null leg falls back to the float path.
function projectRiskBudget(input: RiskBudgetInput | null | undefined): RiskBudgetProjection | null {
  if (input === null || input === undefined || riskBudgetDisabled(input)) return RISK_OFF;
  const equityMicro = microFromUsd(input.equityUsd);
  const riskBudgetBps = bpsFromFraction(input.maxRiskPerTradePct);
  const stopLossBps = bpsFromFraction(input.stopLossPct);
  const roundTripCostBps = bpsFromFraction(input.roundTripCostPct);
  const fixedOverheadMicro = microFromUsd(input.fixedOverheadUsd ?? 0);
  if (
    equityMicro === null ||
    equityMicro === 0n ||
    riskBudgetBps === null ||
    riskBudgetBps === 0n ||
    stopLossBps === null ||
    stopLossBps === 0n ||
    roundTripCostBps === null ||
    fixedOverheadMicro === null
  ) {
    return null;
  }
  return {
    equityMicro,
    riskBudgetBps,
    stopLossBps,
    roundTripCostBps,
    fixedOverheadMicro,
  };
}

interface KellyProjection {
  readonly winRateBps: bigint;
  readonly avgWinBps: bigint;
  readonly avgLossBps: bigint;
  readonly kellyFractionBps: bigint;
  readonly sampleCount: bigint;
  readonly minSamples: bigint;
  readonly minScaleBps: bigint;
  readonly maxScaleBps: bigint;
}

const KELLY_OFF: KellyProjection = {
  winRateBps: 0n,
  avgWinBps: 0n,
  avgLossBps: 0n,
  kellyFractionBps: KELLY_MIN_SCALE_BPS,
  sampleCount: 0n,
  minSamples: BigInt(KELLY_MIN_SAMPLES_DEFAULT),
  minScaleBps: KELLY_MIN_SCALE_BPS,
  maxScaleBps: KELLY_MAX_SCALE_BPS,
};

// oxlint-disable-next-line complexity -- flat integer-grid projection of the ledger legs; a null leg falls back.
function projectKelly(input: FractionalKellyInput | null | undefined): KellyProjection | null {
  if (input === null || input === undefined) return KELLY_OFF;
  const winRate = isFiniteNumber(input.winRate) ? Math.min(Math.max(input.winRate, 0), 1) : 0;
  const winRateBps = ratioBpsFromFraction(winRate);
  const avgWinBps =
    isFiniteNumber(input.avgWinPct) && input.avgWinPct > 0
      ? ratioBpsFromFraction(input.avgWinPct)
      : 0n;
  const avgLossBps =
    isFiniteNumber(input.avgLossPct) && input.avgLossPct > 0
      ? ratioBpsFromFraction(input.avgLossPct)
      : 0n;
  const sampleCount = countFrom(input.sampleCount);
  const minSamples =
    isFiniteNumber(input.minSamples) && input.minSamples >= 1
      ? countFrom(Math.floor(input.minSamples))
      : BigInt(KELLY_MIN_SAMPLES_DEFAULT);
  const kellyFractionBps = optionBps(input.kellyMultiplier, KELLY_MIN_SCALE_BPS);
  const minScaleBps = nonNegativeOptionBps(input.minScale, KELLY_MIN_SCALE_BPS);
  const maxScaleBps = optionBps(input.maxScale, KELLY_MAX_SCALE_BPS);
  if (
    winRateBps === null ||
    avgWinBps === null ||
    avgLossBps === null ||
    sampleCount === null ||
    minSamples === null ||
    kellyFractionBps === null ||
    minScaleBps === null ||
    maxScaleBps === null
  ) {
    return null;
  }
  return {
    winRateBps,
    avgWinBps,
    avgLossBps,
    kellyFractionBps,
    sampleCount,
    minSamples,
    minScaleBps,
    maxScaleBps,
  };
}

/**
 * Project the already-resolved float caps onto the integer grid. Returns null
 * when either ceiling is off-grid (the float path stays the caller of record)
 * or the static ceiling is unrepresentable. Both caps absent is also null: the
 * bridge then dispatches nothing, preserving the shipped sizing bytes exactly.
 */
export function projectLpSizingIntegerInput(args: LpSizingCapsFloat): LpSizingIntegerInput | null {
  if (
    (args.riskBudget === null || args.riskBudget === undefined) &&
    (args.fractionalKelly === null || args.fractionalKelly === undefined)
  ) {
    return null;
  }
  const staticCeilingMicro = microFromUsd(args.staticCeilingUsd);
  const risk = projectRiskBudget(args.riskBudget);
  const kelly = projectKelly(args.fractionalKelly);
  if (staticCeilingMicro === null || risk === null || kelly === null) return null;
  return { ...risk, ...kelly, staticCeilingMicro };
}
