/**
 * v1.0.0 graduation readiness gate (#499 / #555 §1).
 *
 * One deterministic pass/fail evaluation over a read-only SQLite ledger:
 *   - live days on real capital (>= 90 consecutive observed days)
 *   - priced live closes (>= 100)
 *   - profit factor (>= 1.1) and positive mean net PnL per priced close
 *   - realized max drawdown within the graduation cap (percent of deposited)
 *   - zero `prism audit-pnl` drift and rent-unaccounted rows
 *   - schema/binary compatibility (schema version <= binary max, integrity ok,
 *     required tables present, valid binary version)
 *
 * Thresholds are explicit constants below and can be overridden on the CLI.
 * Unknown/missing data fails closed: a metric that cannot be computed reports
 * null and fails its check; paper rows are excluded from every live metric.
 * The audit reuses the same pure `auditRows`/`readClosedPositions` helpers as
 * `prism audit-pnl`, without spawning the CLI.
 */

import { Database } from "bun:sqlite";
import {
  promotionThresholdsKernel,
  quantizeUsdToNano,
  type ScoringKernelDeps,
} from "./blood-scoring-kernels.js";
import {
  readPromotionReadinessLedgerKernel,
  type PromotionReadinessLedgerKernelDeps,
} from "./blood-promotion-readiness-ledger-kernel.js";
import { createLogger } from "./logger.js";
import { existsSync } from "node:fs";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "./harness-contracts.js";
import {
  auditRows,
  readClosedPositions,
  readClosedPositionsPrimary,
  type AuditStatus,
} from "./pnl-audit.js";
import { isValidVersion } from "./semver-utils.js";

const MS_PER_DAY = 86_400_000;
const logger = createLogger("promotion-readiness");

interface PromotionThresholdDecisions {
  readonly liveDaysPass: boolean;
  readonly pricedClosesPass: boolean;
  readonly profitFactorPass: boolean;
  readonly meanNetPnlPass: boolean;
  readonly maxDrawdownPass: boolean;
}

/** Documented #499 thresholds (ratify exact numbers on canary data before tagging 1.0.0). */
const GRADUATION_MIN_LIVE_DAYS = 90;
const GRADUATION_MIN_PRICED_CLOSES = 100;
const GRADUATION_MIN_PROFIT_FACTOR = 1.1;
/** Realized peak-to-trough drawdown as a percentage of total deposited capital. */
const GRADUATION_MAX_DRAWDOWN_PCT = 20;
/** Mean net realized PnL per priced close must be strictly above this floor. */
const GRADUATION_MIN_MEAN_NET_PNL_USD = 0;

export interface PromotionThresholds {
  readonly minLiveDays: number;
  readonly minPricedCloses: number;
  readonly minProfitFactor: number;
  readonly maxDrawdownPct: number;
  readonly minMeanNetPnlUsd: number;
}

export const DEFAULT_PROMOTION_THRESHOLDS: PromotionThresholds = {
  minLiveDays: GRADUATION_MIN_LIVE_DAYS,
  minPricedCloses: GRADUATION_MIN_PRICED_CLOSES,
  minProfitFactor: GRADUATION_MIN_PROFIT_FACTOR,
  maxDrawdownPct: GRADUATION_MAX_DRAWDOWN_PCT,
  minMeanNetPnlUsd: GRADUATION_MIN_MEAN_NET_PNL_USD,
};

export interface PromotionClosedPosition {
  readonly positionId: string;
  readonly openedAt: number | null;
  readonly closedAt: number | null;
  readonly isLive: boolean;
  readonly depositedUsd: number | null;
  readonly realizedPnlUsd: number | null;
  readonly auditStatus: AuditStatus;
  readonly economic: boolean;
  readonly positionMode: string | null;
}

interface PromotionSchemaFacts {
  readonly schemaVersion: number | null;
  readonly userVersion: number | null;
  readonly integrityOk: boolean;
  readonly requiredTablesPresent: boolean;
  readonly missingTables: readonly string[];
}

interface PromotionAuditCounts {
  readonly ok: number;
  readonly drift: number;
  readonly unpriced: number;
  readonly rentUnaccounted: number;
}

export interface PromotionReadinessInput {
  readonly sourceReadable: boolean;
  readonly sourceReason: string | null;
  readonly binaryVersion: string;
  readonly maxSupportedSchemaVersion: number;
  readonly schema: PromotionSchemaFacts;
  readonly positions: readonly PromotionClosedPosition[];
  readonly auditCounts: PromotionAuditCounts;
}

interface PromotionCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly actual: string;
  readonly required: string;
}

export interface PromotionReadinessReport {
  readonly ok: boolean;
  readonly ready: boolean;
  readonly code: string | null;
  readonly generatedAt: string;
  readonly binaryVersion: string;
  readonly maxSupportedSchemaVersion: number;
  readonly thresholds: PromotionThresholds;
  readonly schema: PromotionSchemaFacts & {
    readonly compatible: boolean;
    readonly reason: string | null;
  };
  readonly metrics: {
    readonly liveDays: number | null;
    readonly livePositions: number;
    readonly liveClosedPositions: number;
    readonly pricedCloses: number;
    readonly unpricedCloses: number;
    readonly grossWinsUsd: number;
    readonly grossLossesUsd: number;
    readonly netPnlUsd: number;
    readonly meanNetPnlUsd: number | null;
    readonly profitFactor: number | null;
    readonly profitFactorUnbounded: boolean;
    readonly maxDrawdownUsd: number | null;
    readonly maxDrawdownPct: number | null;
    readonly totalDepositedUsd: number;
    readonly audit: PromotionAuditCounts;
  };
  readonly checks: readonly PromotionCheck[];
  readonly failures: readonly string[];
}

interface MetricsSummary {
  readonly liveDays: number | null;
  readonly livePositions: number;
  readonly liveClosedPositions: number;
  readonly pricedCloses: number;
  readonly unpricedCloses: number;
  readonly grossWinsUsd: number;
  readonly grossLossesUsd: number;
  readonly netPnlUsd: number;
  readonly meanNetPnlUsd: number | null;
  readonly profitFactor: number | null;
  readonly profitFactorUnbounded: boolean;
  readonly maxDrawdownUsd: number | null;
  readonly maxDrawdownPct: number | null;
  readonly totalDepositedUsd: number;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? Number(value) : null;
}

function isPricedLiveClose(position: PromotionClosedPosition): boolean {
  return (
    position.isLive &&
    position.economic &&
    position.auditStatus === "ok" &&
    finiteOrNull(position.realizedPnlUsd) !== null
  );
}

function liveSpanDays(positions: readonly PromotionClosedPosition[]): number | null {
  const live = positions.filter((position) => position.isLive);
  const starts = live
    .map((position) => finiteOrNull(position.openedAt) ?? finiteOrNull(position.closedAt))
    .filter((value): value is number => value !== null);
  const ends = live
    .map((position) => finiteOrNull(position.closedAt) ?? finiteOrNull(position.openedAt))
    .filter((value): value is number => value !== null);
  if (starts.length === 0 || ends.length === 0) return null;
  return (Math.max(...ends) - Math.min(...starts)) / MS_PER_DAY;
}

function maxDrawdownUsdOf(priced: readonly PromotionClosedPosition[]): number | null {
  if (priced.length === 0) return null;
  const chronological = [...priced].sort((a, b) => {
    const aClosed = finiteOrNull(a.closedAt) ?? 0;
    const bClosed = finiteOrNull(b.closedAt) ?? 0;
    if (aClosed !== bClosed) return aClosed - bClosed;
    return a.positionId < b.positionId ? -1 : a.positionId > b.positionId ? 1 : 0;
  });
  let running = 0;
  let peak = 0;
  let maxDrawdown = 0;
  for (const position of chronological) {
    running += finiteOrNull(position.realizedPnlUsd) ?? 0;
    if (running > peak) peak = running;
    maxDrawdown = Math.max(maxDrawdown, peak - running);
  }
  return maxDrawdown;
}

function totalDepositedOf(priced: readonly PromotionClosedPosition[]): number {
  return priced.reduce((sum, position) => {
    const deposited = finiteOrNull(position.depositedUsd);
    return deposited !== null && deposited > 0 ? sum + deposited : sum;
  }, 0);
}

function computeMetrics(positions: readonly PromotionClosedPosition[]): MetricsSummary {
  const live = positions.filter((position) => position.isLive);
  const liveClosed = live.filter((position) => finiteOrNull(position.closedAt) !== null);
  const priced = positions.filter(isPricedLiveClose);
  const pnls = priced.map((position) => finiteOrNull(position.realizedPnlUsd) ?? 0);
  const grossWinsUsd = pnls.filter((pnl) => pnl > 0).reduce((sum, pnl) => sum + pnl, 0);
  const grossLossesUsd = Math.abs(pnls.filter((pnl) => pnl < 0).reduce((sum, pnl) => sum + pnl, 0));
  const netPnlUsd = pnls.reduce((sum, pnl) => sum + pnl, 0);
  const unbounded = priced.length > 0 && grossLossesUsd === 0 && grossWinsUsd > 0;
  const profitFactor =
    priced.length === 0
      ? null
      : grossLossesUsd > 0
        ? grossWinsUsd / grossLossesUsd
        : unbounded
          ? null
          : 0;
  const maxDrawdownUsd = maxDrawdownUsdOf(priced);
  const totalDepositedUsd = totalDepositedOf(priced);
  const maxDrawdownPct =
    maxDrawdownUsd === null || totalDepositedUsd <= 0
      ? null
      : (maxDrawdownUsd / totalDepositedUsd) * 100;
  return {
    liveDays: liveSpanDays(positions),
    livePositions: live.length,
    liveClosedPositions: liveClosed.length,
    pricedCloses: priced.length,
    unpricedCloses: positions.filter(
      (position) => position.isLive && position.economic && position.realizedPnlUsd === null,
    ).length,
    grossWinsUsd,
    grossLossesUsd,
    netPnlUsd,
    meanNetPnlUsd: priced.length === 0 ? null : netPnlUsd / priced.length,
    profitFactor,
    profitFactorUnbounded: unbounded,
    maxDrawdownUsd,
    maxDrawdownPct,
    totalDepositedUsd,
  };
}

function schemaCompatibilityReason(input: PromotionReadinessInput): string | null {
  const { schema } = input;
  if (!input.sourceReadable) return input.sourceReason ?? "database unavailable";
  if (schema.schemaVersion === null) return "schema version unknown (missing _migrations)";
  if (
    schema.userVersion !== null &&
    schema.userVersion !== 0 &&
    schema.userVersion !== schema.schemaVersion
  ) {
    return `PRAGMA user_version ${schema.userVersion} disagrees with _migrations ${schema.schemaVersion}`;
  }
  if (schema.schemaVersion > input.maxSupportedSchemaVersion) {
    return `database schema ${schema.schemaVersion} is newer than binary max ${input.maxSupportedSchemaVersion}`;
  }
  if (!schema.integrityOk) return "database failed PRAGMA quick_check";
  if (!schema.requiredTablesPresent) {
    return `missing required tables: ${schema.missingTables.join(", ")}`;
  }
  return null;
}

function binaryVersionReason(version: string): string | null {
  return isValidVersion(version) ? null : `invalid binary version: ${version}`;
}

function formatNumber(value: number | null, digits = 4): string {
  return value === null ? "unknown" : value.toFixed(digits);
}

function profitFactorPass(metrics: MetricsSummary, thresholds: PromotionThresholds): boolean {
  if (metrics.pricedCloses === 0) return false;
  if (metrics.profitFactorUnbounded) return true;
  return metrics.profitFactor !== null && metrics.profitFactor >= thresholds.minProfitFactor;
}

function profitFactorActual(metrics: MetricsSummary): string {
  return metrics.profitFactorUnbounded
    ? "unbounded (no losing closes)"
    : formatNumber(metrics.profitFactor);
}

function schemaActual(input: PromotionReadinessInput, schemaReason: string | null): string {
  return (
    schemaReason ??
    `schema v${input.schema.schemaVersion} <= max ${input.maxSupportedSchemaVersion}, integrity ok`
  );
}

function buildCoreChecks(
  input: PromotionReadinessInput,
  thresholds: PromotionThresholds,
  metrics: MetricsSummary,
  schemaReason: string | null,
  binaryReason: string | null,
  decisions?: PromotionThresholdDecisions,
): readonly PromotionCheck[] {
  return [
    {
      name: "source_readable",
      pass: input.sourceReadable,
      actual: input.sourceReadable ? "readable" : (input.sourceReason ?? "unreadable"),
      required: "readable SQLite database",
    },
    {
      name: "schema_compatibility",
      pass: schemaReason === null,
      actual: schemaActual(input, schemaReason),
      required: `schema <= ${input.maxSupportedSchemaVersion}, integrity ok, required tables present`,
    },
    {
      name: "binary_version",
      pass: binaryReason === null,
      actual: binaryReason ?? input.binaryVersion,
      required: "valid semver binary version",
    },
    {
      name: "live_days",
      pass:
        decisions?.liveDaysPass ??
        (metrics.liveDays !== null && metrics.liveDays >= thresholds.minLiveDays),
      actual: formatNumber(metrics.liveDays, 2),
      required: `>= ${thresholds.minLiveDays}`,
    },
    {
      name: "priced_closes",
      pass: decisions?.pricedClosesPass ?? metrics.pricedCloses >= thresholds.minPricedCloses,
      actual: String(metrics.pricedCloses),
      required: `>= ${thresholds.minPricedCloses}`,
    },
  ];
}

function buildMetricChecks(
  input: PromotionReadinessInput,
  thresholds: PromotionThresholds,
  metrics: MetricsSummary,
  decisions?: PromotionThresholdDecisions,
): readonly PromotionCheck[] {
  return [
    {
      name: "profit_factor",
      pass: decisions?.profitFactorPass ?? profitFactorPass(metrics, thresholds),
      actual: profitFactorActual(metrics),
      required: `>= ${thresholds.minProfitFactor}`,
    },
    {
      name: "mean_net_pnl",
      pass:
        decisions?.meanNetPnlPass ??
        (metrics.meanNetPnlUsd !== null && metrics.meanNetPnlUsd > thresholds.minMeanNetPnlUsd),
      actual: formatNumber(metrics.meanNetPnlUsd, 2),
      required: `> ${thresholds.minMeanNetPnlUsd}`,
    },
    {
      name: "max_drawdown",
      pass:
        decisions?.maxDrawdownPass ??
        (metrics.maxDrawdownPct !== null && metrics.maxDrawdownPct <= thresholds.maxDrawdownPct),
      actual: metrics.maxDrawdownPct === null ? "unknown" : `${metrics.maxDrawdownPct.toFixed(2)}%`,
      required: `<= ${thresholds.maxDrawdownPct}% of deposited capital`,
    },
    {
      name: "audit_drift_zero",
      pass: input.auditCounts.drift === 0,
      actual: String(input.auditCounts.drift),
      required: "0",
    },
    {
      name: "audit_rent_unaccounted_zero",
      pass: input.auditCounts.rentUnaccounted === 0,
      actual: String(input.auditCounts.rentUnaccounted),
      required: "0",
    },
  ];
}

function buildChecks(
  input: PromotionReadinessInput,
  thresholds: PromotionThresholds,
  metrics: MetricsSummary,
  schemaReason: string | null,
  binaryReason: string | null,
  decisions?: PromotionThresholdDecisions,
): readonly PromotionCheck[] {
  return [
    ...buildCoreChecks(input, thresholds, metrics, schemaReason, binaryReason, decisions),
    ...buildMetricChecks(input, thresholds, metrics, decisions),
  ];
}

function validateThresholds(thresholds: PromotionThresholds): string | null {
  const numeric: ReadonlyArray<readonly [string, number]> = [
    ["minLiveDays", thresholds.minLiveDays],
    ["minPricedCloses", thresholds.minPricedCloses],
    ["minProfitFactor", thresholds.minProfitFactor],
    ["maxDrawdownPct", thresholds.maxDrawdownPct],
    ["minMeanNetPnlUsd", thresholds.minMeanNetPnlUsd],
  ];
  for (const [name, value] of numeric) {
    if (!Number.isFinite(value) || value < 0) return `invalid threshold ${name}: ${String(value)}`;
  }
  if (!Number.isInteger(thresholds.minPricedCloses)) {
    return `invalid threshold minPricedCloses: must be an integer`;
  }
  return null;
}

export function evaluatePromotionReadiness(
  input: PromotionReadinessInput,
  thresholds: PromotionThresholds,
  nowMs: number,
  decisions?: PromotionThresholdDecisions,
): PromotionReadinessReport {
  const metrics = computeMetrics(input.positions);
  const schemaReason = schemaCompatibilityReason(input);
  const binaryReason = binaryVersionReason(input.binaryVersion);
  const thresholdFailure = validateThresholds(thresholds);
  const checks = buildChecks(input, thresholds, metrics, schemaReason, binaryReason, decisions);
  const failures = checks
    .filter((check) => !check.pass)
    .map((check) => `${check.name}: ${check.actual}`);
  if (thresholdFailure !== null) failures.push(thresholdFailure);
  const ready = failures.length === 0;
  const code = !input.sourceReadable
    ? "db_unavailable"
    : schemaReason !== null
      ? "schema_incompatible"
      : thresholdFailure !== null
        ? "invalid_thresholds"
        : ready
          ? null
          : "not_ready";
  return {
    ok: ready,
    ready,
    code,
    generatedAt: new Date(nowMs).toISOString(),
    binaryVersion: input.binaryVersion,
    maxSupportedSchemaVersion: input.maxSupportedSchemaVersion,
    thresholds,
    schema: { ...input.schema, compatible: schemaReason === null, reason: schemaReason },
    metrics: { ...metrics, audit: input.auditCounts },
    checks,
    failures,
  };
}

// ─── Read-only SQLite loader ────────────────────────────────────────────────

const REQUIRED_READINESS_TABLES = ["_migrations", "positions", "position_events"] as const;

interface NameRow {
  readonly name: string;
}

interface SchemaProbeRow {
  readonly user_version: number | null;
}

interface PositionMetaRow {
  readonly position_id: string | null;
  readonly opened_at: number | null;
  readonly closed_at: number | null;
  readonly position_pubkey: string | null;
  readonly deposited_usd: number | null;
  readonly realized_pnl_usd: number | null;
  readonly position_mode: string | null;
}

function probeTables(db: Database): readonly string[] {
  // SAFETY: sqlite_master returns a TEXT name column.
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as readonly NameRow[];
  const present = new Set(rows.map((row) => row.name));
  return REQUIRED_READINESS_TABLES.filter((table) => !present.has(table));
}

function probeIntegrity(db: Database): boolean {
  try {
    // SAFETY: PRAGMA quick_check returns one row whose value is "ok" when healthy.
    const rows = db.query("PRAGMA quick_check").all() as readonly Record<string, string>[];
    const messages = rows.map((row) => Object.values(row)[0] ?? "");
    return messages.length === 1 && messages[0] === "ok";
  } catch {
    return false;
  }
}

function probeSchemaVersion(db: Database): number | null {
  try {
    // SAFETY: MAX(version) returns one numeric-or-null row.
    const row = db.query("SELECT MAX(version) AS v FROM _migrations").get() as {
      readonly v: number | null;
    } | null;
    return finiteOrNull(row?.v ?? null);
  } catch {
    return null;
  }
}

function probeUserVersion(db: Database): number | null {
  try {
    // SAFETY: PRAGMA user_version returns one integer row.
    const row = db.query("PRAGMA user_version").get() as SchemaProbeRow | null;
    return finiteOrNull(row?.user_version ?? null);
  } catch {
    return null;
  }
}

function readPositionMeta(db: Database): Map<string, PositionMetaRow> {
  // SAFETY: the SELECT projects exactly the PositionMetaRow columns.
  const rows = db
    .query(
      `SELECT position_id, timestamp AS opened_at, closed_at, position_pubkey,
              deposited_usd, realized_pnl_usd, position_mode
       FROM positions
       WHERE closed_at IS NOT NULL
       ORDER BY closed_at ASC, position_id ASC`,
    )
    .all() as readonly PositionMetaRow[];
  const byId = new Map<string, PositionMetaRow>();
  for (const row of rows) {
    if (row.position_id !== null) byId.set(String(row.position_id), row);
  }
  return byId;
}

function unreadableInput(reason: string, binaryVersion: string): PromotionReadinessInput {
  return {
    sourceReadable: false,
    sourceReason: reason,
    binaryVersion,
    maxSupportedSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    schema: {
      schemaVersion: null,
      userVersion: null,
      integrityOk: false,
      requiredTablesPresent: false,
      missingTables: [],
    },
    positions: [],
    auditCounts: { ok: 0, drift: 0, unpriced: 0, rentUnaccounted: 0 },
  };
}

function probeSchemaFacts(db: Database): PromotionSchemaFacts {
  const missingTables = probeTables(db);
  return {
    schemaVersion: probeSchemaVersion(db),
    userVersion: probeUserVersion(db),
    integrityOk: probeIntegrity(db),
    requiredTablesPresent: missingTables.length === 0,
    missingTables,
  };
}

interface PromotionPositionsAndAudit {
  readonly positions: readonly PromotionClosedPosition[];
  readonly auditCounts: PromotionAuditCounts;
}

function firstFinite(primary: number | null | undefined, fallback: number | null): number | null {
  if (primary !== null && primary !== undefined) return finiteOrNull(primary);
  return finiteOrNull(fallback);
}

function toPromotionPosition(
  row: ReturnType<typeof readClosedPositions>[number],
  meta: PositionMetaRow | undefined,
  finding: ReturnType<typeof auditRows>["findings"][number] | undefined,
): PromotionClosedPosition {
  const pubkey = meta !== undefined ? meta.position_pubkey : row.positionPubKey;
  const openedAt = meta !== undefined ? finiteOrNull(meta.opened_at) : null;
  return {
    positionId: row.positionId,
    openedAt,
    closedAt: firstFinite(meta?.closed_at, row.closedAt),
    isLive: pubkey !== null,
    depositedUsd: firstFinite(meta?.deposited_usd, row.depositedUsd),
    realizedPnlUsd: firstFinite(meta?.realized_pnl_usd, row.realizedPnlUsd),
    auditStatus: finding !== undefined ? finding.status : "unpriced",
    economic: finding !== undefined && finding.classification === "economic",
    positionMode: meta !== undefined ? meta.position_mode : null,
  };
}

function collectPositionsAndAudit(
  db: Database,
  dbPath: string,
  metaById: Map<string, PositionMetaRow>,
  deps: PromotionReadinessLedgerKernelDeps,
): PromotionPositionsAndAudit {
  const closedRows = readClosedPositionsPrimary(db, dbPath, deps);
  const audit = auditRows(closedRows);
  const findingsById = new Map(audit.findings.map((finding) => [finding.positionId, finding]));
  const positions = closedRows.map((row) =>
    toPromotionPosition(row, metaById.get(row.positionId), findingsById.get(row.positionId)),
  );
  return {
    positions,
    auditCounts: {
      ok: audit.counts.ok,
      drift: audit.counts.drift,
      unpriced: audit.counts.unpriced,
      rentUnaccounted: audit.counts["rent-unaccounted"],
    },
  };
}

function collectPositionsAndAuditFallback(db: Database): PromotionPositionsAndAudit {
  const metaById = readPositionMeta(db);
  const closedRows = readClosedPositions(db);
  const audit = auditRows(closedRows);
  const findingsById = new Map(audit.findings.map((finding) => [finding.positionId, finding]));
  const positions = closedRows.map((row) =>
    toPromotionPosition(row, metaById.get(row.positionId), findingsById.get(row.positionId)),
  );
  return {
    positions,
    auditCounts: {
      ok: audit.counts.ok,
      drift: audit.counts.drift,
      unpriced: audit.counts.unpriced,
      rentUnaccounted: audit.counts["rent-unaccounted"],
    },
  };
}

function readPromotionInput(
  db: Database,
  dbPath: string,
  binaryVersion: string,
  deps: PromotionReadinessLedgerKernelDeps,
): PromotionReadinessInput {
  const kernel = readPromotionReadinessLedgerKernel(dbPath, deps);
  if (kernel !== null) {
    const present = new Set(kernel.tables);
    const missingTables = REQUIRED_READINESS_TABLES.filter((table) => !present.has(table));
    const schema: PromotionSchemaFacts = {
      schemaVersion: kernel.schemaVersion,
      userVersion: kernel.userVersion,
      integrityOk: probeIntegrity(db),
      requiredTablesPresent: missingTables.length === 0,
      missingTables,
    };
    if (!schema.requiredTablesPresent) {
      return {
        ...unreadableInput(`missing tables: ${schema.missingTables.join(", ")}`, binaryVersion),
        schema,
      };
    }
    const metaById = new Map<string, PositionMetaRow>();
    for (const row of kernel.positionMeta) {
      if (row.position_id !== null) metaById.set(String(row.position_id), row);
    }
    const collected = collectPositionsAndAudit(db, dbPath, metaById, deps);
    return {
      sourceReadable: true,
      sourceReason: null,
      binaryVersion,
      maxSupportedSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
      schema,
      positions: collected.positions,
      auditCounts: collected.auditCounts,
    };
  }
  db.exec("PRAGMA busy_timeout = 5000;");
  const schema = probeSchemaFacts(db);
  if (!schema.requiredTablesPresent) {
    return {
      ...unreadableInput(`missing tables: ${schema.missingTables.join(", ")}`, binaryVersion),
      schema,
    };
  }
  const collected = collectPositionsAndAuditFallback(db);
  return {
    sourceReadable: true,
    sourceReason: null,
    binaryVersion,
    maxSupportedSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    schema,
    positions: collected.positions,
    auditCounts: collected.auditCounts,
  };
}

export function loadPromotionReadinessInput(
  dbPath: string,
  binaryVersion: string,
  deps: PromotionReadinessLedgerKernelDeps = {},
): PromotionReadinessInput {
  if (!existsSync(dbPath)) return unreadableInput("database not found", binaryVersion);
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch (error) {
    return unreadableInput(
      error instanceof Error ? error.message : "database open failed",
      binaryVersion,
    );
  }
  try {
    return readPromotionInput(db, dbPath, binaryVersion, deps);
  } catch (error) {
    return unreadableInput(
      error instanceof Error ? error.message : "database read failed",
      binaryVersion,
    );
  } finally {
    db.close();
  }
}

function exactScaledInt(value: number, scale: number, label: string): number {
  const raw = value * scale;
  const rounded = Math.round(raw);
  if (!Number.isSafeInteger(rounded) || Math.abs(raw - rounded) > 1e-6) {
    throw new Error(`${label}=${value} is off the integer grid at ×${scale}`);
  }
  return rounded;
}

function msExactFromDays(days: number): number {
  const raw = days * MS_PER_DAY;
  if (!Number.isFinite(raw)) throw new Error(`days ${days} is not finite`);
  const rounded = Math.round(raw);
  if (!Number.isSafeInteger(rounded) || Math.abs(raw - rounded) > 1e-6) {
    throw new Error(`days ${days} is off the millisecond grid`);
  }
  return rounded;
}

/**
 * Blood-primary promotion-readiness evaluation: the five metric threshold
 * checks dispatch through the `scoring` kernel family over nano-USD sums and
 * ppm limits. Kernel failure or an off-grid input falls back to the retained
 * TypeScript oracle.
 */
export async function evaluatePromotionReadinessPrimary(
  input: PromotionReadinessInput,
  thresholds: PromotionThresholds,
  nowMs: number,
  deps: ScoringKernelDeps = {},
): Promise<PromotionReadinessReport> {
  try {
    const metrics = computeMetrics(input.positions);
    const liveDays = metrics.liveDays;
    const liveSpanKnown = liveDays !== null && Number.isFinite(liveDays);
    const liveSpanMs =
      liveDays !== null && Number.isFinite(liveDays) ? msExactFromDays(liveDays) : 0;
    const minLiveMs = msExactFromDays(thresholds.minLiveDays);
    const netPnl = metrics.netPnlUsd;
    const drawdownKnown = metrics.maxDrawdownUsd !== null && metrics.maxDrawdownPct !== null;
    const minProfitFactorPpm = exactScaledInt(
      thresholds.minProfitFactor,
      1_000_000,
      "minProfitFactor",
    );
    const maxDrawdownPpm = exactScaledInt(thresholds.maxDrawdownPct, 10_000, "maxDrawdownPct");
    const decisions = await promotionThresholdsKernel(
      {
        liveSpanKnown,
        liveSpanMs,
        minLiveMs,
        pricedCloses: metrics.pricedCloses,
        minPricedCloses: thresholds.minPricedCloses,
        grossWinsNano: quantizeUsdToNano(metrics.grossWinsUsd),
        grossLossesNano: quantizeUsdToNano(metrics.grossLossesUsd),
        minProfitFactorPpm,
        profitFactorUnbounded: metrics.profitFactorUnbounded,
        netNegative: netPnl < 0,
        netAbsNano: quantizeUsdToNano(Math.abs(netPnl)),
        minMeanNetNano: quantizeUsdToNano(thresholds.minMeanNetPnlUsd),
        drawdownKnown,
        maxDrawdownNano: quantizeUsdToNano(metrics.maxDrawdownUsd ?? 0),
        totalDepositedNano: quantizeUsdToNano(metrics.totalDepositedUsd),
        maxDrawdownPpm,
      },
      deps,
    );
    return evaluatePromotionReadiness(input, thresholds, nowMs, decisions);
  } catch (error) {
    logger.debug(
      `[scoring] promotion-readiness primary kernel unavailable; using the TypeScript oracle (${
        error instanceof Error ? error.message : String(error)
      })`,
    );
    return evaluatePromotionReadiness(input, thresholds, nowMs);
  }
}
