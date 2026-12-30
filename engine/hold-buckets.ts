/**
 * Hold-time bucket attribution (pure, read-only reporting).
 *
 * Competitor-bot forensics: aggregate win-rate said "60% winners" while the
 * bucket was -$44.7 — losses out-earned wins. This module slices closed
 * positions by how long they were held (<1h / 1–6h / 6–48h / >48h), crossed
 * with lane (position_mode) and exit reason, and reports EXPECTANCY (avg
 * win, avg loss, profit factor) alongside net PnL — the numbers that decide
 * whether a bucket's activity should exist at all.
 *
 * USD plus, side-by-side, SOL expectancy from the STORED dual-denominated
 * figure (`realized_pnl_sol`, stamped at close from the validated live SOL
 * prices at entry/exit — event-time dynamic conversion, never a static or
 * current price). Rows without that column value (legacy/unpriced closes)
 * stay unknown in the SOL stats: counted in `closes`, never in SOL PnL.
 * A close can be a USD win and a SOL loss (SOL beta), so the SOL stats are
 * tallied independently, not derived from the USD sign. Unknown stays
 * unknown elsewhere too: closes with missing/invalid timestamps land in
 * the `unknown` bucket, NULL realized PnL counts toward closes but never
 * toward PnL.
 *
 * Pure module (like rule-attribution.ts): no I/O. The CLI supplies rows.
 */

import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  type LedgerClassification,
  type QuarantineReason,
} from "./ledger-classification.js";
import {
  classifyLedgerRowsKernel,
  holdBucketBatch,
  type AnalyticsKernelDeps,
} from "./blood-analytics-kernels.js";
import { createLogger } from "./logger.js";

const logger = createLogger("blood-analytics-fallback");

export type HoldBucket = "<1h" | "1-6h" | "6-48h" | ">48h" | "unknown";

const HOLD_BUCKET_ORDER: ReadonlyArray<HoldBucket> = ["<1h", "1-6h", "6-48h", ">48h", "unknown"];

const HOUR_MS = 3_600_000;

/** Bucket a hold duration; anything unmeasurable is `unknown`, never guessed. */
export function bucketForHoldMs(holdMs: number | null | undefined): HoldBucket {
  if (holdMs === null || holdMs === undefined || !Number.isFinite(holdMs) || holdMs < 0) {
    return "unknown";
  }
  if (holdMs < HOUR_MS) return "<1h";
  if (holdMs < 6 * HOUR_MS) return "1-6h";
  if (holdMs < 48 * HOUR_MS) return "6-48h";
  return ">48h";
}

export interface HoldBucketClose {
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly realizedPnlUsd: number | null;
  /**
   * Stored SOL-denominated realized PnL (`realized_pnl_sol`), converted at
   * the event-time SOL prices stamped at entry/exit. Null/absent (legacy or
   * unpriced close) = unknown SOL outcome — never converted here at any
   * static or current price.
   */
  readonly realizedPnlSol?: number | null | undefined;
  /** Stored cost basis (quarantine classification needs it); absent = unknown. */
  readonly depositedUsd?: number | null | undefined;
  /** EXIT/ENTER metadata kind ("tx_history_backfill" for synthetic rows). */
  readonly provenanceKind?: string | null | undefined;
  /** EXIT metadata emptyReap (proven-empty account — non-economic). */
  readonly emptyReap?: boolean | null | undefined;
  /** ENTER fillVerified (false = unverified fill read). */
  readonly entryFillVerified?: boolean | null | undefined;
  /** Stamped by chain-ledger repair (measured deposit + realized). */
  readonly repaired?: boolean | null | undefined;
  /** Lane: `position_mode` ("launch" | "fallen-angel" | "hot-window" | …); null → "normal". */
  readonly positionMode: string | null;
  /** Exit-reason tag from the EXIT audit row; null → "unknown". */
  readonly exitReason: string | null;
}

interface BucketStats {
  readonly closes: number;
  readonly pricedCloses: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number | null;
  readonly netPnlUsd: number;
  readonly avgWinUsd: number | null;
  /** Signed (negative) average loss, or null when there are no losses. */
  readonly avgLossUsd: number | null;
  readonly profitFactor: number | null;
  /** Net USD per priced close — the expectancy the win-rate hides. */
  readonly expectancyUsd: number | null;
  /** SOL-denominated mirror over the stored event-time SOL PnL subset. */
  readonly sol: BucketSolStats;
}

/** SOL expectancy over closes with a stored dual-denominated SOL PnL. */
export interface BucketSolStats {
  /** Closes carrying a finite stored `realized_pnl_sol`. */
  readonly solPricedCloses: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number | null;
  /** Net stored SOL PnL, or null when no close is SOL-priced (unknown, never 0). */
  readonly netPnlSol: number | null;
  readonly avgWinSol: number | null;
  /** Signed (negative) average SOL loss, or null when there are no SOL losses. */
  readonly avgLossSol: number | null;
  readonly profitFactor: number | null;
  /** Net SOL per SOL-priced close — SOL-beta expectancy beside the USD one. */
  readonly expectancySol: number | null;
}

interface HoldBucketRow extends BucketStats {
  readonly bucket: HoldBucket;
  readonly lane: string;
  readonly exitReason: string;
}

interface HoldBucketTotal extends BucketStats {
  readonly bucket: HoldBucket;
}

export interface HoldBucketReport {
  readonly rows: ReadonlyArray<HoldBucketRow>;
  readonly bucketTotals: ReadonlyArray<HoldBucketTotal>;
  /** Non-economic closes excluded from every bucket above (additive). */
  readonly quarantinedCloses: number;
  readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
}

interface StatsAccumulator {
  closes: number;
  pricedCloses: number;
  wins: number;
  losses: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
  solPricedCloses: number;
  solWins: number;
  solLosses: number;
  netPnlSol: number;
  grossProfitSol: number;
  grossLossSol: number;
}

function emptyAccumulator(): StatsAccumulator {
  return {
    closes: 0,
    pricedCloses: 0,
    wins: 0,
    losses: 0,
    netPnlUsd: 0,
    grossProfitUsd: 0,
    grossLossUsd: 0,
    solPricedCloses: 0,
    solWins: 0,
    solLosses: 0,
    netPnlSol: 0,
    grossProfitSol: 0,
    grossLossSol: 0,
  };
}

function applyClose(acc: StatsAccumulator, close: HoldBucketClose): void {
  acc.closes += 1;
  // SOL tally is independent of the USD tally: it keys off the stored dual
  // figure only (cast at close from event-time SOL prices), so its sign can
  // diverge from USD (SOL beta) and a missing SOL figure never fabricates
  // a SOL outcome — the close simply stays out of the SOL subset.
  const realizedSol = close.realizedPnlSol;
  if (realizedSol != null && Number.isFinite(realizedSol)) {
    acc.solPricedCloses += 1;
    acc.netPnlSol += realizedSol;
    if (realizedSol > 0) {
      acc.solWins += 1;
      acc.grossProfitSol += realizedSol;
    } else if (realizedSol < 0) {
      acc.solLosses += 1;
      acc.grossLossSol += Math.abs(realizedSol);
    }
  }
  const realized = close.realizedPnlUsd;
  if (realized === null || !Number.isFinite(realized)) return;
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

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function toSolStats(acc: StatsAccumulator): BucketSolStats {
  return {
    solPricedCloses: acc.solPricedCloses,
    wins: acc.solWins,
    losses: acc.solLosses,
    winRate: ratio(acc.solWins, acc.solWins + acc.solLosses),
    netPnlSol: acc.solPricedCloses > 0 ? acc.netPnlSol : null,
    avgWinSol: ratio(acc.grossProfitSol, acc.solWins),
    avgLossSol: acc.solLosses > 0 ? -(acc.grossLossSol / acc.solLosses) : null,
    profitFactor: acc.grossLossSol > 0 ? acc.grossProfitSol / acc.grossLossSol : null,
    expectancySol: ratio(acc.netPnlSol, acc.solPricedCloses),
  };
}

function toStats(acc: StatsAccumulator): BucketStats {
  return {
    closes: acc.closes,
    pricedCloses: acc.pricedCloses,
    wins: acc.wins,
    losses: acc.losses,
    winRate: ratio(acc.wins, acc.wins + acc.losses),
    netPnlUsd: acc.netPnlUsd,
    avgWinUsd: ratio(acc.grossProfitUsd, acc.wins),
    avgLossUsd: acc.losses > 0 ? -(acc.grossLossUsd / acc.losses) : null,
    profitFactor: acc.grossLossUsd > 0 ? acc.grossProfitUsd / acc.grossLossUsd : null,
    expectancyUsd: ratio(acc.netPnlUsd, acc.pricedCloses),
    sol: toSolStats(acc),
  };
}

function laneLabel(close: HoldBucketClose): string {
  const mode = close.positionMode?.trim();
  return mode !== undefined && mode.length > 0 ? mode : "normal";
}

function exitReasonLabel(close: HoldBucketClose): string {
  const reason = close.exitReason?.trim();
  return reason !== undefined && reason.length > 0 ? reason : "unknown";
}

function holdDurationOf(close: HoldBucketClose): number | null {
  if (close.closedAtMs === null || !Number.isFinite(close.closedAtMs)) return null;
  if (!Number.isFinite(close.openedAtMs)) return null;
  return close.closedAtMs - close.openedAtMs;
}

function bucketOf(close: HoldBucketClose): HoldBucket {
  return bucketForHoldMs(holdDurationOf(close));
}

/**
 * Build the bucket report. Rows are sorted by bucket order, then lane, then
 * exit reason; `bucketTotals` carries one aggregate per bucket present.
 */
interface QuarantinePartition {
  readonly closes: HoldBucketClose[];
  readonly quarantinedCloses: number;
  readonly quarantinedByReason: Record<QuarantineReason, number>;
}

/**
 * Precomputed classification/bucket verdicts for a report. The sync report
 * builder defaults to the retained TypeScript oracles; the async
 * `buildHoldBucketReportKernelPrimary` passes the Blood `analytics` verdicts.
 */
export interface HoldBucketVerdicts {
  readonly classificationOf: (close: HoldBucketClose) => LedgerClassification;
  readonly bucketOf: (close: HoldBucketClose) => HoldBucket;
}

function ledgerClassificationInput(close: HoldBucketClose) {
  return {
    depositedUsd: close.depositedUsd,
    realizedPnlUsd: close.realizedPnlUsd,
    provenanceKind: close.provenanceKind,
    emptyReap: close.emptyReap,
    entryFillVerified: close.entryFillVerified,
    repaired: close.repaired,
  };
}

function partitionQuarantinedCloses(
  closesIn: ReadonlyArray<HoldBucketClose>,
  classify: (close: HoldBucketClose) => LedgerClassification,
): QuarantinePartition {
  const quarantinedByReason = emptyQuarantineByReason();
  let quarantinedCloses = 0;
  const closes: HoldBucketClose[] = [];
  for (const close of closesIn) {
    const classification = classify(close);
    // A close with NO deposit field and no provenance/empty-reap evidence
    // is a legacy caller shape, not evidence of a zero basis: keep it.
    const callerOmitsClassificationFields =
      close.depositedUsd === undefined &&
      close.provenanceKind == null &&
      close.emptyReap == null &&
      close.entryFillVerified == null;
    if (
      !classification.economic &&
      classification.quarantineReason !== null &&
      !callerOmitsClassificationFields
    ) {
      quarantinedCloses += 1;
      quarantinedByReason[classification.quarantineReason] += 1;
      continue;
    }
    closes.push(close);
  }
  return { closes, quarantinedCloses, quarantinedByReason };
}

export function buildHoldBucketReport(
  allCloses: ReadonlyArray<HoldBucketClose>,
  verdicts?: HoldBucketVerdicts,
): HoldBucketReport {
  const classify =
    verdicts?.classificationOf ??
    ((close: HoldBucketClose) => classifyLedgerRow(ledgerClassificationInput(close)));
  const bucketFor = verdicts?.bucketOf ?? bucketOf;
  // Non-economic ledger history never enters a bucket: synthetic backfill
  // rows and empty reaps are counted separately with their reason.
  const { closes, quarantinedCloses, quarantinedByReason } = partitionQuarantinedCloses(
    allCloses,
    classify,
  );
  const rows = new Map<
    string,
    { bucket: HoldBucket; lane: string; exitReason: string; acc: StatsAccumulator }
  >();
  const totals = new Map<HoldBucket, StatsAccumulator>();

  for (const close of closes) {
    const bucket = bucketFor(close);
    const lane = laneLabel(close);
    const exitReason = exitReasonLabel(close);
    const key = `${bucket}\u0000${lane}\u0000${exitReason}`;
    const existing = rows.get(key);
    if (existing === undefined) {
      const acc = emptyAccumulator();
      rows.set(key, { bucket, lane, exitReason, acc });
      applyClose(acc, close);
    } else {
      applyClose(existing.acc, close);
    }
    const total = totals.get(bucket) ?? emptyAccumulator();
    totals.set(bucket, total);
    applyClose(total, close);
  }

  const bucketIndex = new Map(HOLD_BUCKET_ORDER.map((b, i) => [b, i]));
  const sortedRows: HoldBucketRow[] = [...rows.values()].map((row) => ({
    bucket: row.bucket,
    lane: row.lane,
    exitReason: row.exitReason,
    ...toStats(row.acc),
  }));
  sortedRows.sort(
    (a, b) =>
      (bucketIndex.get(a.bucket) ?? 99) - (bucketIndex.get(b.bucket) ?? 99) ||
      a.lane.localeCompare(b.lane) ||
      a.exitReason.localeCompare(b.exitReason),
  );

  const bucketTotals: HoldBucketTotal[] = HOLD_BUCKET_ORDER.filter((b) => totals.has(b)).map(
    (bucket) => ({ bucket, ...toStats(totals.get(bucket)!) }),
  );

  return { rows: sortedRows, bucketTotals, quarantinedCloses, quarantinedByReason };
}

/**
 * Blood-primary bucket report: the hold-bucket and closed-ledger-classification
 * decisions dispatch to the `analytics` kernel family, then the pure TS
 * aggregation formats the same report shape.
 */
export async function buildHoldBucketReportKernelPrimary(
  allCloses: ReadonlyArray<HoldBucketClose>,
  deps: AnalyticsKernelDeps = {},
): Promise<HoldBucketReport> {
  if (allCloses.length === 0) return buildHoldBucketReport(allCloses);
  try {
    const verdictByClose = new Map<
      HoldBucketClose,
      { classification: LedgerClassification; bucket: HoldBucket }
    >();
    const [classifications, buckets] = await Promise.all([
      classifyLedgerRowsKernel(allCloses.map(ledgerClassificationInput), deps),
      holdBucketBatch(allCloses.map(holdDurationOf), deps),
    ]);
    allCloses.forEach((close, index) => {
      verdictByClose.set(close, {
        classification: classifications[index] ?? { economic: true, quarantineReason: null },
        bucket: buckets[index] ?? "unknown",
      });
    });
    return buildHoldBucketReport(allCloses, {
      classificationOf: (close) =>
        verdictByClose.get(close)?.classification ?? {
          economic: true,
          quarantineReason: null,
        },
      bucketOf: (close) => verdictByClose.get(close)?.bucket ?? "unknown",
    });
  } catch (error) {
    // The JSON report/hold-bucket read must work without the Blood binary;
    // fall back to the retained TypeScript oracle rather than misreport.
    logger.debug(
      `[analytics] Blood hold-bucket kernel unavailable (${error instanceof Error ? error.message : String(error)}); using the TypeScript oracle`,
    );
    return buildHoldBucketReport(allCloses);
  }
}
