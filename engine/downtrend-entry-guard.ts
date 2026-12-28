/**
 * Input model, threshold pins and rejection-reason formatting for the
 * micro-cap floor and dead-cat-bounce / macro-downtrend entry guard.
 *
 * Blood is the sole decision implementation for this guard: the integer
 * verdicts come from the `downtrend-guard` kernel family through the primary
 * kernel worker. This module keeps only the host projection (`fractionToBps`),
 * the frozen threshold constants (Lean/Blood pinned) and the human-readable
 * rejection reason per verdict code.
 *
 * All thresholds live in integer basis points (100% = 10_000 bps) and the
 * mcap floor compares quantized micro-USD quantities, so the decision kernel
 * ports 1:1 to Lean and Blood.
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
  readonly tag: string | null;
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

/**
 * Format the rejection reason for a Blood `downtrend-guard` verdict code.
 * Returns null for `DOWNTREND_GUARD_ALLOW`. Reason strings are contractual
 * (screens and tests assert the `[mcap-floor]` / `[macro-downtrend]` /
 * `[dead-cat-bounce]` tags).
 */
// oxlint-disable-next-line complexity -- verdict dispatch formats contractual reason strings.
export function downtrendGuardRejectReason(
  input: DowntrendAndMcapGuardInput,
  verdict: number,
): string | null {
  if (verdict === DOWNTREND_GUARD_ALLOW) return null;
  const label = legLabel(input);
  if (verdict === DOWNTREND_GUARD_MCAP_FLOOR) {
    const tokenMcapUsd =
      positiveFinite(input.tokenMcapUsd) ?? positiveFinite(input.tokenFdvUsd) ?? 0;
    const minTokenMcapUsd = positiveFinite(input.minTokenMcapUsd) ?? 0;
    return `[mcap-floor] leg ${label} market cap $${formatUsd(tokenMcapUsd)} < required $${formatUsd(minTokenMcapUsd)} (micro-cap round-trip risk)`;
  }
  if (verdict === DOWNTREND_GUARD_MACRO_DOWNTREND) {
    const drawdownPct = ((fractionToBps(input.drawdownFrom24hHighPct) ?? 0) / 100).toFixed(1);
    const change24hPct = ((fractionToBps(input.priceChange24hPct) ?? 0) / 100).toFixed(1);
    return `[macro-downtrend] leg ${label} drawdown ${drawdownPct}% from 24h high >= 35% with 24h change ${change24hPct}% <= -15% (lower-highs/lower-lows bleed)`;
  }
  if (verdict === DOWNTREND_GUARD_DEAD_CAT_BOUNCE) {
    const change24hPct = ((fractionToBps(input.priceChange24hPct) ?? 0) / 100).toFixed(1);
    const change1hPct = ((fractionToBps(input.priceChange1hPct) ?? 0) / 100).toFixed(1);
    return `[dead-cat-bounce] leg ${label} 1h bounce ${change1hPct}% >= 12% inside 24h bleed ${change24hPct}% <= -10% (dead-cat bounce peak)`;
  }
  return `[downtrend-guard] leg ${label} rejected (verdict ${verdict})`;
}
