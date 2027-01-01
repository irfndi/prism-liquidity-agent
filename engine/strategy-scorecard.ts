/**
 * Strategy scorecard (pure, read-only evidence) for closed live and paper
 * cohorts. Breaks the closed ledger down by the research dimensions:
 *
 * - entry `marketStage` stamped on the ENTER event metadata (#574),
 * - ticket-size and entry-overhead burden buckets (#590),
 * - observed fee-realization arm derived from `position_events` (#594),
 * - hold duration (closed - opened) and the quote-leg token symbol,
 * - hold-duration bucket × EXIT reason cross-tab (PRIS-235): the EXIT
 *   event's recorded reason tag per hold bucket so a future hold-duration
 *   exit policy can be counterfactually evaluated.
 *
 * Mark-to-market snapshots at 15m / 60m / 4h after entry are NOT reported:
 * the ledger records no position-valuation history (positions carry only the
 * latest `current_value_usd`/`highest_value_usd`, and `position_events` has
 * ENTER / EXIT / EXIT_ATTEMPT / CLAIM / COMPOUND / REBALANCE rows, no MARK).
 * A marks table would need one row per open position per cadence with
 * `position_id`, `marked_at`, `elapsed_ms` (since entry), `mark_value_usd`
 * and the valuation source (`mark_source`) so a future policy can be scored
 * counterfactually without reconstructing bin math from pool snapshots.
 *
 * Diagnostic evidence only: nothing here feeds a live strategy knob, config
 * default or sizing decision. Quarantined non-economic closes are excluded
 * (counted separately) exactly like the market-stage attribution report.
 */

import { computeFeeEfficiency } from "./book-economics.js";
import { exitReasonTag } from "./exit-reason.js";
import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  type QuarantineReason,
} from "./ledger-classification.js";
import type { MarketStage } from "./market-stage.js";
import { hasMeasuredEntryOverhead } from "./pnl.js";

export type StrategyScorecardCohort = "live" | "paper";

type FeeRealizationArm =
  | "auto_compound"
  | "accumulate_sol"
  | "accumulate_quote"
  | "claim_to_wallet"
  | "exit_sweep"
  | "unobserved";

interface ScorecardFeeEventCounts {
  readonly compoundEvents: number;
  readonly solConversionEvents: number;
  readonly quoteConversionEvents: number;
  readonly periodicClaimEvents: number;
  readonly exitSweepEvents: number;
}

export interface StrategyScorecardPosition {
  readonly marketStage: string | null | undefined;
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number | null;
  readonly entryOverheadUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number | null;
  readonly feeEvents?: ScorecardFeeEventCounts | null | undefined;
  readonly provenanceKind?: string | null | undefined;
  readonly emptyReap?: boolean | null | undefined;
  readonly entryFillVerified?: boolean | null | undefined;
  readonly repaired?: boolean | null | undefined;
  readonly openedAt?: number | null | undefined;
  readonly closedAt?: number | null | undefined;
  readonly tokenYSymbol?: string | null | undefined;
  /** EXIT event `exitReason` (or legacy `reasoning`/`reason`); null = unrecorded. */
  readonly exitReason?: string | null | undefined;
}

interface StrategyScorecardMetrics {
  readonly closes: number;
  readonly pricedCloses: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRatePct: number | null;
  readonly netPnlUsd: number | null;
  readonly expectancyUsd: number | null;
  readonly profitFactor: number | null;
  readonly totalDepositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly grossFeeYieldOnDeployedPct: number | null;
  readonly avgEntryOverheadUsd: number | null;
  readonly overheadRatePct: number | null;
  readonly netAfterCostPnlPct: number | null;
}

interface StrategyScorecardRow extends StrategyScorecardMetrics {
  readonly key: string;
  readonly label: string;
}

/** One hold-duration bucket × EXIT-reason cell (only non-empty cells are listed). */
export interface StrategyScorecardHoldExitRow extends StrategyScorecardMetrics {
  readonly holdBucket: string;
  readonly holdBucketLabel: string;
  readonly exitReason: string;
}

export interface StrategyScorecardCohortReport {
  readonly cohort: StrategyScorecardCohort;
  readonly closedTrades: number;
  readonly pricedCloses: number;
  readonly quarantinedCloses: number;
  readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
  readonly byMarketStage: ReadonlyArray<StrategyScorecardRow>;
  readonly byTicketBucket: ReadonlyArray<StrategyScorecardRow>;
  readonly byOverheadBucket: ReadonlyArray<StrategyScorecardRow>;
  readonly byFeeRealizationArm: ReadonlyArray<StrategyScorecardRow>;
  readonly holdDurationBuckets: ReadonlyArray<StrategyScorecardRow>;
  readonly quoteTokenBuckets: ReadonlyArray<StrategyScorecardRow>;
  readonly holdDurationByExitReason: ReadonlyArray<StrategyScorecardHoldExitRow>;
}

export interface StrategyScorecardReport {
  readonly generatedAt: number;
  readonly windowMs: number;
  readonly live: StrategyScorecardCohortReport;
  readonly paper: StrategyScorecardCohortReport | null;
  readonly liveDbPath: string;
  readonly paperDbPath: string | null;
  readonly note: string;
}

interface BucketDefinition {
  readonly key: string;
  readonly label: string;
}

const MARKET_STAGE_ORDER: ReadonlyArray<MarketStage> = [
  "growth",
  "reversal",
  "crash",
  "thin",
  "unknown",
];

const TICKET_BUCKETS: ReadonlyArray<BucketDefinition> = [
  { key: "dust", label: "<$15" },
  { key: "small", label: "$15-25" },
  { key: "mid", label: "$25-40" },
  { key: "large", label: "$40-60" },
  { key: "whale", label: "$60+" },
  { key: "unknown", label: "unknown" },
];

const OVERHEAD_BUCKETS: ReadonlyArray<BucketDefinition> = [
  { key: "under-2pct", label: "<=2%" },
  { key: "2-5pct", label: "2-5%" },
  { key: "5-10pct", label: "5-10%" },
  { key: "over-10pct", label: ">10%" },
  { key: "unmeasured", label: "unmeasured" },
];

const FEE_ARM_BUCKETS: ReadonlyArray<BucketDefinition> = [
  { key: "auto_compound", label: "auto_compound" },
  { key: "accumulate_sol", label: "accumulate_sol" },
  { key: "accumulate_quote", label: "accumulate_quote" },
  { key: "claim_to_wallet", label: "claim_to_wallet" },
  { key: "exit_sweep", label: "exit_sweep" },
  { key: "unobserved", label: "unobserved" },
];

const HOLD_DURATION_BUCKETS: ReadonlyArray<BucketDefinition> = [
  { key: "under-15m", label: "<15m" },
  { key: "15m-1h", label: "15m-1h" },
  { key: "1h-4h", label: "1h-4h" },
  { key: "4h-12h", label: "4h-12h" },
  { key: "12h-plus", label: ">=12h" },
  { key: "unknown", label: "unknown" },
];

const QUOTE_TOKEN_BUCKETS: ReadonlyArray<BucketDefinition> = [
  { key: "sol", label: "SOL" },
  { key: "usdc", label: "USDC" },
  { key: "stable-other", label: "stable-other" },
  { key: "exotic", label: "exotic" },
  { key: "unknown", label: "unknown" },
];

export const STRATEGY_SCORECARD_NOTE =
  "diagnostic evidence only: no strategy knob or default is derived; cohorts slice closed positions by ENTER marketStage, deposited-USD ticket size, measured entry-overhead burden (overhead / ticket), the fee-realization arm observed in position_events (precedence: COMPOUND -> auto_compound, fee_accumulation -> accumulate_sol/accumulate_quote, periodic CLAIM without disposition -> claim_to_wallet, exit_sweep only -> exit_sweep; a position mixing dispositions lands in the first arm in that order), hold duration (closed - opened; missing or negative timestamps land in unknown) and the quote-leg tokenY symbol (SOL/WSOL, USDC, stable-other USDT/PYUSD/EURC, exotic, unknown); the hold-duration x EXIT-reason cross-tab pairs each hold bucket with the bracket tag on the EXIT event's recorded exitReason (unrecorded reasons land in unknown); mark-to-market snapshots 15m/60m/4h after entry are not reported because the ledger records no position valuation history";

function normalizeStage(value: string | null | undefined): MarketStage {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === "growth" ||
    normalized === "reversal" ||
    normalized === "crash" ||
    normalized === "thin"
  ) {
    return normalized;
  }
  return "unknown";
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

function ticketBucketKey(depositedUsd: number | null | undefined): string {
  const deposit = finiteOrNull(depositedUsd);
  if (deposit === null || deposit <= 0) return "unknown";
  if (deposit < 15) return "dust";
  if (deposit < 25) return "small";
  if (deposit < 40) return "mid";
  if (deposit < 60) return "large";
  return "whale";
}

function overheadRate(
  entryOverheadUsd: number | null | undefined,
  depositedUsd: number | null | undefined,
): number | null {
  if (!hasMeasuredEntryOverhead(entryOverheadUsd)) return null;
  const deposit = finiteOrNull(depositedUsd);
  if (deposit === null || deposit <= 0) return null;
  return (entryOverheadUsd! / deposit) * 100;
}

function overheadBucketKey(row: StrategyScorecardPosition): string {
  const rate = overheadRate(row.entryOverheadUsd, row.depositedUsd);
  if (rate === null) return "unmeasured";
  if (rate <= 2) return "under-2pct";
  if (rate <= 5) return "2-5pct";
  if (rate <= 10) return "5-10pct";
  return "over-10pct";
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

function holdDurationBucketKey(row: StrategyScorecardPosition): string {
  const openedAt = finiteOrNull(row.openedAt);
  const closedAt = finiteOrNull(row.closedAt);
  if (openedAt === null || closedAt === null || openedAt < 0 || closedAt < 0) return "unknown";
  if (closedAt < openedAt) return "unknown";
  const durationMs = closedAt - openedAt;
  if (durationMs < 15 * MINUTE_MS) return "under-15m";
  if (durationMs < HOUR_MS) return "15m-1h";
  if (durationMs < 4 * HOUR_MS) return "1h-4h";
  if (durationMs < 12 * HOUR_MS) return "4h-12h";
  return "12h-plus";
}

function quoteTokenBucketKey(row: StrategyScorecardPosition): string {
  const symbol = (row.tokenYSymbol ?? "").trim().toUpperCase();
  if (symbol.length === 0) return "unknown";
  if (symbol === "SOL" || symbol === "WSOL") return "sol";
  if (symbol === "USDC") return "usdc";
  if (symbol === "USDT" || symbol === "PYUSD" || symbol === "EURC") return "stable-other";
  return "exotic";
}

/** EXIT-reason tag (first `[bracket]` tag, legacy prefixes mapped); unrecorded → unknown. */
function normalizeExitReason(raw: string | null | undefined): string {
  const tagged = exitReasonTag(raw).trim().toLowerCase();
  return tagged.length > 0 ? tagged : "unknown";
}

/** Classify the observed fee-realization disposition for one closed position. */
function classifyFeeRealizationArm(
  counts: ScorecardFeeEventCounts | null | undefined,
): FeeRealizationArm {
  if (counts == null) return "unobserved";
  if (counts.compoundEvents > 0) return "auto_compound";
  if (counts.solConversionEvents > 0) return "accumulate_sol";
  if (counts.quoteConversionEvents > 0) return "accumulate_quote";
  if (counts.periodicClaimEvents > 0) return "claim_to_wallet";
  if (counts.exitSweepEvents > 0) return "exit_sweep";
  return "unobserved";
}

interface RowAccumulator {
  closes: number;
  pricedCloses: number;
  wins: number;
  losses: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  totalDepositedUsd: number;
  claimedFeesUsd: number;
  measuredOverheadUsd: number;
  measuredOverheadCount: number;
  measuredOverheadRateUsd: number;
  measuredOverheadDepositsUsd: number;
}

function emptyAccumulator(): RowAccumulator {
  return {
    closes: 0,
    pricedCloses: 0,
    wins: 0,
    losses: 0,
    netPnlUsd: 0,
    grossProfitUsd: 0,
    grossLossUsd: 0,
    totalDepositedUsd: 0,
    claimedFeesUsd: 0,
    measuredOverheadUsd: 0,
    measuredOverheadCount: 0,
    measuredOverheadRateUsd: 0,
    measuredOverheadDepositsUsd: 0,
  };
}

function applyRealized(acc: RowAccumulator, realized: number | null): void {
  if (realized === null) return;
  acc.pricedCloses += 1;
  acc.netPnlUsd += realized;
  if (realized > 0) {
    acc.wins += 1;
    acc.grossProfitUsd += realized;
  } else if (realized < 0) {
    acc.losses += 1;
    acc.grossLossUsd += Math.abs(realized);
  }
}

function applyRow(acc: RowAccumulator, row: StrategyScorecardPosition): void {
  acc.closes += 1;
  const deposited = finiteOrNull(row.depositedUsd);
  if (deposited !== null && deposited > 0) acc.totalDepositedUsd += deposited;
  const fees = finiteOrNull(row.cumulativeFeesClaimedUsd);
  if (fees !== null && fees > 0) acc.claimedFeesUsd += fees;
  if (hasMeasuredEntryOverhead(row.entryOverheadUsd)) {
    acc.measuredOverheadUsd += row.entryOverheadUsd!;
    acc.measuredOverheadCount += 1;
    if (deposited !== null && deposited > 0) {
      acc.measuredOverheadRateUsd += row.entryOverheadUsd!;
      acc.measuredOverheadDepositsUsd += deposited;
    }
  }
  applyRealized(acc, finiteOrNull(row.realizedPnlUsd));
}

function toMetrics(acc: RowAccumulator): StrategyScorecardMetrics {
  const efficiency = computeFeeEfficiency({
    deployedCapitalUsd: acc.totalDepositedUsd,
    claimedFeesUsd: acc.claimedFeesUsd,
    netAfterCostPnlUsd: acc.pricedCloses > 0 ? acc.netPnlUsd : null,
  });
  return {
    closes: acc.closes,
    pricedCloses: acc.pricedCloses,
    wins: acc.wins,
    losses: acc.losses,
    winRatePct: acc.pricedCloses > 0 ? (acc.wins / acc.pricedCloses) * 100 : null,
    netPnlUsd: acc.pricedCloses > 0 ? acc.netPnlUsd : null,
    expectancyUsd: acc.pricedCloses > 0 ? acc.netPnlUsd / acc.pricedCloses : null,
    profitFactor: acc.grossLossUsd > 0 ? acc.grossProfitUsd / acc.grossLossUsd : null,
    totalDepositedUsd: acc.totalDepositedUsd,
    claimedFeesUsd: acc.claimedFeesUsd,
    grossFeeYieldOnDeployedPct: efficiency.grossFeeYieldOnDeployedPct,
    avgEntryOverheadUsd:
      acc.measuredOverheadCount > 0 ? acc.measuredOverheadUsd / acc.measuredOverheadCount : null,
    overheadRatePct:
      acc.measuredOverheadDepositsUsd > 0
        ? (acc.measuredOverheadRateUsd / acc.measuredOverheadDepositsUsd) * 100
        : null,
    netAfterCostPnlPct: efficiency.netAfterCostPnlPct,
  };
}

function toRow(definition: BucketDefinition, acc: RowAccumulator): StrategyScorecardRow {
  return { key: definition.key, label: definition.label, ...toMetrics(acc) };
}

/**
 * Cross-tab of hold-duration bucket × EXIT reason. Only buckets/reasons with
 * closes are listed; rows order by the hold bucket order, then exit reason.
 */
function buildHoldExitCrossTab(
  rows: ReadonlyArray<StrategyScorecardPosition>,
): StrategyScorecardHoldExitRow[] {
  const bucketOrder = new Map(HOLD_DURATION_BUCKETS.map((bucket, index) => [bucket.key, index]));
  const bucketLabels = new Map(HOLD_DURATION_BUCKETS.map((bucket) => [bucket.key, bucket.label]));
  const cells = new Map<string, { holdBucket: string; exitReason: string; acc: RowAccumulator }>();
  for (const row of rows) {
    const holdBucket = holdDurationBucketKey(row);
    const exitReason = normalizeExitReason(row.exitReason);
    const key = `${holdBucket}\u0000${exitReason}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { holdBucket, exitReason, acc: emptyAccumulator() };
      cells.set(key, cell);
    }
    applyRow(cell.acc, row);
  }
  return [...cells.values()]
    .sort(
      (a, b) =>
        (bucketOrder.get(a.holdBucket) ?? 99) - (bucketOrder.get(b.holdBucket) ?? 99) ||
        a.exitReason.localeCompare(b.exitReason),
    )
    .map((cell) => ({
      holdBucket: cell.holdBucket,
      holdBucketLabel: bucketLabels.get(cell.holdBucket) ?? cell.holdBucket,
      exitReason: cell.exitReason,
      ...toMetrics(cell.acc),
    }));
}

function summarizeBuckets(
  definitions: ReadonlyArray<BucketDefinition>,
  rows: ReadonlyArray<StrategyScorecardPosition>,
  keyOf: (row: StrategyScorecardPosition) => string,
): StrategyScorecardRow[] {
  const accumulators = new Map<string, RowAccumulator>(
    definitions.map((definition) => [definition.key, emptyAccumulator()]),
  );
  const fallback = definitions[definitions.length - 1]!;
  for (const row of rows) {
    const key = keyOf(row);
    const acc = accumulators.get(key) ?? accumulators.get(fallback.key)!;
    applyRow(acc, row);
  }
  return definitions.map((definition) =>
    toRow(definition, accumulators.get(definition.key) ?? emptyAccumulator()),
  );
}

function marketStageDefinitions(): ReadonlyArray<BucketDefinition> {
  return MARKET_STAGE_ORDER.map((stage) => ({ key: stage, label: stage }));
}

export function buildStrategyScorecardCohort(
  cohort: StrategyScorecardCohort,
  allCloses: ReadonlyArray<StrategyScorecardPosition>,
): StrategyScorecardCohortReport {
  const quarantinedByReason = emptyQuarantineByReason();
  let quarantinedCloses = 0;
  const rows: StrategyScorecardPosition[] = [];
  for (const close of allCloses) {
    const classification = classifyLedgerRow({
      depositedUsd: close.depositedUsd,
      realizedPnlUsd: close.realizedPnlUsd,
      provenanceKind: close.provenanceKind,
      emptyReap: close.emptyReap,
      entryFillVerified: close.entryFillVerified,
      repaired: close.repaired,
    });
    if (!classification.economic && classification.quarantineReason !== null) {
      quarantinedCloses += 1;
      quarantinedByReason[classification.quarantineReason] += 1;
      continue;
    }
    rows.push(close);
  }
  const pricedCloses = rows.filter((row) => finiteOrNull(row.realizedPnlUsd) !== null).length;
  return {
    cohort,
    closedTrades: rows.length,
    pricedCloses,
    quarantinedCloses,
    quarantinedByReason,
    byMarketStage: summarizeBuckets(marketStageDefinitions(), rows, (row) =>
      normalizeStage(row.marketStage),
    ),
    byTicketBucket: summarizeBuckets(TICKET_BUCKETS, rows, (row) =>
      ticketBucketKey(row.depositedUsd),
    ),
    byOverheadBucket: summarizeBuckets(OVERHEAD_BUCKETS, rows, overheadBucketKey),
    byFeeRealizationArm: summarizeBuckets(FEE_ARM_BUCKETS, rows, (row) =>
      classifyFeeRealizationArm(row.feeEvents),
    ),
    holdDurationBuckets: summarizeBuckets(HOLD_DURATION_BUCKETS, rows, holdDurationBucketKey),
    quoteTokenBuckets: summarizeBuckets(QUOTE_TOKEN_BUCKETS, rows, quoteTokenBucketKey),
    holdDurationByExitReason: buildHoldExitCrossTab(rows),
  };
}
