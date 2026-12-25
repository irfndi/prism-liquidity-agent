import { usdToMicroUsd } from "./fixed-usd.js";

/**
 * Pure integer-exact entry guard for the micro-cap floor and the
 * dead-cat-bounce / macro-downtrend chart patterns.
 *
 * Field basis (2026-12-23): CHEESE/SOL ($850K→$349K) and SAPLING/SOL
 * ($1.3M→$702K) were entered on sharp green 1h spikes inside a red 24h bleed
 * and on tokens already deep below their 24h high. Every input is optional:
 * absent/non-finite metadata fails open — never fabricate a rejection from a
 * missing mcap or price-change reading.
 *
 * All thresholds live in integer basis points (100% = 10_000 bps) and the
 * mcap floor compares quantized micro-USD BigInts, so the decision kernel can
 * port 1:1 to Lean and Blood in W13.
 */

export const DOWNTREND_GUARD_ALLOW = 0 as const;
export const DOWNTREND_GUARD_MCAP_FLOOR = 1 as const;
export const DOWNTREND_GUARD_MACRO_DOWNTREND = 2 as const;
export const DOWNTREND_GUARD_DEAD_CAT_BOUNCE = 3 as const;

export type DowntrendGuardVerdictCode =
  | typeof DOWNTREND_GUARD_ALLOW
  | typeof DOWNTREND_GUARD_MCAP_FLOOR
  | typeof DOWNTREND_GUARD_MACRO_DOWNTREND
  | typeof DOWNTREND_GUARD_DEAD_CAT_BOUNCE;

type DowntrendGuardTag = "[mcap-floor]" | "[macro-downtrend]" | "[dead-cat-bounce]";

/** Trading at least 35% below the 24h high. */
export const MACRO_DOWNTREND_DRAWDOWN_MIN_BPS = 3_500;
/** 24h price change at or below -15%. */
export const MACRO_DOWNTREND_CHANGE24H_MAX_BPS = -1_500;
/** 24h price change at or below -10%. */
export const DEAD_CAT_CHANGE24H_MAX_BPS = -1_000;
/** 1h price change at or above +12%. */
export const DEAD_CAT_BOUNCE_1H_MIN_BPS = 1_200;

/**
 * Quantize a fractional percent input (0.12 = +12%) to integer basis points.
 * Null for absent/non-finite input (unknown, fail open).
 */
export function fractionToBps(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return Math.round(value * 10_000);
}

function knownBps(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isSafeInteger(value);
}

function macroDowntrendBps(
  drawdownBps: number | null | undefined,
  priceChange24hBps: number | null | undefined,
): boolean {
  return (
    knownBps(drawdownBps) &&
    knownBps(priceChange24hBps) &&
    drawdownBps >= MACRO_DOWNTREND_DRAWDOWN_MIN_BPS &&
    priceChange24hBps <= MACRO_DOWNTREND_CHANGE24H_MAX_BPS
  );
}

function deadCatBounceBps(
  priceChange24hBps: number | null | undefined,
  priceChange1hBps: number | null | undefined,
): boolean {
  return (
    knownBps(priceChange24hBps) &&
    knownBps(priceChange1hBps) &&
    priceChange24hBps <= DEAD_CAT_CHANGE24H_MAX_BPS &&
    priceChange1hBps >= DEAD_CAT_BOUNCE_1H_MIN_BPS
  );
}

/**
 * Integer-exact dead-cat / macro-downtrend kernel (0 = allow, 2 = macro
 * downtrend, 3 = dead-cat bounce). Unknown inputs (null/non-integer) fail
 * open; `guardEnabled=false` disables both chart rules.
 */
export function downtrendGuardVerdictBps(
  drawdownBps: number | null | undefined,
  priceChange24hBps: number | null | undefined,
  priceChange1hBps: number | null | undefined,
  guardEnabled = true,
): DowntrendGuardVerdictCode {
  if (!guardEnabled) return DOWNTREND_GUARD_ALLOW;
  if (macroDowntrendBps(drawdownBps, priceChange24hBps)) {
    return DOWNTREND_GUARD_MACRO_DOWNTREND;
  }
  if (deadCatBounceBps(priceChange24hBps, priceChange1hBps)) {
    return DOWNTREND_GUARD_DEAD_CAT_BOUNCE;
  }
  return DOWNTREND_GUARD_ALLOW;
}

/**
 * Integer-exact micro-USD mcap floor kernel (0 = allow, 1 = reject).
 * Unknown/non-positive mcap or a non-positive floor fails open.
 */
export function mcapFloorVerdictMicro(
  tokenMcapMicroUsd: bigint | null | undefined,
  minTokenMcapMicroUsd: bigint | null | undefined,
): 0 | 1 {
  if (tokenMcapMicroUsd === null || tokenMcapMicroUsd === undefined) return 0;
  if (minTokenMcapMicroUsd === null || minTokenMcapMicroUsd === undefined) return 0;
  if (minTokenMcapMicroUsd <= 0n) return 0;
  if (tokenMcapMicroUsd <= 0n) return 0;
  return tokenMcapMicroUsd < minTokenMcapMicroUsd ? 1 : 0;
}

export interface DowntrendAndMcapGuardInput {
  readonly isMajor: boolean;
  readonly tokenSymbol?: string | null | undefined;
  readonly tokenMint?: string | null | undefined;
  readonly tokenMcapUsd?: number | null | undefined;
  /** Optional FDV fallback when market cap is unknown. */
  readonly tokenFdvUsd?: number | null | undefined;
  /** Fraction below the 24h high (0.45 = 45% below high). */
  readonly drawdownFrom24hHighPct?: number | null | undefined;
  /** Fractional 1h price change (0.16 = +16%). */
  readonly priceChange1hPct?: number | null | undefined;
  /** Fractional 24h price change (-0.18 = -18%). */
  readonly priceChange24hPct?: number | null | undefined;
  /** Micro-cap floor in USD; 0/absent disables. */
  readonly minTokenMcapUsd?: number | undefined;
  /** Dead-cat / macro-downtrend switch; absent means enabled. */
  readonly deadCatBounceGuardEnabled?: boolean | undefined;
}

export interface DowntrendAndMcapGuardResult {
  readonly allowed: boolean;
  readonly verdict: DowntrendGuardVerdictCode;
  readonly tag: DowntrendGuardTag | null;
  readonly reason: string | null;
}

function positiveFinite(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function legLabel(input: DowntrendAndMcapGuardInput): string {
  return input.tokenSymbol ?? input.tokenMint ?? "leg";
}

function formatUsd(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, "");
}

function allowResult(): DowntrendAndMcapGuardResult {
  return { allowed: true, verdict: DOWNTREND_GUARD_ALLOW, tag: null, reason: null };
}

function rejectResult(
  verdict: Exclude<DowntrendGuardVerdictCode, typeof DOWNTREND_GUARD_ALLOW>,
  tag: DowntrendGuardTag,
  reason: string,
): DowntrendAndMcapGuardResult {
  return { allowed: false, verdict, tag, reason };
}

function mcapRejectResult(
  input: DowntrendAndMcapGuardInput,
  tokenMcapUsd: number,
  minTokenMcapUsd: number,
): DowntrendAndMcapGuardResult | null {
  const mcapMicro = usdToMicroUsd(tokenMcapUsd);
  const floorMicro = usdToMicroUsd(minTokenMcapUsd);
  if (mcapFloorVerdictMicro(mcapMicro, floorMicro) !== 1) return null;
  return rejectResult(
    DOWNTREND_GUARD_MCAP_FLOOR,
    "[mcap-floor]",
    `[mcap-floor] leg ${legLabel(input)} market cap $${formatUsd(tokenMcapUsd)} < required $${formatUsd(minTokenMcapUsd)} (micro-cap round-trip risk)`,
  );
}

function chartRejectResult(
  input: DowntrendAndMcapGuardInput,
  verdict: DowntrendGuardVerdictCode,
  drawdownBps: number | null,
  change24hBps: number | null,
  change1hBps: number | null,
): DowntrendAndMcapGuardResult | null {
  const label = legLabel(input);
  if (verdict === DOWNTREND_GUARD_MACRO_DOWNTREND) {
    const drawdownPct = ((drawdownBps ?? 0) / 100).toFixed(1);
    const change24hPct = ((change24hBps ?? 0) / 100).toFixed(1);
    return rejectResult(
      verdict,
      "[macro-downtrend]",
      `[macro-downtrend] leg ${label} drawdown ${drawdownPct}% from 24h high >= 35% with 24h change ${change24hPct}% <= -15% (lower-highs/lower-lows bleed)`,
    );
  }
  if (verdict === DOWNTREND_GUARD_DEAD_CAT_BOUNCE) {
    const change24hPct = ((change24hBps ?? 0) / 100).toFixed(1);
    const change1hPct = ((change1hBps ?? 0) / 100).toFixed(1);
    return rejectResult(
      verdict,
      "[dead-cat-bounce]",
      `[dead-cat-bounce] leg ${label} 1h bounce ${change1hPct}% >= 12% inside 24h bleed ${change24hPct}% <= -10% (dead-cat bounce peak)`,
    );
  }
  return null;
}

/**
 * Evaluate the micro-cap/FDV floor and the dead-cat-bounce / macro-downtrend
 * guard for one token leg. Pure, deterministic, zero IO. Major legs/pairs are
 * always exempt; unknown metadata fails open.
 */
export function evaluateDowntrendAndMcapGuard(
  input: DowntrendAndMcapGuardInput,
): DowntrendAndMcapGuardResult {
  if (input.isMajor) return allowResult();

  const minFloor = positiveFinite(input.minTokenMcapUsd);
  const tokenMcapUsd = positiveFinite(input.tokenMcapUsd) ?? positiveFinite(input.tokenFdvUsd);
  if (minFloor !== null && tokenMcapUsd !== null) {
    const mcapReject = mcapRejectResult(input, tokenMcapUsd, minFloor);
    if (mcapReject !== null) return mcapReject;
  }

  const drawdownBps = fractionToBps(input.drawdownFrom24hHighPct);
  const change24hBps = fractionToBps(input.priceChange24hPct);
  const change1hBps = fractionToBps(input.priceChange1hPct);
  const verdict = downtrendGuardVerdictBps(
    drawdownBps,
    change24hBps,
    change1hBps,
    input.deadCatBounceGuardEnabled !== false,
  );
  const chartReject = chartRejectResult(input, verdict, drawdownBps, change24hBps, change1hBps);
  return chartReject ?? allowResult();
}
