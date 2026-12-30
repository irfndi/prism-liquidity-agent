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
 * Heuristic mappings (v2, recalibrated 2026-12-23 against official Fabriq
 * month/week anchors; Fabriq does not publish these formulas, so confidence
 * stays "heuristic" and the report block carries explicit anchors/notes):
 * - profit_earned: saturating curve of positive NET PnL in the scoring
 *   currency (reference $50 / 0.5 SOL); a net-negative month scores 0 instead
 *   of earning gross-profit credit.
 * - capital_efficiency: saturating curve of grossProfit / total deposits x 100
 *   (reference 1.33% per period), replacing the churn-inflated time-weighted
 *   average-capital denominator that pinned at 100. Time-weighted
 *   capitalAtWorkUsd / capitalEfficiencyReturnPct remain reported diagnostics.
 * - fee_efficiency: exponential partial credit in the IL/fee burden ratio
 *   max(0, -liquidityPnl) / fees (decay 0.65), so liquidity losses slightly
 *   above fees keep partial credit (~52 at IL ~= fees) instead of clamping to
 *   0; rewards-only (no fees) still scores 0.
 * - consistency: 60% win rate (neutral half credit) + 20% pool profit evenness
 *   + 20% day profit evenness, shaped by a concave raw^0.45 partial-credit
 *   curve (65.81 raw -> ~82.8 vs the 83 snapshot anchor).
 * - loss_control: exponential decay of the worst depth (worst single result or
 *   realized drawdown) relative to total deposits with a 3.5%-depth reference
 *   (91.97 v1 on the same ledger -> ~78.8 vs the 78 snapshot anchor).
 * - evidence exposes Fabriq's $100 / 1 SOL qualifying-profit floor as a
 *   diagnostic only (status is never gated on it).
 *
 * Active scope and policy coverage (diagnostic honesty, no trading impact):
 * - Closed positions only by default (Fabriq documented scope). Active
 *   positions are reported separately in `activeScope`; `includeOpenPositions`
 *   opts into a clearly labelled `closed-plus-open-diagnostic` score that
 *   values open rows at `currentValueUsd + claimed fees/rewards - deposited`
 *   as of `toMs` (unclaimed fees/rewards are not persisted and stay excluded).
 * - Fabriq policy exclusions (`excluded_ineligible`,
 *   `excluded_unverifiable_quality` for Jupiter-verified + organic > 30) are
 *   NOT persisted per position, so `policyCoverage` is explicitly
 *   `estimated: false, status: "unavailable"` with null counters. A manually
 *   imported snapshot supplies those counters for side-by-side comparison.
 *
 * Coverage guards (diagnostic honesty, no trading impact):
 * - LIVE rows closed on/after the pnl-audit rent epoch (2026-08-09) without a
 *   MEASURED entry overhead are excluded as rent-unaccounted — their realized
 *   figure is gross of the rent refund and would inflate profit/fees. The
 *   classification mirrors `isRentUnaccounted` in `engine/pnl-audit.ts`
 *   exactly (live = position pubkey present; stored 0 overhead = unmeasured).
 *   Paper rows (no pubkey) are unaffected.
 * - Unknown/non-positive deposits count as incomplete, never dust: only a
 *   KNOWN positive deposit below $10 is dust (Fabriq's >= $10 known-deposit
 *   rule). A null deposit is missing evidence, not a tiny ticket.
 * - Open positions are counted in `excludedOpen` when the caller threads them
 *   in (the report does); they never enter the default closed-only dimensions.
 * - Cohort-bias guard: when (incomplete + rent-unaccounted) exceeds 25% of
 *   (scored + incomplete + rent-unaccounted), `coverageComplete` is false and
 *   the status is held at provisional — a scored subset that large a share of
 *   whose cohort is untrustworthy must not read as a full track record.
 * - Evidence is sample-aware: `ready` requires >= 4 active weeks AND >= 10
 *   scored closes AND complete coverage, so a handful of rows spread over
 *   four weeks can never fabricate a full-evidence score.
 */
import type { PositionRecord } from "./db-service.js";
import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  type QuarantineReason,
} from "./ledger-classification.js";
import { RENT_BASIS_EPOCH_MS } from "./pnl-audit.js";
import { hasMeasuredEntryOverhead } from "./pnl.js";
import type {
  LpScoreActiveScope,
  LpScoreCalibration,
  LpScoreCoverage,
  LpScoreCurrency,
  LpScoreDimensions,
  LpScoreEvidence,
  LpScoreInput,
  LpScoreMetrics,
  LpScoreModelVersion,
  LpScorePolicyCoverage,
  LpScorePosition,
  LpScoreProfitSource,
  LpScoreResult,
  LpScoreScope,
  ReportLpScoreBlock,
  ReportLpScoreOptions,
  ReportLpScoreWindowBlock,
  ReportLpScoreWindowLabel,
} from "./lp-score-types.js";
import {
  LP_SCORE_CURVES,
  LP_SCORE_QUALIFYING_PROFIT,
  LP_SCORE_WEIGHTS,
} from "./lp-score-curves.js";
import { buildLpScoreLevers } from "./lp-score-levers.js";
import {
  lpDiagnosticDecisionsKernel,
  lpWeightedCentiKernel,
  quantizeUsdToNano,
  quantizeUsdToPico,
  type ScoringKernelDeps,
} from "./blood-scoring-kernels.js";
import { createLogger } from "./logger.js";

const logger = createLogger("lp-score");

export type {
  LpScoreActiveScope,
  LpScoreCalibration,
  LpScoreCoverage,
  LpScoreCurrency,
  LpScoreDimensions,
  LpScoreEvidence,
  LpScoreInput,
  LpScoreMetrics,
  LpScorePolicyCoverage,
  LpScorePosition,
  LpScoreProfitSource,
  LpScoreResult,
  LpScoreScope,
  ReportLpScoreBlock,
  ReportLpScoreOptions,
  ReportLpScoreWindowBlock,
  ReportLpScoreWindowLabel,
} from "./lp-score-types.js";

const LP_SCORE_MODEL_VERSION: LpScoreModelVersion = "prism-lp-diagnostic-v2";
const LP_SCORE_CALIBRATION_PROFILE = "fabriq-snapshot-2026-12-23";
const LP_SCORE_DUST_USD = 10;
const LP_SCORE_NEUTRAL_PNL_FRACTION = 0.0001;
const LP_SCORE_REQUIRED_ACTIVE_WEEKS = 4;
const LP_SCORE_FABRIQ_POLICY_RULE = "one token Jupiter-verified and the other organic score > 30";
const LP_SCORE_POLICY_COVERAGE_NOTE =
  "Prism does not persist per-position Jupiter verification/organic-score snapshots, so Fabriq " +
  "policy exclusions (excluded_ineligible / excluded_unverifiable_quality) are unavailable locally. " +
  "Import a Fabriq snapshot to compare its policy coverage against Prism's local ledger coverage.";
const LP_SCORE_NOTE =
  "Internal Prism diagnostic aligned to Fabriq's documented five-dimension/weights LP score. " +
  "Fabriq does not publish exact dimension formulas, so the v2 curves here are heuristic and " +
  "recalibrated against the 2026-12-23 external Fabriq month/week anchors for self-review — not " +
  "an official Fabriq score. " +
  "Closed positions only by default, >= $10 known deposits; active positions are reported " +
  "separately (excluded unless the open-inclusive diagnostic option is enabled). Live rows closed " +
  "on/after 2026-08-09 without measured entry overhead are excluded as rent-unaccounted; the score " +
  "stays provisional when over 25% of the scored cohort is incomplete or rent-unaccounted. " +
  "SOL fee/reward legs use exact event-time per-flow SOL amounts (migration v52) when present; " +
  "legacy rows without them fall back explicitly to converting the USD cumulatives at the entry SOL " +
  "price — unknown SOL is never zero-filled. Fabriq policy coverage is reported separately from " +
  "Prism local coverage.";

/**
 * Cohort-bias threshold: the score may only read `ready` when at most this
 * share of the (scored + incomplete + rent-unaccounted) cohort is untrustworthy.
 * 25% is a documented heuristic choice (Fabriq publishes no threshold).
 */
const LP_SCORE_MAX_INCOMPLETE_SHARE = 0.25;
/** Minimum scored closes before evidence can count as full (anti-tiny-sample). */
const LP_SCORE_MIN_SCORED_FOR_READY = 10;

interface ScoredRow {
  readonly poolAddress: string;
  readonly closeMs: number;
  readonly openedAtMs: number | null;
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
  capitalAtWorkUsd: null,
  capitalEfficiencyReturnPct: null,
  capitalEfficiencyDepositReturnPct: null,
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

function finiteNonNegativeOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value >= 0 ? value : null;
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

function openTimestamp(position: LpScorePosition): number | null {
  return finiteOrNull(position.openedAtMs ?? position.timestamp);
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
      openedAtMs: openTimestamp(position),
      pnl,
      deposits: depositsUsd,
      fees: feesUsd,
      rewards: rewardsUsd,
    };
  }
  const pnl = finiteOrNull(position.realizedPnlSol);
  const solPriceUsd = finitePositiveOrNull(position.entrySolPriceUsd);
  if (pnl === null || solPriceUsd === null) return null;
  const exactFeesSol = finiteNonNegativeOrNull(position.cumulativeFeesClaimedSol);
  const exactRewardsSol = finiteNonNegativeOrNull(position.cumulativeRewardsClaimedSol);
  return {
    poolAddress: position.poolAddress,
    closeMs,
    openedAtMs: openTimestamp(position),
    pnl,
    deposits: depositsUsd / solPriceUsd,
    // Exact event-time SOL when the ledger recorded it; legacy rows (null)
    // keep the documented entry-price conversion fallback.
    fees: exactFeesSol ?? feesUsd / solPriceUsd,
    rewards: exactRewardsSol ?? rewardsUsd / solPriceUsd,
  };
}

/**
 * Diagnostic open-position row (used ONLY when `includeOpenPositions` is on):
 * values the active position at its current mark plus claimed fees/rewards
 * minus deposits, matching Fabriq's documented open PnL shape (unclaimed
 * fees/rewards are not persisted per row and stay excluded; SOL uses the
 * entry SOL stamp for the mark and exact per-flow SOL claims when present).
 */
function openScoredRowFor(
  position: LpScorePosition,
  currency: LpScoreCurrency,
  asOfMs: number,
): ScoredRow | null {
  const depositsUsd = finitePositiveOrNull(position.depositedUsd);
  const currentValueUsd = finiteOrNull(position.currentValueUsd);
  if (depositsUsd === null || currentValueUsd === null || currentValueUsd < 0) return null;
  const feesUsd = Math.max(finiteOrNull(position.cumulativeFeesClaimedUsd) ?? 0, 0);
  const rewardsUsd = Math.max(finiteOrNull(position.cumulativeRewardsClaimedUsd) ?? 0, 0);
  if (currency === "usd") {
    return {
      poolAddress: position.poolAddress,
      closeMs: asOfMs,
      openedAtMs: openTimestamp(position),
      pnl: currentValueUsd + feesUsd + rewardsUsd - depositsUsd,
      deposits: depositsUsd,
      fees: feesUsd,
      rewards: rewardsUsd,
    };
  }
  const solPriceUsd = finitePositiveOrNull(position.entrySolPriceUsd);
  if (solPriceUsd === null) return null;
  const exactFeesSol = finiteNonNegativeOrNull(position.cumulativeFeesClaimedSol);
  const exactRewardsSol = finiteNonNegativeOrNull(position.cumulativeRewardsClaimedSol);
  const currentValueSol = currentValueUsd / solPriceUsd;
  const depositsSol = depositsUsd / solPriceUsd;
  const feesSol = exactFeesSol ?? feesUsd / solPriceUsd;
  const rewardsSol = exactRewardsSol ?? rewardsUsd / solPriceUsd;
  return {
    poolAddress: position.poolAddress,
    closeMs: asOfMs,
    openedAtMs: openTimestamp(position),
    pnl: currentValueSol + feesSol + rewardsSol - depositsSol,
    deposits: depositsSol,
    fees: feesSol,
    rewards: rewardsSol,
  };
}

function insufficientResult(
  currency: LpScoreCurrency,
  scope: LpScoreScope,
  fromMs: number | null,
  toMs: number | null,
  coverage: LpScoreCoverage,
): LpScoreResult {
  return {
    modelVersion: LP_SCORE_MODEL_VERSION,
    official: false,
    status: "insufficient_data",
    scope,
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
      qualifyingProfitThreshold: LP_SCORE_QUALIFYING_PROFIT[currency],
      qualifyingProfitMet: false,
    },
  };
}

type ClassifiedPosition =
  | { readonly kind: "open" }
  | { readonly kind: "outside" }
  | { readonly kind: "dust" }
  | { readonly kind: "incomplete" }
  | { readonly kind: "rent-unaccounted" }
  | { readonly kind: "quarantined"; readonly reason: QuarantineReason }
  | { readonly kind: "scored"; readonly row: ScoredRow };

/**
 * Mirror of `isRentUnaccounted` in `engine/pnl-audit.ts`: a LIVE close (pubkey
 * present) on/after the rent epoch whose stored entry overhead is not MEASURED
 * (null, absent, stored 0, or non-finite — `hasMeasuredEntryOverhead`). Such a
 * row's realized figure still contains the refunded rent as phantom profit.
 * Paper rows carry no pubkey and are never rent-unaccounted.
 */
function isRentUnaccountedPosition(position: LpScorePosition, closeMs: number): boolean {
  if (position.positionPubKey == null) return false;
  if (closeMs < RENT_BASIS_EPOCH_MS) return false;
  return !hasMeasuredEntryOverhead(position.entryOverheadUsd);
}

function isOutsidePeriod(closeMs: number, fromMs: number | null, toMs: number | null): boolean {
  if (fromMs !== null && closeMs < fromMs) return true;
  return toMs !== null && closeMs > toMs;
}

function classifyPosition(
  position: LpScorePosition,
  currency: LpScoreCurrency,
  fromMs: number | null,
  toMs: number | null,
): ClassifiedPosition {
  const closeMs = closeTimestamp(position);
  if (closeMs === null) return { kind: "open" };
  if (isOutsidePeriod(closeMs, fromMs, toMs)) {
    return { kind: "outside" };
  }
  // Non-economic ledger history (synthetic backfill / empty reap / zero
  // basis) never scores and never counts as incomplete evidence either —
  // it is not a missing observation of a trade, it is not a trade.
  const classification = classifyLedgerRow({
    depositedUsd: position.depositedUsd,
    realizedPnlUsd: position.realizedPnlUsd,
    provenanceKind: position.provenanceKind,
    emptyReap: position.emptyReap,
    entryFillVerified: position.entryFillVerified,
    repaired: position.repaired,
  });
  if (!classification.economic && classification.quarantineReason !== null) {
    return { kind: "quarantined", reason: classification.quarantineReason };
  }
  // Unknown/non-positive deposit = incomplete evidence, NOT dust. Only a
  // KNOWN positive deposit below $10 is dust (Fabriq: >= $10 known deposits).
  // A stored 0 deposit is the DB layer's null-coalesced unknown, so it lands
  // here too rather than masquerading as a measured tiny ticket.
  const depositsUsd = finiteOrNull(position.depositedUsd);
  if (depositsUsd === null || depositsUsd <= 0) return { kind: "incomplete" };
  if (depositsUsd < LP_SCORE_DUST_USD) return { kind: "dust" };
  const row = scoredRowFor(position, currency, closeMs);
  if (row === null) return { kind: "incomplete" };
  // Priced first (mirroring pnl-audit's unpriced-wins order): only a row that
  // WOULD score but is gross-of-rent is charged to the rent counter.
  if (isRentUnaccountedPosition(position, closeMs)) return { kind: "rent-unaccounted" };
  return { kind: "scored", row };
}

interface SelectedRows {
  readonly rows: ReadonlyArray<ScoredRow>;
  readonly coverage: LpScoreCoverage;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}

interface SelectionCounts {
  excludedOpen: number;
  includedOpen: number;
  excludedOutsidePeriod: number;
  excludedDust: number;
  excludedIncomplete: number;
  excludedRentUnaccounted: number;
  excludedQuarantined: number;
  quarantinedByReason: Record<QuarantineReason, number>;
  closedInPeriod: number;
}

function tallyClassified(
  counts: SelectionCounts,
  outcome: ClassifiedPosition,
  rows: ScoredRow[],
): void {
  switch (outcome.kind) {
    case "open":
      counts.excludedOpen += 1;
      break;
    case "outside":
      counts.excludedOutsidePeriod += 1;
      break;
    case "dust":
      counts.closedInPeriod += 1;
      counts.excludedDust += 1;
      break;
    case "incomplete":
      counts.closedInPeriod += 1;
      counts.excludedIncomplete += 1;
      break;
    case "rent-unaccounted":
      counts.closedInPeriod += 1;
      counts.excludedRentUnaccounted += 1;
      break;
    case "quarantined":
      counts.closedInPeriod += 1;
      counts.excludedQuarantined += 1;
      counts.quarantinedByReason[outcome.reason] += 1;
      break;
    case "scored":
      counts.closedInPeriod += 1;
      rows.push(outcome.row);
      break;
  }
}

function buildLpScoreCoverage(counts: SelectionCounts, scored: number): LpScoreCoverage {
  // Cohort-bias guard inputs: rent-unaccounted rows are untrustworthy priced
  // observations, so they count alongside incomplete rows in the share. Dust,
  // open, and outside-period rows are legitimate exclusions and stay out.
  const untrustworthy = counts.excludedIncomplete + counts.excludedRentUnaccounted;
  const coverageDenominator = scored + untrustworthy;
  const incompleteSharePct =
    coverageDenominator > 0 ? (untrustworthy / coverageDenominator) * 100 : null;
  const coverageComplete =
    coverageDenominator > 0 && untrustworthy / coverageDenominator <= LP_SCORE_MAX_INCOMPLETE_SHARE;
  return {
    closedInPeriod: counts.closedInPeriod,
    scored,
    excludedDust: counts.excludedDust,
    excludedIncomplete: counts.excludedIncomplete,
    excludedOpen: counts.excludedOpen,
    includedOpen: counts.includedOpen,
    excludedOutsidePeriod: counts.excludedOutsidePeriod,
    excludedRentUnaccounted: counts.excludedRentUnaccounted,
    excludedQuarantined: counts.excludedQuarantined,
    quarantinedByReason: counts.quarantinedByReason,
    coverageComplete,
    incompleteSharePct,
  };
}

function selectScoredRows(input: LpScoreInput): SelectedRows {
  const fromMs = finiteOrNull(input.fromMs);
  const toMs = finiteOrNull(input.toMs);
  const counts: SelectionCounts = {
    excludedOpen: 0,
    includedOpen: 0,
    excludedOutsidePeriod: 0,
    excludedDust: 0,
    excludedIncomplete: 0,
    excludedRentUnaccounted: 0,
    excludedQuarantined: 0,
    quarantinedByReason: emptyQuarantineByReason(),
    closedInPeriod: 0,
  };
  const rows: ScoredRow[] = [];
  for (const position of input.positions) {
    tallyClassified(counts, classifyPosition(position, input.currency, fromMs, toMs), rows);
  }
  const openPositions = input.openPositions ?? [];
  // Default (Fabriq documented semantics): open positions never score; they
  // are threaded in only so `excludedOpen` reflects the real open ledger and
  // the active-scope block can report them separately. The optional
  // diagnostic mode values them at their current mark and includes them.
  if (input.includeOpenPositions === true && toMs !== null) {
    for (const position of openPositions) {
      const row = openScoredRowFor(position, input.currency, toMs);
      if (row === null) {
        counts.excludedOpen += 1;
        continue;
      }
      rows.push(row);
      counts.includedOpen += 1;
    }
  } else {
    counts.excludedOpen += openPositions.length;
  }
  return { rows, coverage: buildLpScoreCoverage(counts, rows.length), fromMs, toMs };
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

function summarizeRows(
  rows: ReadonlyArray<ScoredRow>,
  winClasses?: ReadonlyArray<0 | 1 | 2>,
): RowTotals {
  let netPnl = 0;
  let grossProfit = 0;
  let grossLoss = 0;
  let totalDeposits = 0;
  let fees = 0;
  let rewards = 0;
  let wins = 0;
  let neutrals = 0;
  let worstPnl = 0;
  for (const [index, row] of rows.entries()) {
    netPnl += row.pnl;
    if (row.pnl > 0) grossProfit += row.pnl;
    else if (row.pnl < 0) grossLoss += Math.abs(row.pnl);
    totalDeposits += row.deposits;
    fees += row.fees;
    rewards += row.rewards;
    if (winClasses !== undefined) {
      const winClass = winClasses[index];
      if (winClass === 0) wins += 1;
      else if (winClass === 1) neutrals += 1;
    } else {
      const neutralBand = Math.abs(row.deposits) * LP_SCORE_NEUTRAL_PNL_FRACTION;
      if (row.pnl > neutralBand) wins += 1;
      else if (Math.abs(row.pnl) <= neutralBand) neutrals += 1;
    }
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

function consistencyScore(winRateFraction: number, rows: ReadonlyArray<ScoredRow>): number {
  const poolEvenness = groupProfitEvenness(rows, (row) => row.poolAddress);
  const dayEvenness = groupProfitEvenness(rows, (row) => utcDayKey(row.closeMs));
  const raw = 0.6 * winRateFraction + 0.2 * poolEvenness + 0.2 * dayEvenness;
  // Concave partial-credit curve calibrated to the external snapshot anchor
  // (65.81 raw -> ~83 displayed by Fabriq); monotonic, 0->0, 1->100.
  return LP_SCORE_CURVES.consistency(raw);
}

function activeWeeksOf(rows: ReadonlyArray<ScoredRow>): number {
  return new Set(rows.map((row) => utcWeekStartMs(row.closeMs))).size;
}

function evidenceLevelName(level: 0 | 1 | 2): LpScoreEvidence["level"] {
  return level === 2 ? "full" : level === 1 ? "developing" : "limited";
}

function evidenceForRows(
  rows: ReadonlyArray<ScoredRow>,
  coverage: LpScoreCoverage,
  currency: LpScoreCurrency,
  netPnl: number,
  evidenceLevel?: 0 | 1 | 2,
): LpScoreEvidence {
  const activeWeeks = activeWeeksOf(rows);
  // Honest sample-aware factor: breadth (weeks), sample size, and cohort
  // completeness must ALL be full before factor reaches 1. A tiny sample
  // spread over many weeks therefore stays limited/developing instead of
  // fabricating a full track record.
  const weekFactor = clamp01(activeWeeks / LP_SCORE_REQUIRED_ACTIVE_WEEKS);
  const sampleFactor = clamp01(rows.length / LP_SCORE_MIN_SCORED_FOR_READY);
  const untrustworthy = coverage.excludedIncomplete + coverage.excludedRentUnaccounted;
  const coverageDenominator = rows.length + untrustworthy;
  const coverageFactor = coverage.coverageComplete
    ? 1
    : coverageDenominator > 0
      ? rows.length / coverageDenominator
      : 0;
  const factor = Math.min(weekFactor, sampleFactor, coverageFactor);
  const level: LpScoreEvidence["level"] =
    evidenceLevel !== undefined
      ? evidenceLevelName(evidenceLevel)
      : factor >= 1
        ? "full"
        : activeWeeks >= 2 && rows.length >= 4
          ? "developing"
          : "limited";
  const qualifyingProfitThreshold = LP_SCORE_QUALIFYING_PROFIT[currency];
  return {
    activeWeeks,
    requiredWeeks: LP_SCORE_REQUIRED_ACTIVE_WEEKS,
    factor,
    level,
    qualifyingProfitThreshold,
    qualifyingProfitMet: Number.isFinite(netPnl) && netPnl >= qualifyingProfitThreshold,
  };
}

/**
 * Time-weighted average capital at work over [fromMs, toMs] for the scored
 * rows. A position contributes deposits × overlap-duration / period-duration;
 * rows without an open timestamp are conservatively treated as capital at
 * work for the full window. Falls back to total cumulative deposits when no
 * valid window/duration exists (preserves legacy behavior).
 */
function capitalAtWorkUsd(
  rows: ReadonlyArray<ScoredRow>,
  fromMs: number | null,
  toMs: number | null,
): number {
  const totalDeposits = rows.reduce((sum, row) => sum + row.deposits, 0);
  if (fromMs === null || toMs === null || !(toMs > fromMs)) return totalDeposits;
  const periodMs = toMs - fromMs;
  let weighted = 0;
  for (const row of rows) {
    if (row.openedAtMs === null) {
      weighted += row.deposits * periodMs;
      continue;
    }
    const start = Math.max(row.openedAtMs, fromMs);
    const end = Math.min(row.closeMs, toMs);
    weighted += row.deposits * Math.max(0, end - start);
  }
  const average = weighted / periodMs;
  return Number.isFinite(average) && average > 0 ? average : totalDeposits;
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
  readonly capitalAtWorkUsd: number | null;
  readonly capitalEfficiencyReturnPct: number | null;
  readonly capitalEfficiencyDepositReturnPct: number | null;
  readonly returnOnCapitalPct: number | null;
  readonly winRatePct: number;
  readonly retainedFeePct: number | null;
  readonly feeShareOfProfit: number | null;
  readonly worstLossPctOfCapital: number | null;
  readonly maxDrawdownPctOfCapital: number | null;
  readonly profitSource?: LpScoreProfitSource | undefined;
}

function buildMetrics(input: MetricsInput): LpScoreMetrics {
  return {
    netPnl: input.totals.netPnl,
    grossProfit: input.totals.grossProfit,
    grossLoss: input.totals.grossLoss,
    profitFactor: ratioOrNull(input.totals.grossProfit, input.totals.grossLoss),
    totalDeposits: input.totals.totalDeposits,
    capitalAtWorkUsd: input.capitalAtWorkUsd,
    capitalEfficiencyReturnPct: input.capitalEfficiencyReturnPct,
    capitalEfficiencyDepositReturnPct: input.capitalEfficiencyDepositReturnPct,
    returnOnCapitalPct: input.returnOnCapitalPct,
    winRatePct: input.winRatePct,
    fees: input.totals.fees,
    rewards: input.totals.rewards,
    liquidityPnl: input.liquidityPnl,
    retainedFeePct: percentOrNullValue(input.retainedFeePct),
    feeShareOfProfit: percentOrNullValue(input.feeShareOfProfit),
    profitSource:
      input.profitSource ??
      profitSourceOf({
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
  readonly capitalAtWorkUsd: number | null;
  readonly capitalEfficiencyReturnPct: number | null;
  readonly capitalEfficiencyDepositReturnPct: number | null;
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
  capitalAtWork: number,
  weightedCenti?: number,
): InitialScoreResult {
  const liquidityPnl = totals.netPnl - totals.fees - totals.rewards;
  const winRateFraction = (totals.wins + 0.5 * totals.neutrals) / rows.length;
  const returnOnCapitalPct = percentOf(totals.netPnl, totals.totalDeposits);
  const capitalEfficiencyReturnPct =
    capitalAtWork > 0 ? (totals.grossProfit / capitalAtWork) * 100 : null;
  const capitalEfficiencyDepositReturnPct = percentOf(totals.grossProfit, totals.totalDeposits);
  const retainedFeePct = retainedFeeFraction(totals.fees, liquidityPnl);
  const feeShareOfProfit = feeShareFraction(totals.netPnl, totals.fees);
  const worstLossPctOfCapital = percentOf(Math.max(0, -totals.worstPnl), totals.totalDeposits);
  const maxDrawdownPctOfCapital = percentOf(realizedMaxDrawdown(rows), totals.totalDeposits);
  const worstDepthPct = Math.max(worstLossPctOfCapital ?? 0, maxDrawdownPctOfCapital ?? 0);

  // v2 recalibration (heuristic, official:false, 2026-12-23 anchors):
  // - profit earned uses positive NET PnL, so a net-negative month scores 0;
  // - capital efficiency uses gross profit / total deposited capital (the
  //   committed-capital base), not the churn-inflated time-weighted average
  //   capital at work; time-weighted figures stay reported for diagnostics;
  // - fee efficiency decays exponentially in IL/fee burden so IL slightly
  //   above fees keeps partial credit instead of clamping to 0; consistency
  //   and loss control keep their calibrated curves.
  const profitEarned = LP_SCORE_CURVES.profit(totals.netPnl, currency);
  const capitalEfficiency = LP_SCORE_CURVES.capitalEfficiency(capitalEfficiencyDepositReturnPct);
  const feeEfficiency = LP_SCORE_CURVES.feeEfficiency({
    fees: totals.fees,
    rewards: totals.rewards,
    liquidityPnl,
  });
  const consistency = consistencyScore(winRateFraction, rows);
  const lossControl = LP_SCORE_CURVES.lossControl(worstDepthPct);
  const dimensions: LpScoreDimensions = {
    profitEarned: round2(profitEarned),
    capitalEfficiency: roundOrNull(capitalEfficiency),
    feeEfficiency: round2(feeEfficiency),
    consistency: round2(consistency),
    lossControl: round2(lossControl),
  };
  return {
    dimensions,
    score: weightedCenti !== undefined ? round2(weightedCenti / 100) : weightedScore(dimensions),
    raw: {
      capitalAtWorkUsd: capitalAtWork > 0 ? capitalAtWork : null,
      capitalEfficiencyReturnPct,
      capitalEfficiencyDepositReturnPct,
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

function statusForEvidence(
  evidence: LpScoreEvidence,
  coverageComplete: boolean,
): LpScoreResult["status"] {
  // `ready` additionally requires complete coverage: factor already encodes
  // it, but the explicit conjunct keeps the cohort-bias guard readable (and
  // correct even if the factor composition changes).
  return evidence.factor >= 1 && coverageComplete ? "ready" : "provisional";
}

/**
 * Compute the internal LP score diagnostic for one currency and optional
 * [fromMs, toMs] closed-at window. Pure: no IO, no clock reads. Invalid rows
 * are counted in coverage and excluded, never coerced to zero.
 */
interface LpScoreKernelDecisions {
  readonly winClasses: ReadonlyArray<0 | 1 | 2>;
  readonly coverageComplete: boolean;
  readonly evidenceLevel: 0 | 1 | 2;
  readonly profitSource: LpScoreProfitSource;
  readonly weightedCenti: number;
}

function computeLpScore(input: LpScoreInput, decisions?: LpScoreKernelDecisions): LpScoreResult {
  const fromMs = finiteOrNull(input.fromMs);
  const toMs = finiteOrNull(input.toMs);
  const currency = input.currency;
  const scope: LpScoreScope =
    input.includeOpenPositions === true ? "closed-plus-open-diagnostic" : "closed-only";
  const { rows, coverage: rawCoverage } = selectScoredRows(input);
  if (rows.length === 0) return insufficientResult(currency, scope, fromMs, toMs, rawCoverage);
  const coverage =
    decisions === undefined
      ? rawCoverage
      : { ...rawCoverage, coverageComplete: decisions.coverageComplete };

  const totals = summarizeRows(rows, decisions?.winClasses);
  const capitalAtWork = capitalAtWorkUsd(rows, fromMs, toMs);
  const { dimensions, score, raw } = initialScore(
    currency,
    totals,
    rows,
    capitalAtWork,
    decisions?.weightedCenti,
  );
  const evidence = evidenceForRows(
    rows,
    coverage,
    currency,
    totals.netPnl,
    decisions?.evidenceLevel,
  );
  const metrics = buildMetrics({
    profitSource: decisions?.profitSource,
    totals,
    liquidityPnl: raw.liquidityPnl,
    capitalAtWorkUsd: raw.capitalAtWorkUsd,
    capitalEfficiencyReturnPct: raw.capitalEfficiencyReturnPct,
    capitalEfficiencyDepositReturnPct: raw.capitalEfficiencyDepositReturnPct,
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
    status: statusForEvidence(evidence, coverage.coverageComplete),
    scope,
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

const LP_PROFIT_SOURCE_NAMES: readonly LpScoreProfitSource[] = [
  "fees",
  "rewards",
  "liquidity",
  "mixed",
  "no_profit",
];

function dimensionCenti(value: number | null): number {
  if (value === null) return 0;
  if (!Number.isFinite(value)) throw new Error("[scoring] LP dimension is not finite");
  const scaled = Math.round(value * 100);
  if (!Number.isSafeInteger(scaled) || scaled < 0) {
    throw new Error(`[scoring] LP dimension ${value} is off the centi grid`);
  }
  return scaled;
}

/**
 * Blood-primary LP score computation: the diagnostic decisions (win/neutral/
 * loss, coverage guard + evidence level, profit source and weighted score) come
 * from the `scoring` kernel family; the float curves and report sums stay
 * here. Throws on kernel failure or an off-grid input so the caller falls back
 * to the retained TypeScript oracle.
 */
async function computeLpScorePrimary(
  input: LpScoreInput,
  deps: ScoringKernelDeps,
): Promise<LpScoreResult> {
  const fromMs = finiteOrNull(input.fromMs);
  const toMs = finiteOrNull(input.toMs);
  const currency = input.currency;
  const scope: LpScoreScope =
    input.includeOpenPositions === true ? "closed-plus-open-diagnostic" : "closed-only";
  const { rows, coverage } = selectScoredRows(input);
  if (rows.length === 0) return insufficientResult(currency, scope, fromMs, toMs, coverage);

  let netPnl = 0;
  let fees = 0;
  let rewards = 0;
  for (const row of rows) {
    netPnl += row.pnl;
    fees += row.fees;
    rewards += row.rewards;
  }
  const liquidityPnl = netPnl - fees - rewards;
  const decisionSet = await lpDiagnosticDecisionsKernel(
    {
      winClass: rows.map((row) => ({
        pnlNegative: row.pnl < 0,
        pnlPico: quantizeUsdToPico(row.pnl),
        depositsPico: quantizeUsdToPico(row.deposits),
      })),
      coverage: {
        scored: rows.length,
        incomplete: coverage.excludedIncomplete,
        rentUnaccounted: coverage.excludedRentUnaccounted,
        activeWeeks: activeWeeksOf(rows),
      },
      profitSource: {
        netPositive: netPnl > 0,
        feesNano: quantizeUsdToNano(Math.max(fees, 0)),
        rewardsNano: quantizeUsdToNano(Math.max(rewards, 0)),
        liquidityNano: quantizeUsdToNano(Math.max(liquidityPnl, 0)),
      },
    },
    deps,
  );
  if (decisionSet.coverage === undefined || decisionSet.profitSource === undefined) {
    throw new Error("[scoring] Blood scoring kernel omitted an LP diagnostic decision");
  }
  const profitSource = LP_PROFIT_SOURCE_NAMES[decisionSet.profitSource];
  if (profitSource === undefined) {
    throw new Error(`[scoring] unknown profit-source code ${decisionSet.profitSource}`);
  }
  const totals = summarizeRows(rows, decisionSet.winClass);
  const capitalAtWork = capitalAtWorkUsd(rows, fromMs, toMs);
  const { dimensions } = initialScore(currency, totals, rows, capitalAtWork);
  const weightedCenti = await lpWeightedCentiKernel(
    {
      profitCenti: dimensionCenti(dimensions.profitEarned),
      capitalCenti: dimensionCenti(dimensions.capitalEfficiency),
      feeCenti: dimensionCenti(dimensions.feeEfficiency),
      consistencyCenti: dimensionCenti(dimensions.consistency),
      lossCenti: dimensionCenti(dimensions.lossControl),
    },
    deps,
  );
  return computeLpScore(input, {
    winClasses: decisionSet.winClass,
    coverageComplete: decisionSet.coverage.complete,
    evidenceLevel: decisionSet.coverage.level,
    profitSource,
    weightedCenti,
  });
}

export interface LpScoreWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function sanitizeNowMs(nowMs: number): number {
  return Number.isFinite(nowMs) && Math.abs(nowMs) <= 8.64e15 ? nowMs : Date.now();
}

/** UTC calendar-month start (month-to-date window) containing `nowMs`. */
function utcMonthToDateWindow(nowMs: number): LpScoreWindow {
  const now = sanitizeNowMs(nowMs);
  const date = new Date(now);
  const fromMs = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  return { fromMs, toMs: now };
}

function sumFiniteOrNull(values: ReadonlyArray<number | null | undefined>): number | null {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) {
    if (value == null || !Number.isFinite(value)) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

interface OpenSolValues {
  readonly depositedSol: number | null;
  readonly currentValueSol: number | null;
  readonly claimedFeesSol: number | null;
  readonly claimedRewardsSol: number | null;
}

function usdValueInSol(usd: number | null | undefined, price: number | null): number | null {
  if (usd == null || !Number.isFinite(usd) || price === null) return null;
  const converted = usd / price;
  return Number.isFinite(converted) ? converted : null;
}

function openSolValuesFor(position: PositionRecord | LpScorePosition): OpenSolValues {
  const price = finitePositiveOrNull(position.entrySolPriceUsd);
  return {
    depositedSol: usdValueInSol(position.depositedUsd, price),
    currentValueSol: usdValueInSol(position.currentValueUsd, price),
    claimedFeesSol:
      finiteNonNegativeOrNull(position.cumulativeFeesClaimedSol) ??
      usdValueInSol(position.cumulativeFeesClaimedUsd, price),
    claimedRewardsSol:
      finiteNonNegativeOrNull(position.cumulativeRewardsClaimedSol) ??
      usdValueInSol(position.cumulativeRewardsClaimedUsd, price),
  };
}

function sumUnrealized(
  current: number | null,
  fees: number | null,
  rewards: number | null,
  deposited: number | null,
): number | null {
  if (current === null || fees === null || rewards === null || deposited === null) return null;
  return current + fees + rewards - deposited;
}

function activeScopeFor(
  openPositions: ReadonlyArray<PositionRecord | LpScorePosition>,
  includedInScore: boolean,
): LpScoreActiveScope {
  const positions = openPositions.length;
  const pools = new Set(openPositions.map((position) => position.poolAddress)).size;
  const depositedUsd = sumFiniteOrNull(openPositions.map((position) => position.depositedUsd));
  const currentValueUsd = sumFiniteOrNull(
    openPositions.map((position) => position.currentValueUsd),
  );
  const claimedFeesUsd = sumFiniteOrNull(
    openPositions.map((position) => finiteOrNull(position.cumulativeFeesClaimedUsd)),
  );
  const claimedRewardsUsd = sumFiniteOrNull(
    openPositions.map((position) => finiteOrNull(position.cumulativeRewardsClaimedUsd)),
  );
  const unrealizedPnlUsd = sumUnrealized(
    currentValueUsd,
    claimedFeesUsd,
    claimedRewardsUsd,
    depositedUsd,
  );

  const solValues = openPositions.map(openSolValuesFor);
  const depositedSol = sumFiniteOrNull(solValues.map((value) => value.depositedSol));
  const currentValueSol = sumFiniteOrNull(solValues.map((value) => value.currentValueSol));
  const claimedFeesSol = sumFiniteOrNull(solValues.map((value) => value.claimedFeesSol));
  const claimedRewardsSol = sumFiniteOrNull(solValues.map((value) => value.claimedRewardsSol));
  const unrealizedPnlSol = sumUnrealized(
    currentValueSol,
    claimedFeesSol,
    claimedRewardsSol,
    depositedSol,
  );
  const note = includedInScore
    ? "Active positions are included in the open-inclusive diagnostic score (not Fabriq closed-only semantics); marks use current value and exclude unclaimed fees/rewards not persisted per row."
    : "Active positions are reported separately and excluded from the closed-only LP score (Fabriq documented scope); enable the open-inclusive diagnostic option to include them.";
  return {
    includedInScore,
    positions,
    pools,
    depositedUsd,
    currentValueUsd,
    claimedFeesUsd,
    claimedRewardsUsd,
    unrealizedPnlUsd,
    depositedSol,
    currentValueSol,
    claimedFeesSol,
    claimedRewardsSol,
    unrealizedPnlSol,
    note,
  };
}

function policyCoverageBlock(): LpScorePolicyCoverage {
  return {
    estimated: false,
    status: "unavailable",
    rule: LP_SCORE_FABRIQ_POLICY_RULE,
    excludedIneligible: null,
    excludedUnverifiableQuality: null,
    note: LP_SCORE_POLICY_COVERAGE_NOTE,
  };
}

function calibrationBlock(): LpScoreCalibration {
  return {
    profile: LP_SCORE_CALIBRATION_PROFILE,
    confidence: "heuristic",
    official: false,
    anchors: [
      "External Fabriq snapshot 2026-12-23 (USD, month-to-date): score 46; profit 2, capital 58, fee 52, consistency 81, loss 76; local MTD inputs net -$0.49, fees $36.45, liquidity PnL -$36.94, capital at work $17.79, deposits $2,777.83.",
      "External Fabriq snapshot 2026-12-23 (USD, calendar week Sun-to-today): score 48; profit 8, capital 47, fee 66, consistency 71, loss 79; window-matched ledger 24 priced closes, net +$4.42, PF 1.46, avg hold 2.86h.",
      "External Fabriq snapshot 2026-12-21 (USD, month-to-date): score 44; profit 1, capital 48, fee 49, consistency 83, loss 78; active $50.04 -> $50.32.",
      "Prism v1 snapshot on the same ledger: score 23.67; profit/capital/fee 0, consistency 65.81, loss 91.97; 79/101 closed scored, 1 open excluded.",
      "Public Fabriq example: profit ~19-21, capital ~87, fee ~58-63, consistency ~86.",
    ],
    notes: [
      "profitEarned uses positive NET PnL (max(netPnl, 0)) with reference $50 / 0.5 SOL: a net-negative month scores 0 and a +$4.42 week scores ~8.5 (Fabriq week anchor 8).",
      "capitalEfficiency uses positive gross PnL over total deposited capital (reference 1.33% per period), replacing the churn-inflated time-weighted average capital at work; 1.16% -> ~58 vs Fabriq 58, and time-weighted metrics remain reported.",
      "feeEfficiency decays exponentially in max(0, -liquidityPnl) / fees with decay 0.65: fees $36.45 with IL -$36.94 -> ~51.8 vs Fabriq 52 instead of clamping to 0; rewards-only stays 0.",
      "consistency applies a concave 0.45 partial-credit transform to the 60/20/20 win-rate/pool/day-evenness blend.",
      "lossControl decays against a 3.5% worst-depth reference calibrated from the snapshot (Prism 91.97 -> Fabriq 78).",
      "Two-snapshot fit limitation: only the 2026-12-23 month/week cards (plus the same-day 2026-12-21 month card) from one account were fitted; Fabriq's week is Sun-to-today (not a local trailing window), scored policy cohorts differ, and two snapshots cannot uniquely identify the curves, so the fit may overfit this account — verify against independent snapshots before treating deltas as formula error.",
      "Fabriq does not publish exact dimension formulas; these curves remain heuristic (official:false) and external snapshots are required to verify or revise them.",
    ],
  };
}

function trailingWindowBlock(
  positions: ReadonlyArray<PositionRecord | LpScorePosition>,
  openPositions: ReadonlyArray<PositionRecord | LpScorePosition>,
  nowMs: number,
  days: number,
  label: ReportLpScoreWindowLabel,
  includeOpenPositions: boolean,
): ReportLpScoreWindowBlock {
  const fromMs = nowMs - days * DAY_MS;
  return {
    label,
    fromMs,
    toMs: nowMs,
    sol: computeLpScore({
      positions,
      openPositions,
      currency: "sol",
      fromMs,
      toMs: nowMs,
      includeOpenPositions,
    }),
    usd: computeLpScore({
      positions,
      openPositions,
      currency: "usd",
      fromMs,
      toMs: nowMs,
      includeOpenPositions,
    }),
  };
}

/**
 * Build the `prism report` LP score diagnostic block: current UTC month to date
 * in both SOL (primary, matching Fabriq's "Scored in SOL" toggle) and USD,
 * plus trailing 7d/30d windows for regime comparison. Active positions are
 * reported in `activeScope`; pass `includeOpenPositions` for the diagnostic
 * open-inclusive score (default closed-only, matching Fabriq's documented
 * scope).
 */
export function buildReportLpScore(
  positions: ReadonlyArray<PositionRecord | LpScorePosition>,
  nowMs: number,
  openPositions: ReadonlyArray<PositionRecord | LpScorePosition> = [],
  options: ReportLpScoreOptions = {},
): ReportLpScoreBlock {
  const now = sanitizeNowMs(nowMs);
  const { fromMs, toMs } = utcMonthToDateWindow(now);
  const includeOpenPositions = options.includeOpenPositions === true;
  const sol = computeLpScore({
    positions,
    openPositions,
    currency: "sol",
    fromMs,
    toMs: now,
    includeOpenPositions,
  });
  const usd = computeLpScore({
    positions,
    openPositions,
    currency: "usd",
    fromMs,
    toMs: now,
    includeOpenPositions,
  });
  return {
    modelVersion: LP_SCORE_MODEL_VERSION,
    official: false,
    note: LP_SCORE_NOTE,
    period: { fromMs, toMs, label: "month-to-date-utc" },
    sol,
    usd,
    levers: {
      usd: buildLpScoreLevers(usd),
      sol: buildLpScoreLevers(sol),
    },
    windows: {
      trailing7d: trailingWindowBlock(
        positions,
        openPositions,
        now,
        7,
        "trailing-7d",
        includeOpenPositions,
      ),
      trailing30d: trailingWindowBlock(
        positions,
        openPositions,
        now,
        30,
        "trailing-30d",
        includeOpenPositions,
      ),
    },
    activeScope: activeScopeFor(openPositions, includeOpenPositions),
    policyCoverage: policyCoverageBlock(),
    calibration: calibrationBlock(),
  };
}

/**
 * Blood-primary `buildReportLpScore`: every LP-score window dispatches its
 * integer decisions through the `scoring` kernel family. Kernel failure or an
 * off-grid input falls back to the retained synchronous TypeScript oracle.
 */
export async function buildReportLpScorePrimary(
  positions: ReadonlyArray<PositionRecord | LpScorePosition>,
  nowMs: number,
  openPositions: ReadonlyArray<PositionRecord | LpScorePosition> = [],
  options: ReportLpScoreOptions = {},
  deps: ScoringKernelDeps = {},
): Promise<ReportLpScoreBlock> {
  try {
    const now = sanitizeNowMs(nowMs);
    const { fromMs, toMs } = utcMonthToDateWindow(now);
    const includeOpenPositions = options.includeOpenPositions === true;
    const score = (currency: LpScoreCurrency, windowFromMs: number) =>
      computeLpScorePrimary(
        {
          positions,
          openPositions,
          currency,
          fromMs: windowFromMs,
          toMs: now,
          includeOpenPositions,
        },
        deps,
      );
    const sol = await score("sol", fromMs);
    const usd = await score("usd", fromMs);
    const trailing = async (
      days: number,
      label: ReportLpScoreWindowLabel,
    ): Promise<ReportLpScoreWindowBlock> => {
      const windowFromMs = now - days * DAY_MS;
      const windowSol = await score("sol", windowFromMs);
      const windowUsd = await score("usd", windowFromMs);
      return { label, fromMs: windowFromMs, toMs: now, sol: windowSol, usd: windowUsd };
    };
    return {
      modelVersion: LP_SCORE_MODEL_VERSION,
      official: false,
      note: LP_SCORE_NOTE,
      period: { fromMs, toMs, label: "month-to-date-utc" },
      sol,
      usd,
      levers: {
        usd: buildLpScoreLevers(usd),
        sol: buildLpScoreLevers(sol),
      },
      windows: {
        trailing7d: await trailing(7, "trailing-7d"),
        trailing30d: await trailing(30, "trailing-30d"),
      },
      activeScope: activeScopeFor(openPositions, includeOpenPositions),
      policyCoverage: policyCoverageBlock(),
      calibration: calibrationBlock(),
    };
  } catch (error) {
    logger.debug(
      `[scoring] LP score primary kernel unavailable; using the TypeScript oracle (${error instanceof Error ? error.message : String(error)})`,
    );
    return buildReportLpScore(positions, nowMs, openPositions, options);
  }
}
