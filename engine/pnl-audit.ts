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
  /** Residual modeled cost the actualization wrote to force the identity exact. */
  readonly actualizedResidualUsd?: number | null | undefined;
  /** True when that residual is negative (the sale beat the spot booking). */
  readonly actualizedNegativeResidual?: boolean | null | undefined;
  /** Claim-time fee accrual a conversion-lineage settlement sale replaced (F4). */
  readonly feeConversionLineageUsd?: number | null | undefined;
  /** Pre-swap gross value of every confirmed settlement job for this position. */
  readonly settlementSaleGrossUsd?: number | null | undefined;
  /** Confirmed settlement jobs backing that gross. */
  readonly settlementConfirmedJobs?: number | null | undefined;
  /** Direct-leg (native SOL + stablecoin) proceeds stored on the close. */
  readonly directLegProceedsUsd?: number | null | undefined;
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
  /**
   * How the identity was satisfied. `measured` re-derived the figure from
   * independently recorded legs; `actualization-residual` rows had
   * `modeledCostsUsd` rewritten to the residual that makes the identity exact,
   * so their `ok` is forced rather than observed (F5) — they are reported
   * separately by `PnlAudit.actualization` instead of hiding inside the
   * trusted total.
   */
  readonly identitySource?: "measured" | "actualization-residual";
};

/**
 * Actualized-row segregation (F5). Settlement actualization rewrites the EXIT
 * `modeledCostsUsd` to the residual that closes the PnL identity, which makes
 * `counts.drift` tautological for those rows — including rows whose residual
 * went negative. This block reports them beside the independently verified
 * population instead of letting a forced zero drift read as evidence.
 */
interface ActualizationAudit {
  /** Rows carrying `settlementActualized` provenance. */
  readonly actualizedRows: number;
  /** Actualized rows whose residual is negative beyond the audit epsilon. */
  readonly negativeResidualRows: number;
  /** Actualized rows with a stored residual (identity forced by the write). */
  readonly residualForcedRows: number;
  /** `ok` rows whose identity was re-derived from measured legs. */
  readonly independentlyVerifiedRows: number;
  /** Realized total over actualized rows (forced identities). */
  readonly actualizedUsd: number;
  /** Sum of the (negative) residuals behind `negativeResidualRows`. */
  readonly negativeResidualUsd: number;
  /** Realized total over independently verified rows. */
  readonly independentlyVerifiedUsd: number;
  /** Rows whose sale replaced a claim-time fee-conversion accrual (F4). */
  readonly lineageRows: number;
  /** Claim-time accrual those sales replaced. */
  readonly lineageBookedUsd: number;
  /** Actualized rows with enough stored evidence to cross-check the sale. */
  readonly crossCheckedRows: number;
  /** Cross-checked rows whose sale gross disagrees with the spot withdrawal. */
  readonly crossCheckMismatches: number;
  /** Largest positive sale gross over the spot leg observed (double-count smell). */
  readonly maxSaleExcessUsd: number | null;
}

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
  /** Actualized-residual segregation: forced vs independently verified rows. */
  readonly actualization: ActualizationAudit;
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

/**
 * A row whose realized was written by settlement actualization has an identity
 * forced by the residual rewrite; everything else re-derives from measured
 * legs. Detection is provenance-based (the stamped `settlementActualized`
 * figure), so it survives rows whose residual happens to be zero.
 */
function identitySourceOf(row: AuditRow): "measured" | "actualization-residual" {
  return row.actualizedToUsd != null ? "actualization-residual" : "measured";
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

/** Finite value or null (an absent/NaN field is unknown evidence, not zero). */
function finiteOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) ? value : null;
}

/** The evidence a sale-vs-withdrawal cross-check needs, or null when incomplete. */
interface SaleCrossCheckEvidence {
  readonly withdrawnUsd: number;
  readonly entryOverheadUsd: number;
  readonly directLegUsd: number;
  readonly saleGrossUsd: number;
}

function saleCrossCheckEvidence(row: AuditRow): SaleCrossCheckEvidence | null {
  if (row.actualizedToUsd == null || (row.settlementConfirmedJobs ?? 0) <= 0) return null;
  const withdrawnUsd = finiteOrNull(row.withdrawnUsd);
  const entryOverheadUsd = finiteOrNull(row.entryOverheadUsd);
  const directLegUsd = finiteOrNull(row.directLegProceedsUsd);
  const saleGrossUsd = finiteOrNull(row.settlementSaleGrossUsd);
  if (withdrawnUsd === null || entryOverheadUsd === null || directLegUsd === null) return null;
  if (saleGrossUsd === null || directLegUsd < 0) return null;
  if (!hasMeasuredEntryOverhead(entryOverheadUsd)) return null;
  return { withdrawnUsd, entryOverheadUsd, directLegUsd, saleGrossUsd };
}

/**
 * Sale-vs-withdrawal cross-check for an actualized row: every confirmed
 * settlement job's pre-swap gross (output + execution cost) against the spot
 * value of the non-direct leg the exit recorded. A folded orphan sale, a
 * re-booked fee-conversion accrual, or a partial group inflates the sale
 * side; this is the only non-tautological check available once the residual
 * has been forced. Returns null when the stored evidence is incomplete.
 */
function crossCheckActualizedSale(
  row: AuditRow,
): { readonly expectedUsd: number; readonly gapUsd: number } | null {
  const evidence = saleCrossCheckEvidence(row);
  if (evidence === null) return null;
  const expectedUsd = Math.max(
    0,
    evidence.withdrawnUsd + evidence.entryOverheadUsd - evidence.directLegUsd,
  );
  return { expectedUsd, gapUsd: evidence.saleGrossUsd - expectedUsd };
}

/** Cross-check tolerance: a dollar floor plus a share of the spot withdrawal. */
const CROSS_CHECK_MIN_USD = 1;
const CROSS_CHECK_RATIO = 0.1;

function crossCheckMismatched(crossCheck: {
  readonly expectedUsd: number;
  readonly gapUsd: number;
}): boolean {
  const tolerance = Math.max(
    CROSS_CHECK_MIN_USD,
    Math.abs(crossCheck.expectedUsd) * CROSS_CHECK_RATIO,
  );
  return Math.abs(crossCheck.gapUsd) > tolerance;
}

/** One economic row's actualization facts (actualization-only fields stay null otherwise). */
interface ActualizationRowFacts {
  readonly realizedUsd: number;
  readonly actualized: boolean;
  readonly residualUsd: number | null;
  readonly negativeResidual: boolean;
  readonly lineageUsd: number | null;
  readonly crossCheck: { readonly expectedUsd: number; readonly gapUsd: number } | null;
}

function actualizationRowFacts(row: AuditRow, finding: AuditFinding): ActualizationRowFacts {
  const actualized = finding.identitySource === "actualization-residual";
  return {
    realizedUsd: row.realizedPnlUsd ?? 0,
    actualized,
    residualUsd: actualized ? finiteOrNull(row.actualizedResidualUsd) : null,
    negativeResidual: actualized && row.actualizedNegativeResidual === true,
    lineageUsd: finiteOrNull(row.feeConversionLineageUsd),
    crossCheck: actualized ? crossCheckActualizedSale(row) : null,
  };
}

function sumNumbers(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0);
}

function actualizationAudit(
  rows: readonly AuditRow[],
  findings: readonly AuditFinding[],
): ActualizationAudit {
  const byId = new Map(findings.map((finding) => [finding.positionId, finding]));
  const facts: ActualizationRowFacts[] = [];
  for (const row of rows) {
    const finding = byId.get(row.positionId);
    if (finding?.status !== "ok") continue;
    facts.push(actualizationRowFacts(row, finding));
  }
  const actualized = facts.filter((entry) => entry.actualized);
  const verified = facts.filter((entry) => !entry.actualized);
  const crossChecked = actualized
    .map((entry) => entry.crossCheck)
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
  const residuals = actualized
    .map((entry) => entry.residualUsd)
    .filter((entry): entry is number => entry !== null);
  const saleExcesses = crossChecked.map((entry) => entry.gapUsd).filter((gap) => gap > 0);
  const lineage = facts
    .map((entry) => entry.lineageUsd)
    .filter((entry): entry is number => entry !== null && entry > 0);
  return {
    actualizedRows: actualized.length,
    negativeResidualRows: actualized.filter((entry) => entry.negativeResidual).length,
    residualForcedRows: residuals.length,
    independentlyVerifiedRows: verified.length,
    actualizedUsd: sumNumbers(actualized.map((entry) => entry.realizedUsd)),
    negativeResidualUsd: sumNumbers(residuals.filter((value) => value < 0)),
    independentlyVerifiedUsd: sumNumbers(verified.map((entry) => entry.realizedUsd)),
    lineageRows: lineage.length,
    lineageBookedUsd: sumNumbers(lineage),
    crossCheckedRows: crossChecked.length,
    crossCheckMismatches: crossChecked.filter(crossCheckMismatched).length,
    maxSaleExcessUsd: saleExcesses.length === 0 ? null : Math.max(...saleExcesses),
  };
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
    ...(finding.status === "ok" ? { identitySource: identitySourceOf(row) } : undefined),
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
    actualization: actualizationAudit(rows, findings),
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
  // Actualization/residual evidence: read by the TS evidence pass even when
  // the Blood `ledger-audit` kernel supplies the primary row (the kernel
  // projection is deliberately unchanged, so these stay optional).
  readonly actualized_residual_usd?: number | null | undefined;
  readonly actualized_negative_residual?: number | null | undefined;
  readonly fee_conversion_lineage_usd?: number | null | undefined;
  readonly settlement_sale_gross_usd?: number | null | undefined;
  readonly settlement_confirmed_jobs?: number | null | undefined;
  readonly direct_leg_proceeds_usd?: number | null | undefined;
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
    actualizedResidualUsd: r.actualized_residual_usd,
    actualizedNegativeResidual:
      r.actualized_negative_residual === null ? null : r.actualized_negative_residual !== 0,
    feeConversionLineageUsd: r.fee_conversion_lineage_usd,
    settlementSaleGrossUsd: finiteOrNull(r.settlement_sale_gross_usd),
    settlementConfirmedJobs: r.settlement_confirmed_jobs,
    directLegProceedsUsd: r.direct_leg_proceeds_usd,
    entryFillVerified: r.entry_fill_verified === null ? null : r.entry_fill_verified !== 0,
    provenanceKind: r.exit_kind ?? r.enter_kind,
    emptyReap: r.empty_reap === null ? null : r.empty_reap === 1,
    repaired: r.repaired_flag === 1,
  };
}

/** Settlement-sale gross and job-count subqueries (NULL when the table is absent). */
function settlementSaleExpressions(db: Database) {
  if (!tableExists(db, "settlement_jobs")) return { gross: "NULL", count: "NULL" };
  return {
    gross: `(SELECT COALESCE(SUM(j.output_usd + j.execution_cost_usd), 0) FROM settlement_jobs j
          WHERE j.position_id = p.position_id AND j.status = 'confirmed'
            AND j.output_usd IS NOT NULL AND j.execution_cost_usd IS NOT NULL)`,
    count: `(SELECT COUNT(*) FROM settlement_jobs j
          WHERE j.position_id = p.position_id AND j.status = 'confirmed'
            AND j.output_usd IS NOT NULL AND j.execution_cost_usd IS NOT NULL)`,
  };
}

/** Stored direct-leg proceeds expression (NULL on a pre-v39 database). */
function directLegProceedsExpr(db: Database): string {
  return columnExists(db, "positions", "settlement_direct_leg_proceeds_usd")
    ? "p.settlement_direct_leg_proceeds_usd"
    : "NULL";
}

/** Does a table exist? (Pre-migration databases predate settlement jobs.) */
function tableExists(db: Database, table: string): boolean {
  const key = `${table}.*`;
  let cache = columnPresence.get(db);
  if (cache === undefined) {
    cache = new Map();
    columnPresence.set(db, cache);
  }
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  // SAFETY: sqlite_master projects one `name` TEXT column for a matched table;
  // `.get` returns null when no row matches the bound table name.
  const row = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | null;
  const exists = row?.name !== undefined;
  cache.set(key, exists);
  return exists;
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
  const directLegExpr = directLegProceedsExpr(db);
  // Settlement sales are the independent evidence actualized rows are checked
  // against; a database without the table (pre-migration) reports NULL.
  const settlementSale = settlementSaleExpressions(db);
  const settlementJobsExpr = settlementSale.gross;
  const settlementJobsCountExpr = settlementSale.count;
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
              (SELECT json_extract(e.metadata, '$.settlementActualized.modeledCostsUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS actualized_residual_usd,
              (SELECT json_extract(e.metadata, '$.settlementActualized.negativeResidual') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS actualized_negative_residual,
              (SELECT json_extract(e.metadata, '$.feeConversionLineage.bookedUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS fee_conversion_lineage_usd,
              ${settlementJobsExpr} AS settlement_sale_gross_usd,
              ${settlementJobsCountExpr} AS settlement_confirmed_jobs,
              ${directLegExpr} AS direct_leg_proceeds_usd,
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

/** Actualization/residual evidence the Blood kernel projection does not carry. */
type ActualizationEvidence = Pick<
  AuditRow,
  | "actualizedResidualUsd"
  | "actualizedNegativeResidual"
  | "feeConversionLineageUsd"
  | "settlementSaleGrossUsd"
  | "settlementConfirmedJobs"
  | "directLegProceedsUsd"
>;

function evidenceOfRow(r: PositionDbRow): ActualizationEvidence {
  return {
    actualizedResidualUsd: r.actualized_residual_usd ?? null,
    actualizedNegativeResidual:
      r.actualized_negative_residual == null ? null : r.actualized_negative_residual !== 0,
    feeConversionLineageUsd: r.fee_conversion_lineage_usd ?? null,
    settlementSaleGrossUsd: finiteOrNull(r.settlement_sale_gross_usd),
    settlementConfirmedJobs: r.settlement_confirmed_jobs ?? null,
    directLegProceedsUsd: r.direct_leg_proceeds_usd ?? null,
  };
}

/**
 * The actualization/residual evidence for every closed position, read by TS
 * even when the Blood `ledger-audit` kernel supplies the primary rows: the
 * kernel projection stays byte-compatible, and the segregation block that
 * depends on this evidence is never silently empty on a deployment whose
 * Blood binary is the primary read.
 */
function readActualizationEvidence(db: Database): Map<string, ActualizationEvidence> {
  const overheadExpr = columnExists(db, "positions", "entry_overhead_usd")
    ? "p.entry_overhead_usd"
    : "NULL";
  const directLegExpr = directLegProceedsExpr(db);
  const settlementSale = settlementSaleExpressions(db);
  // SAFETY: the SELECT projects exactly the aliases evidenceOfRow reads, each
  // with the SQLite affinity its field declares (REAL money/JSON scalars,
  // TEXT position id); absent optional columns arrive as NULL.
  const rows = db
    .query(
      `SELECT p.position_id, ${overheadExpr} AS entry_overhead_usd,
              ${directLegExpr} AS settlement_direct_leg_proceeds_usd,
              (SELECT json_extract(e.metadata, '$.settlementActualized.modeledCostsUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS actualized_residual_usd,
              (SELECT json_extract(e.metadata, '$.settlementActualized.negativeResidual') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS actualized_negative_residual,
              (SELECT json_extract(e.metadata, '$.feeConversionLineage.bookedUsd') FROM position_events e
                 WHERE e.position_id = p.position_id AND e.event = 'EXIT'
                 ORDER BY e.created_at LIMIT 1) AS fee_conversion_lineage_usd,
              ${settlementSale.gross} AS settlement_sale_gross_usd,
              ${settlementSale.count} AS settlement_confirmed_jobs
         FROM positions p
        WHERE p.closed_at IS NOT NULL`,
    )
    .all() as Array<PositionDbRow>;
  return new Map(rows.map((row) => [row.position_id, evidenceOfRow(row)]));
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
  if (kernelRows === null) return readClosedPositions(db);
  const evidence = readActualizationEvidence(db);
  return kernelRows.map((kernelRow) => {
    const extra = evidence.get(kernelRow.position_id);
    const row = rowToAuditRow(kernelRow);
    return extra === undefined ? row : { ...row, ...extra };
  });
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
