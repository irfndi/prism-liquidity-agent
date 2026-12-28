// Parity/test oracle for the `downtrend-guard` Blood kernel family.
//
// Retired from production in phase 4 batch 5: the engine now calls the Blood
// kernel as the sole implementation and keeps only the projection and reason
// formatting in `engine/downtrend-entry-guard.ts`. This copy stays as the
// frozen parity oracle for fixture generation and boundary tests.
import { usdToMicroUsd } from "../../engine/fixed-usd.js";
import {
  DEAD_CAT_BOUNCE_1H_MIN_BPS,
  DEAD_CAT_CHANGE24H_MAX_BPS,
  DOWNTREND_GUARD_ALLOW,
  DOWNTREND_GUARD_DEAD_CAT_BOUNCE,
  DOWNTREND_GUARD_MACRO_DOWNTREND,
  DOWNTREND_GUARD_MCAP_FLOOR,
  MACRO_DOWNTREND_CHANGE24H_MAX_BPS,
  MACRO_DOWNTREND_DRAWDOWN_MIN_BPS,
  fractionToBps,
  type DowntrendAndMcapGuardInput,
  type DowntrendAndMcapGuardResult,
  type DowntrendGuardVerdictCode,
} from "../../engine/downtrend-entry-guard.js";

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
  tag: "[mcap-floor]" | "[macro-downtrend]" | "[dead-cat-bounce]",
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
