/**
 * Quote-mint cohorts, win streaks, hold time and the privacy-safe equity
 * curve for `prism report` and the shareable PnL card.
 *
 * Every field is derived from the closed ledger only. The equity curve carries
 * no pool or wallet addresses — just close time, PnL deltas, the running
 * cumulative total, and token symbols. Unknown/missing values stay null (or
 * are skipped for time-ordered series) rather than fabricated.
 */

import type { PositionRecord } from "./db-service.js";
import { SOL_MINT, USDC_MINT } from "./constants.js";
import { EURC_MINT } from "./depeg-liquidity-detector.js";
import { winStreakKernel, type AnalyticsKernelDeps } from "./blood-analytics-kernels.js";
import { createLogger } from "./logger.js";

const logger = createLogger("blood-analytics-fallback");

type QuoteMintCohort = "SOL" | "USDC" | "USDT" | "EURC" | "PYUSD" | "OTHER";

export interface ReportQuoteMintPerformance {
  readonly quoteMint: QuoteMintCohort;
  readonly trades: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number | null;
  readonly netPnlUsd: number | null;
  readonly feesUsd: number;
  readonly depositedUsd: number;
  /** Unclamped net PnL / claimed fees × 100 (can be negative or > 100); null when fees = 0. */
  readonly unclampedFeeRetentionPct: number | null;
  readonly avgHoldHours: number | null;
}

export interface ReportEquityCurvePoint {
  readonly closedAt: number;
  readonly cumulativeNetPnlUsd: number;
  readonly deltaPnlUsd: number;
  readonly symbol: string;
  readonly quoteSymbol: QuoteMintCohort;
}

export interface ReportTradeExtras {
  readonly maxWinStreak: number;
  readonly currentWinStreak: number;
  readonly avgHoldHours: number | null;
  readonly unclampedFeeRetentionPct: number | null;
  readonly retainedFeePct: number | null;
  readonly bestWinUsd: number | null;
  readonly byQuoteMint: ReadonlyArray<ReportQuoteMintPerformance>;
  readonly equityCurve: ReadonlyArray<ReportEquityCurvePoint>;
}

const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PYUSD_MINT = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";

const QUOTE_MINT_SYMBOLS: ReadonlyMap<string, QuoteMintCohort> = new Map([
  [SOL_MINT, "SOL"],
  [USDC_MINT, "USDC"],
  [USDT_MINT, "USDT"],
  [EURC_MINT, "EURC"],
  [PYUSD_MINT, "PYUSD"],
]);

const QUOTE_COHORT_ORDER: ReadonlyArray<QuoteMintCohort> = [
  "SOL",
  "USDC",
  "USDT",
  "EURC",
  "PYUSD",
  "OTHER",
];

const HOUR_MS = 3_600_000;
const MAX_SAFE_TIMESTAMP_MS = 8.64e15;

function finiteNumberOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function finiteOrZero(value: number | null | undefined): number {
  return value != null && Number.isFinite(value) ? value : 0;
}

function isSaneTimestamp(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value) && Math.abs(value) <= MAX_SAFE_TIMESTAMP_MS;
}

function closedAtOf(position: PositionRecord): number | null {
  const closedAt = position.closedAt ?? position.paperExitedAt;
  return isSaneTimestamp(closedAt) ? closedAt : null;
}

function normalizeQuoteSymbol(symbol: string | null | undefined): QuoteMintCohort | null {
  const trimmed = (symbol ?? "").trim().toUpperCase();
  if (trimmed.length === 0) return null;
  const canonical = trimmed === "WSOL" ? "SOL" : trimmed;
  return QUOTE_COHORT_ORDER.find((cohort) => cohort === canonical) ?? null;
}

function quoteMintFromMint(mint: string | null | undefined): QuoteMintCohort | null {
  if (mint == null) return null;
  return QUOTE_MINT_SYMBOLS.get(mint.trim()) ?? null;
}

function privacySafeSymbol(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return "?";
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(trimmed)) return "?";
  return trimmed.slice(0, 24);
}

interface QuoteResolution {
  readonly quoteMint: QuoteMintCohort;
  readonly baseSymbol: string;
}

/**
 * Quote leg resolution: token Y is the DLMM quote leg by convention; fall back
 * to token X when Y is an unknown symbol/mint (reversed pools), then OTHER.
 */
function resolveQuote(position: PositionRecord): QuoteResolution {
  const yQuote =
    normalizeQuoteSymbol(position.tokenYSymbol) ?? quoteMintFromMint(position.tokenYMint);
  if (yQuote !== null) {
    return {
      quoteMint: yQuote,
      baseSymbol: privacySafeSymbol(position.tokenXSymbol),
    };
  }
  const xQuote =
    normalizeQuoteSymbol(position.tokenXSymbol) ?? quoteMintFromMint(position.tokenXMint);
  if (xQuote !== null) {
    return {
      quoteMint: xQuote,
      baseSymbol: privacySafeSymbol(position.tokenYSymbol),
    };
  }
  const baseSymbol = privacySafeSymbol(position.tokenXSymbol);
  return {
    quoteMint: "OTHER",
    baseSymbol: baseSymbol === "?" ? privacySafeSymbol(position.tokenYSymbol) : baseSymbol,
  };
}

/** Live closed rows: on-chain positions, or non-paper rows without a pubkey. */
function isLiveClosedPosition(position: PositionRecord): boolean {
  if (position.positionPubKey !== null) return true;
  if (position.paperExitedAt !== null) return false;
  return !position.positionId.startsWith("paper-");
}

function holdHoursOf(position: PositionRecord): number | null {
  const opened = position.timestamp;
  const closed = closedAtOf(position);
  if (!isSaneTimestamp(opened) || closed === null || closed < opened) return null;
  return (closed - opened) / HOUR_MS;
}

function averageHoldHours(rows: ReadonlyArray<PositionRecord>): number | null {
  let total = 0;
  let measured = 0;
  for (const row of rows) {
    const hours = holdHoursOf(row);
    if (hours === null) continue;
    total += hours;
    measured += 1;
  }
  return measured > 0 ? total / measured : null;
}

function summarizeQuoteCohort(
  quoteMint: QuoteMintCohort,
  rows: ReadonlyArray<PositionRecord>,
): ReportQuoteMintPerformance {
  let pricedTrades = 0;
  let wins = 0;
  let losses = 0;
  let netPnlUsd = 0;
  let feesUsd = 0;
  let depositedUsd = 0;
  for (const row of rows) {
    feesUsd += finiteOrZero(row.cumulativeFeesClaimedUsd);
    depositedUsd += finiteOrZero(row.depositedUsd);
    const pnl = finiteNumberOrNull(row.realizedPnlUsd);
    if (pnl === null) continue;
    pricedTrades += 1;
    netPnlUsd += pnl;
    if (pnl > 0) wins += 1;
    else if (pnl < 0) losses += 1;
  }
  return {
    quoteMint,
    trades: rows.length,
    wins,
    losses,
    winRatePct: pricedTrades > 0 ? (wins / pricedTrades) * 100 : null,
    netPnlUsd: pricedTrades > 0 ? netPnlUsd : null,
    feesUsd,
    depositedUsd,
    unclampedFeeRetentionPct: pricedTrades > 0 && feesUsd > 0 ? (netPnlUsd / feesUsd) * 100 : null,
    avgHoldHours: averageHoldHours(rows),
  };
}

function computeByQuoteMint(
  closed: ReadonlyArray<PositionRecord>,
): ReadonlyArray<ReportQuoteMintPerformance> {
  const groups = new Map<QuoteMintCohort, PositionRecord[]>();
  for (const position of closed) {
    if (!isLiveClosedPosition(position)) continue;
    const { quoteMint } = resolveQuote(position);
    const bucket = groups.get(quoteMint);
    if (bucket === undefined) groups.set(quoteMint, [position]);
    else bucket.push(position);
  }
  return QUOTE_COHORT_ORDER.filter((quoteMint) => groups.has(quoteMint)).map((quoteMint) =>
    summarizeQuoteCohort(quoteMint, groups.get(quoteMint)!),
  );
}

interface OrderedPricedTrade {
  readonly position: PositionRecord;
  readonly closedAt: number;
  readonly pnl: number;
}

function orderedPricedTrades(
  closed: ReadonlyArray<PositionRecord>,
): ReadonlyArray<OrderedPricedTrade> {
  const rows: OrderedPricedTrade[] = [];
  for (const position of closed) {
    const pnl = finiteNumberOrNull(position.realizedPnlUsd);
    const closedAt = closedAtOf(position);
    if (pnl === null || closedAt === null) continue;
    rows.push({ position, closedAt, pnl });
  }
  rows.sort(
    (left, right) =>
      left.closedAt - right.closedAt ||
      left.position.positionId.localeCompare(right.position.positionId),
  );
  return rows;
}

function clampRetainedFeePct(feesUsd: number, liquidityPnlUsd: number | null): number | null {
  if (!(feesUsd > 0) || liquidityPnlUsd === null) return null;
  const fraction = Math.min(Math.max((feesUsd + Math.min(liquidityPnlUsd, 0)) / feesUsd, 0), 1);
  return fraction * 100;
}

interface PricedAggregates {
  readonly pricedTrades: number;
  readonly netPnlUsd: number;
  readonly feesUsd: number;
  readonly rewardsUsd: number;
  readonly bestWinUsd: number | null;
}

function summarizePricedAggregates(closed: ReadonlyArray<PositionRecord>): PricedAggregates {
  let pricedTrades = 0;
  let netPnlUsd = 0;
  let feesUsd = 0;
  let rewardsUsd = 0;
  let bestWinUsd: number | null = null;
  for (const position of closed) {
    feesUsd += finiteOrZero(position.cumulativeFeesClaimedUsd);
    rewardsUsd += finiteOrZero(position.cumulativeRewardsClaimedUsd);
    const pnl = finiteNumberOrNull(position.realizedPnlUsd);
    if (pnl === null) continue;
    pricedTrades += 1;
    netPnlUsd += pnl;
    if (pnl > 0 && (bestWinUsd === null || pnl > bestWinUsd)) bestWinUsd = pnl;
  }
  return { pricedTrades, netPnlUsd, feesUsd, rewardsUsd, bestWinUsd };
}

interface EquityCurveResult {
  readonly maxWinStreak: number;
  readonly currentWinStreak: number;
  readonly equityCurve: ReadonlyArray<ReportEquityCurvePoint>;
}

/**
 * Consecutive-win streak counts over chronological priced outcomes. This is the
 * TS oracle of the Blood `analytics` family's `win_streak` kernel.
 */
export interface WinStreakCounts {
  readonly maxWinStreak: number;
  readonly currentWinStreak: number;
}

export function winStreakCounts(outcomes: ReadonlyArray<boolean>): WinStreakCounts {
  let currentWinStreak = 0;
  let maxWinStreak = 0;
  for (const win of outcomes) {
    if (win) {
      currentWinStreak += 1;
      if (currentWinStreak > maxWinStreak) maxWinStreak = currentWinStreak;
    } else {
      currentWinStreak = 0;
    }
  }
  return { maxWinStreak, currentWinStreak };
}

function buildEquityCurve(
  ordered: ReadonlyArray<OrderedPricedTrade>,
  streaks: { readonly maxWinStreak: number; readonly currentWinStreak: number },
): EquityCurveResult {
  let cumulative = 0;
  const equityCurve: ReportEquityCurvePoint[] = [];
  for (const trade of ordered) {
    cumulative += trade.pnl;
    const { quoteMint, baseSymbol } = resolveQuote(trade.position);
    equityCurve.push({
      closedAt: trade.closedAt,
      cumulativeNetPnlUsd: cumulative,
      deltaPnlUsd: trade.pnl,
      symbol: baseSymbol,
      quoteSymbol: quoteMint,
    });
  }
  return {
    maxWinStreak: streaks.maxWinStreak,
    currentWinStreak: streaks.currentWinStreak,
    equityCurve,
  };
}

function summarizeTradeExtrasWithCurve(
  closed: ReadonlyArray<PositionRecord>,
  curve: EquityCurveResult,
): ReportTradeExtras {
  const aggregates = summarizePricedAggregates(closed);
  const hasPriced = aggregates.pricedTrades > 0;
  const liquidityPnlUsd = hasPriced
    ? aggregates.netPnlUsd - aggregates.feesUsd - aggregates.rewardsUsd
    : null;

  return {
    maxWinStreak: curve.maxWinStreak,
    currentWinStreak: curve.currentWinStreak,
    avgHoldHours: averageHoldHours(closed),
    unclampedFeeRetentionPct:
      hasPriced && aggregates.feesUsd > 0
        ? (aggregates.netPnlUsd / aggregates.feesUsd) * 100
        : null,
    retainedFeePct: clampRetainedFeePct(aggregates.feesUsd, liquidityPnlUsd),
    bestWinUsd: aggregates.bestWinUsd,
    byQuoteMint: computeByQuoteMint(closed),
    equityCurve: curve.equityCurve,
  };
}

export function summarizeReportTradeExtras(
  closed: ReadonlyArray<PositionRecord>,
): ReportTradeExtras {
  const ordered = orderedPricedTrades(closed);
  const curve = buildEquityCurve(ordered, winStreakCounts(ordered.map((trade) => trade.pnl > 0)));
  return summarizeTradeExtrasWithCurve(closed, curve);
}

/**
 * Blood-primary trade extras: the consecutive-win streak decision dispatches
 * to the `analytics` kernel family; the USD aggregation stays TypeScript.
 */
export async function summarizeReportTradeExtrasKernelPrimary(
  closed: ReadonlyArray<PositionRecord>,
  deps: AnalyticsKernelDeps = {},
): Promise<ReportTradeExtras> {
  const ordered = orderedPricedTrades(closed);
  const outcomes = ordered.map((trade) => trade.pnl > 0);
  let streaks: WinStreakCounts;
  try {
    streaks = await winStreakKernel(outcomes, deps);
  } catch (error) {
    // `prism report --json` must work without the Blood binary; keep the
    // report working from the retained TypeScript oracle.
    logger.debug(
      `[analytics] Blood win-streak kernel unavailable (${error instanceof Error ? error.message : String(error)}); using the TypeScript oracle`,
    );
    streaks = winStreakCounts(outcomes);
  }
  const curve = buildEquityCurve(ordered, streaks);
  return summarizeTradeExtrasWithCurve(closed, curve);
}
