/**
 * PnL ledger audit — the regression guard for the 2026-11-26 defect.
 *
 * The defect: the exit measured the whole wallet delta (deposit + rent refund
 * + fees) while the entry recorded only the deposit, so every clean close
 * booked refunded rent as profit. A flat round trip read as +16% on a $20
 * position, which kept the rolling halt, the pool kill switch and the operator
 * dashboard all reading "winning" while the wallet drained.
 *
 * Two things are checked here:
 *
 * 1. **Identity** — for every closed position the ledger must satisfy
 *    `realized = withdrawn + priorFees + rewards − deposit − modeledCosts`.
 *    Drift means a writer bypassed the shared realized path.
 * 2. **Provenance** — a LIVE close after the rent fix must carry a measured
 *    `entry_overhead_usd`. Missing provenance means that row's realized value
 *    is gross of rent and cannot be trusted; it is reported (and, with
 *    `--apply-rent-backfill`, set to NULL with a `pricing` marker, following
 *    the same convention as an unpriced exit: unknown, never a fabricated 0).
 *    A stored 0 counts as missing (`hasMeasuredEntryOverhead`): funded live
 *    entries always pay rent, so matches the pre-fix measurement that stored
 *    0 for a failed snapshot.
 * 3. **Full-loss signature** — net withdrawn ≈ $0 while the EXIT event's
 *    cost-basis provenance records a material gross withdrawal. The identity
 *    in (1) balances on those rows (0 − deposit = realized), so only the
 *    gross figure exposes the $0 leg; flagged as drift.
 *
 * Pure planning, explicit apply. A re-run after applying plans nothing.
 */
import type { Database } from "bun:sqlite";
import {
  readLedgerAuditRowsKernel,
  type LedgerAuditDbRow,
  type LedgerAuditKernelDeps,
} from "./blood-ledger-audit-kernel.js";
import {
  classifyLedgerRow,
  summarizeQuarantine,
  type LedgerQuarantineSummary,
  type QuarantineReason,
} from "./ledger-classification.js";
import { computeRealizedPnlSol, hasMeasuredEntryOverhead } from "./pnl.js";

/**
 * Closes on/after this instant must carry measured rent provenance.
 *
 * 2026-08-09 is when #205 switched the exit to the measured wallet delta
 * (`1fb7fbd`), which is what started folding the rent refund into realized
 * PnL. Every close since then was written without an `entry_overhead_usd`
 * column existing at all, so they are all unprovenanced.
 */
export const RENT_BASIS_EPOCH_MS = Date.parse("2026-08-09T00:00:00Z");

const IDENTITY_EPSILON_USD = 0.05;

export type AuditStatus = "ok" | "drift" | "unpriced" | "rent-unaccounted";

export interface AuditRow {
  readonly positionId: string;
  readonly closedAt: number | null;
  readonly positionPubKey: string | null;
  readonly depositedUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly entryOverheadUsd: number | null;
  /** USD value the EXIT event recorded (the withdrawal, gross of overhead). */
  readonly withdrawnUsd: number | null;
  /**
   * Gross withdrawal (before entry-overhead subtraction) from the EXIT event
   * cost-basis provenance. Present on priced closes; its absence (legacy
   * rows) disables the full-loss signature check below.
   */
  readonly grossWithdrawnUsd?: number | null | undefined;
  readonly modeledCostsUsd: number | null;
  /** Lifetime fees claimed, INCLUDING the exit sweep credited after realized. */
  readonly feesUsd: number;
  readonly rewardsUsd: number;
  /** The exit sweep credited after realized — must not be added twice. */
  readonly sweepFeeUsd: number;
  /** Priced swept reward credited after realized (part of rewardsUsd). */
  readonly sweptRewardUsd?: number | null | undefined;
  /** Exact event-time prior (pre-sweep) SOL fee/reward legs (v52). */
  readonly priorFeesSol?: number | null | undefined;
  readonly priorRewardsSol?: number | null | undefined;
  /** Dual-denominated realized PnL in SOL (optional; legacy rows NULL). */
  readonly realizedPnlSol?: number | null | undefined;
  readonly entrySolPriceUsd?: number | null | undefined;
  readonly exitSolPriceUsd?: number | null | undefined;
  /** Settlement actualization provenance stamped on the EXIT event. */
  readonly actualizedToUsd?: number | null | undefined;
  readonly actualizedToSol?: number | null | undefined;
  /** ENTER fill proof (false = unverified zero-fill; null/absent = legacy/unknown). */
  readonly entryFillVerified?: boolean | null | undefined;
  /** EXIT/ENTER event metadata `kind` (e.g. "tx_history_backfill"). */
  readonly provenanceKind?: string | null | undefined;
  /** EXIT metadata `emptyReap` — proven-empty on-chain account. */
  readonly emptyReap?: boolean | null | undefined;
  /** EXIT metadata `chainLedgerRepaired` stamped by chain-ledger repair. */
  readonly repaired?: boolean | null | undefined;
}

type AuditFinding = {
  readonly positionId: string;
  readonly status: AuditStatus;
  /** Signed USD gap between reported and re-derived realized. */
  readonly driftUsd: number | null;
  readonly reason: string;
  /** Economic vs quarantined ledger classification (additive). */
  readonly classification?: "economic" | "quarantined";
  readonly quarantineReason?: QuarantineReason | null;
};

export interface PnlAudit {
  readonly closedCount: number;
  readonly findings: readonly AuditFinding[];
  readonly counts: Readonly<Record<AuditStatus, number>>;
  /** Positions whose phantom profit must be voided (rent-unaccounted, live). */
  readonly rentBackfill: readonly string[];
  /** Reported total as stored. */
  readonly reportedUsd: number;
  /** Total once rent-unaccounted rows are removed (they are unknown, not 0). */
  readonly adjustedUsd: number;
  /** Non-economic rows (backfill/empty-reap/zero-basis) kept out of every total. */
  readonly quarantined: LedgerQuarantineSummary;
  /** Closed rows classified economic (the population trusted totals describe). */
  readonly economicClosedCount: number;
}

/**
 * Re-derive realized PnL from the stored legs. Mirrors
 * `computeLedgerExitRealized`: withdrawn (already net of entry overhead on new
 * rows) + prior fees + rewards − deposit − modeled close costs.
 */
export function deriveRealizedUsd(row: AuditRow): number | null {
  if (row.depositedUsd === null || row.withdrawnUsd === null) return null;
  const costs = row.modeledCostsUsd ?? 0;
  // The withdrawal already contains the fees the close batch swept, and the
  // sweep is credited into `cumulative_fees_claimed_usd` AFTER realized is
  // computed. Adding the stored lifetime total would count them twice and
  // report every sweeping close as drift.
  const priorFees = Math.max(0, row.feesUsd - row.sweepFeeUsd);
  return row.withdrawnUsd + priorFees + row.rewardsUsd - row.depositedUsd - costs;
}

/**
 * Full-loss signature (field-verified 2026-12-12): net withdrawn ≈ $0 while
 * the EXIT event's cost-basis provenance records a material gross withdrawal.
 * The identity still balances (0 + fees − deposit − costs = realized), which
 * is exactly why the plain identity check passed these rows for months. A
 * priced gross cannot net to zero against a measured rent overhead of a few
 * dollars on a funded position; gross < overhead is a measurement
 * inconsistency that must book NULL. Caller guarantees realized/withdrawn set.
 */
function isFullLossSignature(row: AuditRow): boolean {
  const grossWithdrawnUsd = row.grossWithdrawnUsd ?? null;
  if (row.withdrawnUsd === null || row.realizedPnlUsd === null) return false;
  if (Math.abs(row.withdrawnUsd) > IDENTITY_EPSILON_USD) return false;
  if (grossWithdrawnUsd === null || grossWithdrawnUsd <= IDENTITY_EPSILON_USD) return false;
  if (row.depositedUsd === null) return false;
  const tolerance =
    IDENTITY_EPSILON_USD + Math.abs(row.modeledCostsUsd ?? 0) + Math.abs(row.feesUsd);
  return Math.abs(row.realizedPnlUsd + row.depositedUsd) <= tolerance;
}

/** Live close after the rent fix without measured overhead (stored 0 = missing). */
function isRentUnaccounted(row: AuditRow): boolean {
  if (row.positionPubKey === null || row.closedAt === null) return false;
  if (row.closedAt < RENT_BASIS_EPOCH_MS) return false;
  return !hasMeasuredEntryOverhead(row.entryOverheadUsd);
}

function nonFiniteUsdField(row: AuditRow): string | null {
  const fields: ReadonlyArray<readonly [string, number | null | undefined]> = [
    ["depositedUsd", row.depositedUsd],
    ["realizedPnlUsd", row.realizedPnlUsd],
    ["entryOverheadUsd", row.entryOverheadUsd],
    ["withdrawnUsd", row.withdrawnUsd],
    ["grossWithdrawnUsd", row.grossWithdrawnUsd],
    ["modeledCostsUsd", row.modeledCostsUsd],
    ["feesUsd", row.feesUsd],
    ["rewardsUsd", row.rewardsUsd],
    ["sweepFeeUsd", row.sweepFeeUsd],
    ["realizedPnlSol", row.realizedPnlSol],
    ["entrySolPriceUsd", row.entrySolPriceUsd],
    ["exitSolPriceUsd", row.exitSolPriceUsd],
    ["actualizedToUsd", row.actualizedToUsd],
    ["actualizedToSol", row.actualizedToSol],
  ];
  for (const [name, value] of fields) {
    if (value != null && !Number.isFinite(value)) return name;
  }
  return null;
}

const SOL_IDENTITY_EPSILON = 1e-6;

function actualizationDrift(row: AuditRow): AuditFinding | null {
  const toUsd = row.actualizedToUsd ?? null;
  if (
    toUsd !== null &&
    row.realizedPnlUsd !== null &&
    Math.abs(row.realizedPnlUsd - toUsd) > IDENTITY_EPSILON_USD
  ) {
    return {
      positionId: row.positionId,
      status: "drift",
      driftUsd: row.realizedPnlUsd - toUsd,
      reason: `settlement actualization recorded $${toUsd.toFixed(4)} but realized is $${row.realizedPnlUsd.toFixed(4)}`,
    };
  }
  const toSol = row.actualizedToSol ?? null;
  if (
    toSol !== null &&
    row.realizedPnlSol != null &&
    Math.abs(row.realizedPnlSol - toSol) > SOL_IDENTITY_EPSILON
  ) {
    return {
      positionId: row.positionId,
      status: "drift",
      driftUsd: null,
      reason: `settlement actualization recorded ${toSol.toFixed(6)} SOL but realized is ${row.realizedPnlSol.toFixed(6)} SOL`,
    };
  }
  return null;
}

function solTwinDrift(row: AuditRow): AuditFinding | null {
  if (row.realizedPnlSol == null || row.realizedPnlUsd === null || row.depositedUsd === null) {
    return null;
  }
  const priorFeesUsd = Math.max(0, row.feesUsd - row.sweepFeeUsd);
  const priorRewardsUsd = Math.max(0, row.rewardsUsd - (row.sweptRewardUsd ?? 0));
  const expected = computeRealizedPnlSol({
    proceedsUsd: row.realizedPnlUsd + row.depositedUsd,
    basisUsd: row.depositedUsd,
    entrySolPriceUsd: row.entrySolPriceUsd ?? null,
    exitSolPriceUsd: row.exitSolPriceUsd ?? null,
    priorFeesUsd,
    priorRewardsUsd,
    priorFeesSol: row.priorFeesSol,
    priorRewardsSol: row.priorRewardsSol,
  });
  if (expected === null) return null;
  if (Math.abs(expected - row.realizedPnlSol) <= SOL_IDENTITY_EPSILON) return null;
  return {
    positionId: row.positionId,
    status: "drift",
    driftUsd: null,
    reason: `SOL dual-PnL ${row.realizedPnlSol.toFixed(6)} SOL vs derived ${expected.toFixed(6)} SOL`,
  };
}

/**
 * Classify one closed position.
 *
 * Order matters: unresolved pricing wins over provenance (nothing to compare),
 * the full-loss signature wins over provenance, and provenance wins over
 * identity (an unprovenanced row's identity can still balance while being
 * wrong about rent).
 */
function postFieldFinding(row: AuditRow): AuditFinding | null {
  if (row.realizedPnlUsd === null || row.withdrawnUsd === null) {
    return {
      positionId: row.positionId,
      status: "unpriced",
      driftUsd: null,
      reason: "no trusted withdrawal value (realized recorded as n/a)",
    };
  }
  if (isFullLossSignature(row)) {
    const grossWithdrawnUsd = row.grossWithdrawnUsd ?? 0;
    return {
      positionId: row.positionId,
      status: "drift",
      driftUsd: row.realizedPnlUsd + (row.depositedUsd ?? 0),
      reason: `full-loss signature: net withdrawn ~$0 despite gross withdrawal $${grossWithdrawnUsd.toFixed(4)} recorded in EXIT metadata`,
    };
  }
  if (isRentUnaccounted(row)) {
    return {
      positionId: row.positionId,
      status: "rent-unaccounted",
      driftUsd: null,
      reason: "live close after the rent fix without measured entry overhead",
    };
  }
  const derived = deriveRealizedUsd(row);
  if (derived === null) {
    return {
      positionId: row.positionId,
      status: "drift",
      driftUsd: null,
      reason: "cost basis missing — realized cannot be re-derived",
    };
  }
  const drift = row.realizedPnlUsd - derived;
  if (Math.abs(drift) > IDENTITY_EPSILON_USD) {
    return {
      positionId: row.positionId,
      status: "drift",
      driftUsd: drift,
      reason: `reported ${row.realizedPnlUsd.toFixed(4)} vs derived ${derived.toFixed(4)}`,
    };
  }
  return actualizationDrift(row) ?? solTwinDrift(row);
}

export function auditRow(row: AuditRow): AuditFinding {
  const classification = classifyLedgerRow({
    depositedUsd: row.depositedUsd,
    realizedPnlUsd: row.realizedPnlUsd,
    provenanceKind: row.provenanceKind,
    emptyReap: row.emptyReap,
    entryFillVerified: row.entryFillVerified,
    repaired: row.repaired,
  });
  const invalidUsdField = nonFiniteUsdField(row);
  if (invalidUsdField !== null) {
    return {
      positionId: row.positionId,
      status: "drift",
      driftUsd: null,
      reason: `non-finite ${invalidUsdField} value cannot be audited`,
      classification: classification.economic ? "economic" : "quarantined",
      quarantineReason: classification.quarantineReason,
    };
  }
  // Quarantined rows are ledger history, not trades: they never drift, never
  // alarm, and never enter a trusted total — reported as unpriced-unknown
  // with their quarantine reason (status vocabulary unchanged).
  if (!classification.economic) {
    return {
      positionId: row.positionId,
      status: "unpriced",
      driftUsd: null,
      reason: `quarantined (${classification.quarantineReason}): non-economic ledger history, excluded from totals`,
      classification: "quarantined",
      quarantineReason: classification.quarantineReason,
    };
  }
  const finding = postFieldFinding(row) ?? {
    positionId: row.positionId,
    status: "ok",
    driftUsd: 0,
    reason: "",
  };
  return {
    ...finding,
    classification: "economic",
    quarantineReason: null,
  };
}

/**
 * The findings that must alarm (ledger drift or missing rent provenance).
 * Unpriced closes are unknown-but-honest and never alarm. Extracted as a
 * pure function so the cycle-end alarm condition is unit-testable without
 * running the scan loop.
 */
export function pnlAuditAlarmFindings(audit: PnlAudit): ReadonlyArray<AuditFinding> {
  return audit.findings.filter((f) => f.status === "drift" || f.status === "rent-unaccounted");
}

const OVERHEAD_NULL_ALERT_RATE = 0.05;
const OVERHEAD_NULL_ALERT_MIN_CLOSES = 5;

export interface OverheadNullRateSummary {
  readonly liveCloses: number;
  readonly unmeasured: number;
  readonly ratePct: number | null;
  readonly alarm: boolean;
}

/**
 * Guardrail for recent live closes: share whose entry overhead was never
 * measured (null / stored 0 / non-finite). A funded live entry always pays
 * rent + tx fee, so any unmeasured overhead is a bookkeeping defect; the rate
 * alarm fires once a cohort has enough closes to be meaningful (>5%).
 */
function countsTowardOverheadRate(row: AuditRow, sinceMs: number): boolean {
  if (row.closedAt === null || row.positionPubKey === null) return false;
  if (row.closedAt < RENT_BASIS_EPOCH_MS || row.closedAt < sinceMs) return false;
  // Zero/unknown-deposit backfill rows and unverified zero-fill entries have
  // no funded entry leg whose overhead should be measured; excluding them
  // keeps the guardrail's denominator honest instead of firing on phantom rows.
  if (row.depositedUsd === null || !Number.isFinite(row.depositedUsd) || row.depositedUsd <= 0) {
    return false;
  }
  if (
    !classifyLedgerRow({
      depositedUsd: row.depositedUsd,
      realizedPnlUsd: row.realizedPnlUsd,
      provenanceKind: row.provenanceKind,
      emptyReap: row.emptyReap,
      entryFillVerified: row.entryFillVerified,
      repaired: row.repaired,
    }).economic
  ) {
    return false;
  }
  return row.entryFillVerified !== false;
}

export function overheadNullRate(
  rows: readonly AuditRow[],
  options: {
    readonly sinceMs?: number;
    readonly minCloses?: number;
    readonly maxRate?: number;
  } = {},
): OverheadNullRateSummary {
  const sinceMs = options.sinceMs ?? 0;
  const minCloses = options.minCloses ?? OVERHEAD_NULL_ALERT_MIN_CLOSES;
  const maxRate = options.maxRate ?? OVERHEAD_NULL_ALERT_RATE;
  const liveRows = rows.filter((row) => countsTowardOverheadRate(row, sinceMs));
  const unmeasured = liveRows.filter(
    (row) => !hasMeasuredEntryOverhead(row.entryOverheadUsd),
  ).length;
  const ratePct = liveRows.length > 0 ? (unmeasured / liveRows.length) * 100 : null;
  const alarm = liveRows.length >= minCloses && ratePct !== null && ratePct / 100 > maxRate;
  return {
    liveCloses: liveRows.length,
    unmeasured,
    ratePct,
    alarm,
  };
}

export function auditRows(rows: readonly AuditRow[]): PnlAudit {
  const findings = rows.map(auditRow);
  const counts: Record<AuditStatus, number> = {
    ok: 0,
    drift: 0,
    unpriced: 0,
    "rent-unaccounted": 0,
  };
  for (const f of findings) counts[f.status] += 1;
  const rentBackfill = findings
    .filter((f) => f.status === "rent-unaccounted")
    .map((f) => f.positionId);
  // Trusted-only means: re-derived from stored legs AND provenance intact.
  // Drift and unpriced rows stay out of it — a total labelled "trusted" must
  // not contain rows the same report just flagged.
  const okById = new Set(findings.filter((f) => f.status === "ok").map((f) => f.positionId));
  let reported = 0;
  let trusted = 0;
  for (const row of rows) {
    if (row.realizedPnlUsd === null || !Number.isFinite(row.realizedPnlUsd)) continue;
    reported += row.realizedPnlUsd;
    if (okById.has(row.positionId)) trusted += row.realizedPnlUsd;
  }
  const quarantined = summarizeQuarantine(
    rows.map((row) => ({
      positionId: row.positionId,
      classification: classifyLedgerRow({
        depositedUsd: row.depositedUsd,
        realizedPnlUsd: row.realizedPnlUsd,
        provenanceKind: row.provenanceKind,
        emptyReap: row.emptyReap,
        entryFillVerified: row.entryFillVerified,
        repaired: row.repaired,
      }),
    })),
  );
  return {
    closedCount: rows.length,
    findings,
    counts,
    rentBackfill,
    reportedUsd: reported,
    adjustedUsd: trusted,
    quarantined,
    economicClosedCount: rows.length - quarantined.count,
  };
}

interface PositionDbRow {
  readonly position_id: string;
  readonly closed_at: number | null;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly entry_overhead_usd: number | null;
  readonly realized_pnl_sol: number | null;
  readonly entry_sol_price_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
  readonly cumulative_rewards_claimed_usd: number | null;
  readonly withdrawn_usd: number | null;
  readonly gross_withdrawn_usd: number | null;
  readonly modeled_costs_usd: number | null;
  readonly sweep_fee_usd: number | null;
  readonly exit_sol_price_usd: number | null;
  readonly actualized_to_usd: number | null;
  readonly actualized_to_sol: number | null;
  readonly entry_fill_verified: number | null;
  readonly cumulative_fees_claimed_sol: number | null;
  readonly cumulative_rewards_claimed_sol: number | null;
  readonly swept_reward_usd: number | null;
  readonly sweep_fees_sol: number | null;
  readonly sweep_fees_sol_missing: number | null;
  readonly sweep_reward_sol: number | null;
  readonly sweep_reward_sol_missing: number | null;
  readonly exit_kind: string | null;
  readonly enter_kind: string | null;
  readonly empty_reap: number | null;
  readonly repaired_flag: number | null;
}

/** Per-connection column-presence cache: schema is fixed once the DB is open
 *  (migrations run at startup), so each PRAGMA table_info runs at most once. */
const columnPresence = new WeakMap<Database, Map<string, boolean>>();

/** Does a table carry this column? (Pre-migration databases do not.) */
function columnExists(db: Database, table: string, column: string): boolean {
  let cache = columnPresence.get(db);
  if (cache === undefined) {
    cache = new Map();
    columnPresence.set(db, cache);
  }
  const key = `${table}.${column}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  const exists = rows.some((r) => r.name === column);
  cache.set(key, exists);
  return exists;
}

function finiteAuditNumber(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? Number(value) : null;
}

function priorAuditSol(
  cumulativeSol: number | null | undefined,
  sweepSol: number | null | undefined,
  sweepSolMissing: number | null | undefined,
): number | null {
  const cumulative = finiteAuditNumber(cumulativeSol);
  const sweep = finiteAuditNumber(sweepSol);
  if (cumulative === null || sweep === null) return null;
  if (Number(sweepSolMissing ?? 0) !== 0) return null;
  return Math.max(0, cumulative - sweep);
}

function rowToAuditRow(r: PositionDbRow): AuditRow {
  return {
    positionId: r.position_id,
    closedAt: r.closed_at,
    positionPubKey: r.position_pubkey,
    depositedUsd: r.deposited_usd,
    realizedPnlUsd: r.realized_pnl_usd,
    entryOverheadUsd: r.entry_overhead_usd,
    withdrawnUsd: r.withdrawn_usd,
    grossWithdrawnUsd: r.gross_withdrawn_usd,
    modeledCostsUsd: r.modeled_costs_usd,
    feesUsd: r.cumulative_fees_claimed_usd ?? 0,
    rewardsUsd: r.cumulative_rewards_claimed_usd ?? 0,
    sweepFeeUsd: r.sweep_fee_usd ?? 0,
    sweptRewardUsd: r.swept_reward_usd ?? 0,
    priorFeesSol: priorAuditSol(
      r.cumulative_fees_claimed_sol,
      r.sweep_fees_sol,
      r.sweep_fees_sol_missing,
    ),
    priorRewardsSol: priorAuditSol(
      r.cumulative_rewards_claimed_sol,
      r.sweep_reward_sol,
      r.sweep_reward_sol_missing,
    ),
    realizedPnlSol: r.realized_pnl_sol,
    entrySolPriceUsd: r.entry_sol_price_usd,
    exitSolPriceUsd: r.exit_sol_price_usd,
    actualizedToUsd: r.actualized_to_usd,
    actualizedToSol: r.actualized_to_sol,
    entryFillVerified: r.entry_fill_verified === null ? null : r.entry_fill_verified !== 0,
    provenanceKind: r.exit_kind ?? r.enter_kind,
    emptyReap: r.empty_reap === null ? null : r.empty_reap === 1,
    repaired: r.repaired_flag === 1,
  };
}

function queryClosedPositions(
  db: Database,
  whereClause: string,
  params: ReadonlyArray<string | number>,
): AuditRow[] {
  // A pre-v26 database has no `entry_overhead_usd` column yet (the engine adds
  // it on its next start). Reading it directly would make the audit and the
  // backfill unusable exactly when they are most needed, so the column is
  // selected as NULL when absent — every row then classifies as unprovenanced.
  const overheadExpr = columnExists(db, "positions", "entry_overhead_usd")
    ? "p.entry_overhead_usd"
    : "NULL AS entry_overhead_usd";
  const realizedSolExpr = columnExists(db, "positions", "realized_pnl_sol")
    ? "p.realized_pnl_sol"
    : "NULL AS realized_pnl_sol";
  const entrySolExpr = columnExists(db, "positions", "entry_sol_price_usd")
    ? "p.entry_sol_price_usd"
    : "NULL AS entry_sol_price_usd";
  const cumulativeFeesSolExpr = columnExists(db, "positions", "cumulative_fees_claimed_sol")
    ? "p.cumulative_fees_claimed_sol"
    : "NULL";
  const cumulativeRewardsSolExpr = columnExists(db, "positions", "cumulative_rewards_claimed_sol")
    ? "p.cumulative_rewards_claimed_sol"
    : "NULL";
  const eventFeesSolExpr = columnExists(db, "position_events", "fees_sol") ? "e.fees_sol" : "NULL";
  const eventValueSolExpr = columnExists(db, "position_events", "value_sol")
    ? "e.value_sol"
    : "NULL";
  // SAFETY: the SELECT projects exactly these columns with these SQLite
  // affinities (REAL/integer ids, TEXT pubkeys, JSON scalar for the costs), so
  // each row matches PositionDbRow; a NULL column lands as null.
  const rows = db
    .query(
      `SELECT p.position_id, p.closed_at, p.position_pubkey, p.deposited_usd,
              p.realized_pnl_usd, ${overheadExpr},
              ${realizedSolExpr}, ${entrySolExpr},
              ${cumulativeFeesSolExpr} AS cumulative_fees_claimed_sol,
              ${cumulativeRewardsSolExpr} AS cumulative_rewards_claimed_sol,
              p.cumulative_fees_claimed_usd, p.cumulative_rewards_claimed_usd,
              (SELECT e.value_usd FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS withdrawn_usd,
              (SELECT json_extract(e.metadata, '$.grossWithdrawnUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS gross_withdrawn_usd,
              (SELECT json_extract(e.metadata, '$.modeledCostsUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS modeled_costs_usd,
              (SELECT json_extract(e.metadata, '$.exitSolPriceUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS exit_sol_price_usd,
              (SELECT json_extract(e.metadata, '$.settlementActualized.to') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS actualized_to_usd,
              (SELECT json_extract(e.metadata, '$.settlementActualized.toSol') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS actualized_to_sol,
              (SELECT json_extract(e.metadata, '$.fillVerified') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER'
                 ORDER BY e.created_at LIMIT 1) AS entry_fill_verified,
              (SELECT json_extract(e.metadata, '$.kind') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS exit_kind,
              (SELECT json_extract(e.metadata, '$.kind') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'ENTER'
                 ORDER BY e.created_at LIMIT 1) AS enter_kind,
              (SELECT json_extract(e.metadata, '$.emptyReap') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS empty_reap,
              (SELECT json_extract(e.metadata, '$.chainLedgerRepaired') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS repaired_flag,
              (SELECT COALESCE(SUM(e.fees_usd), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fee_usd,
              (SELECT COALESCE(SUM(${eventFeesSolExpr}), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep') AS sweep_fees_sol,
              (SELECT COUNT(*) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep'
                   AND ${eventFeesSolExpr} IS NULL) AS sweep_fees_sol_missing,
              (SELECT COALESCE(SUM(e.value_usd), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward') AS swept_reward_usd,
              (SELECT COALESCE(SUM(${eventValueSolExpr}), 0) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward') AS sweep_reward_sol,
              (SELECT COUNT(*) FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'CLAIM'
                   AND json_extract(e.metadata, '$.kind') = 'exit_sweep_reward'
                   AND ${eventValueSolExpr} IS NULL) AS sweep_reward_sol_missing
         FROM positions p
        WHERE ${whereClause}`,
    )
    .all(...params) as PositionDbRow[];
  return rows.map(rowToAuditRow);
}

/** Read every closed position with the legs the audit needs (EXIT event joined). */
export function readClosedPositions(db: Database): AuditRow[] {
  return queryClosedPositions(db, "p.closed_at IS NOT NULL", []);
}

/**
 * Read every closed position for the audit: the Blood `ledger-audit` query
 * (read-only `bsqlite`, `native/blood/ledger_audit.blood`) is primary; any
 * kernel outage, bsqlite error or malformed document falls back to the
 * TypeScript query above (logged at debug by the kernel client), which is also
 * the parity oracle. The Blood SQL projects every column unconditionally, so a
 * pre-migration database that its query refuses lands on the TS schema-aware
 * read.
 */
export function readClosedPositionsPrimary(
  db: Database,
  dbPath: string,
  deps: LedgerAuditKernelDeps = {},
): AuditRow[] {
  const kernelRows: readonly LedgerAuditDbRow[] | null = readLedgerAuditRowsKernel(dbPath, deps);
  if (kernelRows !== null) return kernelRows.map(rowToAuditRow);
  return readClosedPositions(db);
}

/**
 * Read only the positions closed at/after `sinceMs` (epoch ms). The scan loop
 * audits just the current cycle's closes on every cycle, so the check stays
 * O(this cycle) instead of O(all history) and a fresh ledger bug alarms the
 * same cycle it writes — not months later via a manual `prism audit-pnl`.
 */
export function readClosedPositionsSince(db: Database, sinceMs: number): AuditRow[] {
  return queryClosedPositions(db, "p.closed_at IS NOT NULL AND p.closed_at >= ?", [sinceMs]);
}

/**
 * Void the phantom profit on rent-unaccounted closes: realized becomes NULL
 * (unknown) and the row is tagged, so no PnL consumer counts a number that was
 * never measured. Returns the number of rows written; one transaction.
 */
export function applyRentBackfill(db: Database, positionIds: readonly string[]): number {
  if (positionIds.length === 0) return 0;
  // Pre-v33 databases carry no realized_pnl_sol column (the CLI opens them
  // without migrations); only clear the SOL twin when it exists.
  const solAssignment = columnExists(db, "positions", "realized_pnl_sol")
    ? ", realized_pnl_sol = NULL"
    : "";
  const update = db.query(
    `UPDATE positions SET realized_pnl_usd = NULL${solAssignment} WHERE position_id = ?`,
  );
  const tag = db.query(
    `UPDATE position_events
        SET metadata = json_set(COALESCE(metadata, '{}'), '$.pricing', 'rentUnaccounted')
      WHERE position_id = ? AND event = 'EXIT'`,
  );
  db.transaction(() => {
    for (const id of positionIds) {
      update.run(id);
      tag.run(id);
    }
  })();
  return positionIds.length;
}
