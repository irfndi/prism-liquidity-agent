/**
 * Internal LP score diagnostic aligned to Fabriq's public five-dimension model.
 *
 * Fabriq publishes the dimensions, weights, score currency and what counts
 * (closed positions, >= $10 deposits, complete history) but NOT the exact
 * dimension curves. This module mirrors the documented shape so Prism can
 * diagnose its own ledger; it is deliberately labelled non-official and its
 * heuristic constants live here so they are easy to calibrate once Fabriq API
 * responses are collected.
 *
 * Facts mirrored from https://docs.fabriq.trade/developers/concepts/pnl-and-lp-score:
 * - score is 0-100, absolute (never peer-relative), weighted:
 *   profit_earned 30%, capital_efficiency 20%, fee_efficiency 20%,
 *   consistency 15%, loss_control 15%.
 * - only CLOSED positions with >= $10 known deposits, complete history and
 *   prices count. Positions are valued in the requested currency (usd | sol),
 *   so USD and SOL scores can differ.
 * - win rate counts wins as 1, neutrals (within 0.01% of deposits) as 0.5,
 *   losses as 0.
 *
 * Heuristic mappings (inferred, confidence documented in
 * docs/plan/2026-12-20-fabriq-lp-score-research.md):
 * - profit_earned: saturating curve of positive net PnL in the scoring currency
 *   (reference target 1 SOL / $100).
 * - capital_efficiency: saturating curve of net PnL / total deposits
 *   (reference 10% for the period).
 * - fee_efficiency: geometric mean of fee coverage after liquidity losses and
 *   fee share of positive profit (both 0-1).
 * - consistency: 60% win rate (neutral half credit) + 20% pool profit evenness
 *   + 20% day profit evenness.
 * - loss_control: exponential decay of the worst depth (worst single result or
 *   realized drawdown) relative to total deposits.
 */
import type { PositionRecord } from "./db-service.js";

export type LpScoreCurrency = "usd" | "sol";

export const LP_SCORE_MODEL_VERSION = "prism-lp-diagnostic-v1";
export const LP_SCORE_DUST_USD = 10;
export const LP_SCORE_NEUTRAL_PNL_FRACTION = 0.0001;
export const LP_SCORE_REQUIRED_ACTIVE_WEEKS = 4;
export const LP_SCORE_WEIGHTS = {
  profitEarned: 0.3,
  capitalEfficiency: 0.2,
  feeEfficiency: 0.2,
  consistency: 0.15,
  lossControl: 0.15,
} as const;
export const LP_SCORE_REFERENCE_PROFIT = { usd: 100, sol: 1 } as const;
export const LP_SCORE_REFERENCE_RETURN_PCT = 10;
export const LP_SCORE_LOSS_CONTROL_DECAY_PCT = 10;
export const LP_SCORE_NOTE =
  "Internal Prism diagnostic aligned to Fabriq's documented five-dimension/weights LP score. " +
  "Fabriq does not publish exact dimension formulas, so dimension curves here are heuristic " +
  "for self-review, not an official Fabriq score. Closed positions only, >= $10 known deposits; " +
  "SOL fee/reward legs are converted at the entry SOL price because the ledger stores them in USD.";

export interface LpScorePosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly depositedUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
  readonly closedAt: number | null;
  readonly paperExitedAt?: number | null | undefined;
  readonly realizedPnlUsd: number | null;
  readonly realizedPnlSol?: number | null | undefined;
  readonly entrySolPriceUsd?: number | null | undefined;
}

export interface LpScoreCoverage {
  readonly closedInPeriod: number;
  readonly scored: number;
  readonly excludedDust: number;
  readonly excludedIncomplete: number;
  readonly excludedOpen: number;
  readonly excludedOutsidePeriod: number;
}

export interface LpScoreEvidence {
  readonly activeWeeks: number;
  readonly requiredWeeks: number;
  readonly factor: number;
  readonly level: "limited" | "developing" | "full";
}

export type LpScoreProfitSource = "fees" | "liquidity" | "rewards" | "mixed" | "no_profit";

export interface LpScoreMetrics {
  readonly netPnl: number | null;
  readonly grossProfit: number | null;
  readonly grossLoss: number | null;
  readonly profitFactor: number | null;
  readonly totalDeposits: number | null;
  readonly returnOnCapitalPct: number | null;
  readonly winRatePct: number | null;
  readonly fees: number | null;
  readonly rewards: number | null;
  readonly liquidityPnl: number | null;
  readonly retainedFeePct: number | null;
  readonly feeShareOfProfit: number | null;
  readonly profitSource: LpScoreProfitSource;
  readonly worstLossPctOfCapital: number | null;
  readonly maxDrawdownPctOfCapital: number | null;
}

export interface LpScoreDimensions {
  readonly profitEarned: number | null;
  readonly capitalEfficiency: number | null;
  readonly feeEfficiency: number | null;
  readonly consistency: number | null;
  readonly lossControl: number | null;
}

export interface LpScoreResult {
  readonly modelVersion: typeof LP_SCORE_MODEL_VERSION;
  readonly official: false;
  readonly status: "ready" | "provisional" | "insufficient_data";
  readonly currency: LpScoreCurrency;
  readonly fromMs: number | null;
  readonly toMs: number | null;
  readonly score: number | null;
  readonly dimensions: LpScoreDimensions;
  readonly metrics: LpScoreMetrics;
  readonly coverage: LpScoreCoverage;
  readonly evidence: LpScoreEvidence;
}

export interface LpScoreInput {
  readonly positions: ReadonlyArray<LpScorePosition>;
  readonly currency: LpScoreCurrency;
  readonly fromMs?: number | null | undefined;
  readonly toMs?: number | null | undefined;
}

export interface ReportLpScoreBlock {
  readonly modelVersion: typeof LP_SCORE_MODEL_VERSION;
  readonly official: false;
  readonly note: string;
  readonly period: {
    readonly fromMs: number;
    readonly toMs: number;
    readonly label: "month-to-date-utc";
  };
  readonly sol: LpScoreResult;
  readonly usd: LpScoreResult;
}

interface ScoredRow {
  readonly poolAddress: string;
  readonly closeMs: number;
  readonly pnl: number;
  readonly deposits: number;
  readonly fees: number;
  readonly rewards: number;
}

const EMPTY_DIMENSIONS: LpScoreDimensions = {
  profitEarned: null,
  capitalEfficiency: null,
  feeEfficiency: null,
  consistency: null,
  lossControl: null,
};

const EMPTY_METRICS: LpScoreMetrics = {
  netPnl: null,
  grossProfit: null,
  grossLoss: null,
  profitFactor: null,
  totalDeposits: null,
  returnOnCapitalPct: null,
  winRatePct: null,
  fees: null,
  rewards: null,
  liquidityPnl: null,
  retainedFeePct: null,
  feeShareOfProfit: null,
  profitSource: "no_profit",
  worstLossPctOfCapital: null,
  maxDrawdownPctOfCapital: null,
};

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function finitePositiveOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

function round2(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function closeTimestamp(position: LpScorePosition): number | null {
  const closedAt = finiteOrNull(position.closedAt);
  if (closedAt !== null) return closedAt;
  return finiteOrNull(position.paperExitedAt);
}

function utcWeekStartMs(ms: number): number {
  const date = new Date(ms);
  const day = date.getUTCDay();
  const mondayOffset = (day + 6) % 7;
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - mondayOffset);
}

function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function groupProfitEvenness(
  rows: ReadonlyArray<ScoredRow>,
  keyOf: (row: ScoredRow) => string,
): number {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = keyOf(row);
    totals.set(key, (totals.get(key) ?? 0) + row.pnl);
  }
  const positives = [...totals.values()].filter((value) => value > 0);
  if (positives.length <= 1) return 0;
  const sum = positives.reduce((acc, value) => acc + value, 0);
  if (!(sum > 0)) return 0;
  const hhi = positives.reduce((acc, value) => {
    const share = value / sum;
    return acc + share * share;
  }, 0);
  const n = positives.length;
  return clamp01((1 - hhi) / (1 - 1 / n));
}

function profitSourceOf(input: {
  readonly netPnl: number;
  readonly fees: number;
  readonly rewards: number;
  readonly liquidityPnl: number;
}): LpScoreProfitSource {
  if (!(input.netPnl > 0)) return "no_profit";
  const liquidity = Math.max(input.liquidityPnl, 0);
  const total = Math.max(input.fees, 0) + Math.max(input.rewards, 0) + liquidity;
  if (!(total > 0)) return "mixed";
  const shares: Array<{ readonly source: LpScoreProfitSource; readonly share: number }> = [
    { source: "fees", share: Math.max(input.fees, 0) / total },
    { source: "rewards", share: Math.max(input.rewards, 0) / total },
    { source: "liquidity", share: liquidity / total },
  ];
  shares.sort((left, right) => right.share - left.share);
  const top = shares[0];
  return top !== undefined && top.share >= 0.6 ? top.source : "mixed";
}

function scoredRowFor(
  position: LpScorePosition,
  currency: LpScoreCurrency,
  closeMs: number,
): ScoredRow | null {
  const depositsUsd = finitePositiveOrNull(position.depositedUsd);
  if (depositsUsd === null) return null;
  const feesUsd = Math.max(finiteOrNull(position.cumulativeFeesClaimedUsd) ?? 0, 0);
  const rewardsUsd = Math.max(finiteOrNull(position.cumulativeRewardsClaimedUsd) ?? 0, 0);
  if (currency === "usd") {
    const pnl = finiteOrNull(position.realizedPnlUsd);
    if (pnl === null) return null;
    return {
      poolAddress: position.poolAddress,
      closeMs,
      pnl,
      deposits: depositsUsd,
      fees: feesUsd,
      rewards: rewardsUsd,
    };
  }
  const pnl = finiteOrNull(position.realizedPnlSol);
  const solPriceUsd = finitePositiveOrNull(position.entrySolPriceUsd);
  if (pnl === null || solPriceUsd === null) return null;
  return {
    poolAddress: position.poolAddress,
    closeMs,
    pnl,
    deposits: depositsUsd / solPriceUsd,
    fees: feesUsd / solPriceUsd,
    rewards: rewardsUsd / solPriceUsd,
  };
}

function insufficientResult(
  currency: LpScoreCurrency,
  fromMs: number | null,
  toMs: number | null,
  coverage: LpScoreCoverage,
): LpScoreResult {
  return {
    modelVersion: LP_SCORE_MODEL_VERSION,
    official: false,
    status: "insufficient_data",
    currency,
    fromMs,
    toMs,
    score: null,
    dimensions: EMPTY_DIMENSIONS,
    metrics: EMPTY_METRICS,
    coverage,
    evidence: {
      activeWeeks: 0,
      requiredWeeks: LP_SCORE_REQUIRED_ACTIVE_WEEKS,
      factor: 0,
      level: "limited",
    },
  };
}

type ClassifiedPosition =
  | { readonly kind: "open" }
  | { readonly kind: "outside" }
  | { readonly kind: "dust" }
  | { readonly kind: "incomplete" }
  | { readonly kind: "scored"; readonly row: ScoredRow };

function classifyPosition(
  position: LpScorePosition,
  currency: LpScoreCurrency,
  fromMs: number | null,
  toMs: number | null,
): ClassifiedPosition {
  const closeMs = closeTimestamp(position);
  if (closeMs === null) return { kind: "open" };
  if ((fromMs !== null && closeMs < fromMs) || (toMs !== null && closeMs > toMs)) {
    return { kind: "outside" };
  }
  const depositsUsd = finiteOrNull(position.depositedUsd);
  if (depositsUsd === null || depositsUsd < LP_SCORE_DUST_USD) return { kind: "dust" };
  const row = scoredRowFor(position, currency, closeMs);
  return row === null ? { kind: "incomplete" } : { kind: "scored", row };
}

interface SelectedRows {
  readonly rows: ReadonlyArray<ScoredRow>;
  readonly coverage: LpScoreCoverage;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}

function selectScoredRows(input: LpScoreInput): SelectedRows {
  const fromMs = finiteOrNull(input.fromMs);
  const toMs = finiteOrNull(input.toMs);
  let excludedOpen = 0;
  let excludedOutsidePeriod = 0;
  let excludedDust = 0;
  let excludedIncomplete = 0;
  let closedInPeriod = 0;
  const rows: ScoredRow[] = [];
  for (const position of input.positions) {
    const outcome = classifyPosition(position, input.currency, fromMs, toMs);
    switch (outcome.kind) {
      case "open":
        excludedOpen += 1;
        break;
      case "outside":
        excludedOutsidePeriod += 1;
        break;
      case "dust":
        closedInPeriod += 1;
        excludedDust += 1;
        break;
      case "incomplete":
        closedInPeriod += 1;
        excludedIncomplete += 1;
        break;
      case "scored":
        closedInPeriod += 1;
        rows.push(outcome.row);
        break;
    }
  }
  return {
    rows,
    coverage: {
      closedInPeriod,
      scored: rows.length,
      excludedDust,
      excludedIncomplete,
      excludedOpen,
      excludedOutsidePeriod,
    },
    fromMs,
    toMs,
  };
}

interface RowTotals {
  readonly netPnl: number;
  readonly grossProfit: number;
  readonly grossLoss: number;
  readonly totalDeposits: number;
  readonly fees: number;
  readonly rewards: number;
  readonly wins: number;
  readonly neutrals: number;
  readonly worstPnl: number;
}

function summarizeRows(rows: ReadonlyArray<ScoredRow>): RowTotals {
  let netPnl = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let totalDeposits = 0;
  let fees = 0;
  let rewards = 0;
  let wins = 0;
  let neutrals = 0;
  let worstPnl = 0;
  for (const row of rows) {
    netPnl += row.pnl;
    if (row.pnl > 0) grossProfit += row.pnl;
    else if (row.pnl < 0) grossLoss += Math.abs(row.pnl);
    totalDeposits += row.deposits;
    fees += row.fees;
    rewards += row.rewards;
    const neutralBand = Math.abs(row.deposits) * LP_SCORE_NEUTRAL_PNL_FRACTION;
    if (row.pnl > neutralBand) wins += 1;
    else if (Math.abs(row.pnl) <= neutralBand) neutrals += 1;
    if (row.pnl < worstPnl) worstPnl = row.pnl;
  }
  return {
    netPnl,
    grossProfit,
    grossLoss,
    totalDeposits,
    fees,
    rewards,
    wins,
    neutrals,
    worstPnl,
  };
}

function realizedMaxDrawdown(rows: ReadonlyArray<ScoredRow>): number {
  const chronological = [...rows].sort((left, right) => left.closeMs - right.closeMs);
  let running = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const row of chronological) {
    running += row.pnl;
    if (running > peak) peak = running;
    maxDrawdown = Math.max(maxDrawdown, peak - running);
  }
  return maxDrawdown;
}

function saturatingScore(value: number, reference: number): number {
  return 100 * (1 - Math.exp(-Math.max(value, 0) / reference));
}

function feeEfficiencyScore(
  retainedFeePct: number | null,
  feeShareOfProfit: number | null,
): number {
  if (retainedFeePct === null || feeShareOfProfit === null) return 0;
  return 100 * Math.sqrt(retainedFeePct * feeShareOfProfit);
}

function consistencyScore(winRateFraction: number, rows: ReadonlyArray<ScoredRow>): number {
  const poolEvenness = groupProfitEvenness(rows, (row) => row.poolAddress);
  const dayEvenness = groupProfitEvenness(rows, (row) => utcDayKey(row.closeMs));
  return 100 * (0.6 * winRateFraction + 0.2 * poolEvenness + 0.2 * dayEvenness);
}

function evidenceForRows(rows: ReadonlyArray<ScoredRow>): LpScoreEvidence {
  const activeWeeks = new Set(rows.map((row) => utcWeekStartMs(row.closeMs))).size;
  const factor = clamp01(activeWeeks / LP_SCORE_REQUIRED_ACTIVE_WEEKS);
  const level: LpScoreEvidence["level"] =
    factor >= 1 ? "full" : activeWeeks >= 2 ? "developing" : "limited";
  return { activeWeeks, requiredWeeks: LP_SCORE_REQUIRED_ACTIVE_WEEKS, factor, level };
}

function percentOf(numerator: number, denominator: number): number | null {
  return denominator > 0 ? (numerator / denominator) * 100 : null;
}

function ratioOrNull(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function retainedFeeFraction(fees: number, liquidityPnl: number): number | null {
  if (!(fees > 0)) return null;
  return clamp01((fees + Math.min(liquidityPnl, 0)) / fees);
}

function feeShareFraction(netPnl: number, fees: number): number | null {
  return netPnl > 0 ? clamp01(fees / netPnl) : null;
}

function capitalEfficiencyScore(returnOnCapitalPct: number | null): number | null {
  if (returnOnCapitalPct === null) return null;
  return saturatingScore(returnOnCapitalPct, LP_SCORE_REFERENCE_RETURN_PCT);
}

function roundOrNull(value: number | null): number | null {
  return value === null ? null : round2(value);
}

function percentOrNullValue(value: number | null): number | null {
  return value === null ? null : value * 100;
}

function weightedScore(dimensions: LpScoreDimensions): number {
  return round2(
    LP_SCORE_WEIGHTS.profitEarned * (dimensions.profitEarned ?? 0) +
      LP_SCORE_WEIGHTS.capitalEfficiency * (dimensions.capitalEfficiency ?? 0) +
      LP_SCORE_WEIGHTS.feeEfficiency * (dimensions.feeEfficiency ?? 0) +
      LP_SCORE_WEIGHTS.consistency * (dimensions.consistency ?? 0) +
      LP_SCORE_WEIGHTS.lossControl * (dimensions.lossControl ?? 0),
  );
}

interface MetricsInput {
  readonly totals: RowTotals;
  readonly liquidityPnl: number;
  readonly returnOnCapitalPct: number | null;
  readonly winRatePct: number;
  readonly retainedFeePct: number | null;
  readonly feeShareOfProfit: number | null;
  readonly worstLossPctOfCapital: number | null;
  readonly maxDrawdownPctOfCapital: number | null;
}

function buildMetrics(input: MetricsInput): LpScoreMetrics {
  return {
    netPnl: input.totals.netPnl,
    grossProfit: input.totals.grossProfit,
    grossLoss: input.totals.grossLoss,
    profitFactor: ratioOrNull(input.totals.grossProfit, input.totals.grossLoss),
    totalDeposits: input.totals.totalDeposits,
    returnOnCapitalPct: input.returnOnCapitalPct,
    winRatePct: input.winRatePct,
    fees: input.totals.fees,
    rewards: input.totals.rewards,
    liquidityPnl: input.liquidityPnl,
    retainedFeePct: percentOrNullValue(input.retainedFeePct),
    feeShareOfProfit: percentOrNullValue(input.feeShareOfProfit),
    profitSource: profitSourceOf({
      netPnl: input.totals.netPnl,
      fees: input.totals.fees,
      rewards: input.totals.rewards,
      liquidityPnl: input.liquidityPnl,
    }),
    worstLossPctOfCapital: input.worstLossPctOfCapital,
    maxDrawdownPctOfCapital: input.maxDrawdownPctOfCapital,
  };
}

interface InitialScoreRaw {
  readonly returnOnCapitalPct: number | null;
  readonly retainedFeePct: number | null;
  readonly feeShareOfProfit: number | null;
  readonly liquidityPnl: number;
  readonly winRateFraction: number;
  readonly worstLossPctOfCapital: number | null;
  readonly maxDrawdownPctOfCapital: number | null;
}

interface InitialScoreResult {
  readonly dimensions: LpScoreDimensions;
  readonly score: number;
  readonly raw: InitialScoreRaw;
}

function initialScore(
  currency: LpScoreCurrency,
  totals: RowTotals,
  rows: ReadonlyArray<ScoredRow>,
): InitialScoreResult {
  const liquidityPnl = totals.netPnl - totals.fees - totals.rewards;
  const winRateFraction = (totals.wins + 0.5 * totals.neutrals) / rows.length;
  const returnOnCapitalPct = percentOf(totals.netPnl, totals.totalDeposits);
  const retainedFeePct = retainedFeeFraction(totals.fees, liquidityPnl);
  const feeShareOfProfit = feeShareFraction(totals.netPnl, totals.fees);
  const worstLossPctOfCapital = percentOf(Math.max(0, -totals.worstPnl), totals.totalDeposits);
  const maxDrawdownPctOfCapital = percentOf(realizedMaxDrawdown(rows), totals.totalDeposits);
  const worstDepthPct = Math.max(worstLossPctOfCapital ?? 0, maxDrawdownPctOfCapital ?? 0);

  const profitEarned = saturatingScore(totals.netPnl, LP_SCORE_REFERENCE_PROFIT[currency]);
  const capitalEfficiency = capitalEfficiencyScore(returnOnCapitalPct);
  const feeEfficiency = feeEfficiencyScore(retainedFeePct, feeShareOfProfit);
  const consistency = consistencyScore(winRateFraction, rows);
  const lossControl = 100 * Math.exp(-worstDepthPct / LP_SCORE_LOSS_CONTROL_DECAY_PCT);
  const dimensions: LpScoreDimensions = {
    profitEarned: round2(profitEarned),
    capitalEfficiency: roundOrNull(capitalEfficiency),
    feeEfficiency: round2(feeEfficiency),
    consistency: round2(consistency),
    lossControl: round2(lossControl),
  };
  return {
    dimensions,
    score: weightedScore(dimensions),
    raw: {
      returnOnCapitalPct,
      retainedFeePct,
      feeShareOfProfit,
      liquidityPnl,
      winRateFraction,
      worstLossPctOfCapital,
      maxDrawdownPctOfCapital,
    },
  };
}

function statusForEvidence(evidence: LpScoreEvidence): LpScoreResult["status"] {
  return evidence.factor >= 1 ? "ready" : "provisional";
}

/**
 * Compute the internal LP score diagnostic for one currency and optional
 * [fromMs, toMs] closed-at window. Pure: no IO, no clock reads. Invalid rows
 * are counted in coverage and excluded, never coerced to zero.
 */
export function computeLpScore(input: LpScoreInput): LpScoreResult {
  const fromMs = finiteOrNull(input.fromMs);
  const toMs = finiteOrNull(input.toMs);
  const currency = input.currency;
  const { rows, coverage } = selectScoredRows(input);
  if (rows.length === 0) return insufficientResult(currency, fromMs, toMs, coverage);

  const totals = summarizeRows(rows);
  const { dimensions, score, raw } = initialScore(currency, totals, rows);
  const evidence = evidenceForRows(rows);
  const metrics = buildMetrics({
    totals,
    liquidityPnl: raw.liquidityPnl,
    returnOnCapitalPct: raw.returnOnCapitalPct,
    winRatePct: raw.winRateFraction * 100,
    retainedFeePct: raw.retainedFeePct,
    feeShareOfProfit: raw.feeShareOfProfit,
    worstLossPctOfCapital: raw.worstLossPctOfCapital,
    maxDrawdownPctOfCapital: raw.maxDrawdownPctOfCapital,
  });
  return {
    modelVersion: LP_SCORE_MODEL_VERSION,
    official: false,
    status: statusForEvidence(evidence),
    currency,
    fromMs,
    toMs,
    score,
    dimensions,
    metrics,
    coverage,
    evidence,
  };
}

export interface LpScoreWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

/** UTC calendar-month start (month-to-date window) containing `nowMs`. */
export function utcMonthToDateWindow(nowMs: number): LpScoreWindow {
  const now = Number.isFinite(nowMs) && Math.abs(nowMs) <= 8.64e15 ? nowMs : Date.now();
  const date = new Date(now);
  const fromMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return { fromMs, toMs: now };
}

/**
 * Build the `prism report` LP score diagnostic block: current UTC month to date
 * in both SOL (primary, matching Fabriq's "Scored in SOL" toggle) and USD.
 */
export function buildReportLpScore(
  positions: ReadonlyArray<PositionRecord | LpScorePosition>,
  nowMs: number,
): ReportLpScoreBlock {
  const { fromMs, toMs } = utcMonthToDateWindow(nowMs);
  return {
    modelVersion: LP_SCORE_MODEL_VERSION,
    official: false,
    note: LP_SCORE_NOTE,
    period: { fromMs, toMs, label: "month-to-date-utc" },
    sol: computeLpScore({ positions, currency: "sol", fromMs, toMs }),
    usd: computeLpScore({ positions, currency: "usd", fromMs, toMs }),
  };
}
