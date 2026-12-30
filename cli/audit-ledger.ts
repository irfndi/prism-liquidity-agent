import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { Command } from "commander";
import { getPrismDbPath } from "../engine/paths.js";
import { auditRows, readClosedPositionsPrimary } from "../engine/pnl-audit.js";
import { redactSecrets } from "../engine/logger.js";
import { readForensicsReport } from "./forensics.js";
import { readHoldBucketReport } from "./forensics.js";

/**
 * `prism audit-ledger` — read-only daily drift check that replays the local
 * ledger through the PnL identity audit plus rule/hold-bucket attribution.
 * Deterministic, DB-only (zero RPC), machine-readable with `--json`.
 * Exits 1 when the ledger PnL identity drifts.
 */

interface AuditReplayOptions {
  readonly db?: string | undefined;
  readonly window?: string | undefined;
  readonly all?: boolean | undefined;
  readonly json?: boolean | undefined;
}

function parseWindow(raw: string | undefined): number {
  const parsed = Math.trunc(Number(raw ?? 30));
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 3650) : 30;
}

function errorEnvelope(code: string, error: string, remediation: string) {
  return {
    ok: false,
    command: "audit-ledger",
    code,
    error: redactSecrets(error),
    remediation,
  };
}

async function buildAuditReplayPayload(dbPath: string, windowDays: number, all: boolean) {
  const db = new Database(dbPath, { readonly: true });
  let auditReturn: ReturnType<typeof auditRows>;
  try {
    auditReturn = auditRows(readClosedPositionsPrimary(db, dbPath));
  } finally {
    db.close();
  }
  const forensics = await readForensicsReport(dbPath, { all, windowDays });
  const holdBuckets = await readHoldBucketReport(dbPath, { all, windowDays });
  const ok = auditReturn.counts.drift === 0;
  return { ok, auditReturn, forensics, holdBuckets };
}

function reportMissingDatabase(options: AuditReplayOptions, dbPath: string): void {
  const envelope = errorEnvelope(
    "db_missing",
    `Database not found: ${dbPath}`,
    "Run `prism dev` once or pass --db <path>.",
  );
  if (options.json === true) console.log(JSON.stringify(envelope, null, 2));
  else console.error(envelope.error);
  process.exitCode = 1;
}

function reportAuditReplay(
  options: AuditReplayOptions,
  dbPath: string,
  windowDays: number,
  result: Awaited<ReturnType<typeof buildAuditReplayPayload>>,
): void {
  const { ok, auditReturn, forensics, holdBuckets } = result;
  const payload = {
    ok,
    command: "audit-ledger",
    dbPath,
    generatedAt: new Date().toISOString(),
    windowDays,
    ledger: {
      closedCount: auditReturn.closedCount,
      counts: auditReturn.counts,
      reportedUsd: auditReturn.reportedUsd,
      adjustedUsd: auditReturn.adjustedUsd,
      driftFindings: auditReturn.findings.filter((finding) => finding.status === "drift"),
      rentBackfill: auditReturn.rentBackfill,
      quarantined: auditReturn.quarantined,
    },
    forensics,
    holdBuckets,
  };
  if (options.json === true) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`Audit replay — ${dbPath}`);
    console.log(`  closed positions: ${auditReturn.closedCount}`);
    console.log(`  identity ok:      ${auditReturn.counts.ok}`);
    console.log(`  drift:            ${auditReturn.counts.drift}`);
    console.log(`  unpriced (n/a):   ${auditReturn.counts.unpriced}`);
    console.log(`  rent-unaccounted: ${auditReturn.counts["rent-unaccounted"]}`);
    console.log(
      `  quarantined:      ${auditReturn.quarantined.count} ${JSON.stringify(auditReturn.quarantined.byReason)}`,
    );
    console.log(
      `  verdict:          ${ok ? "OK (no ledger drift)" : "DRIFT DETECTED — run prism audit-pnl --json"}`,
    );
  }
  process.exitCode = ok ? 0 : 1;
}

export const auditLedgerCommand = new Command("audit-ledger")
  .description(
    "Read-only ledger replay audit: PnL identity drift + rule attribution. Exits 1 on drift.",
  )
  .option("-d, --db <path>", "SQLite database path")
  .option("-w, --window <days>", "Trailing window in days (default 30)", "30")
  .option("-a, --all", "Scan all history (ignore --window for forensics)")
  .option("-j, --json", "Emit the combined audit report as JSON")
  .action(async (options: AuditReplayOptions) => {
    const dbPath = options.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
    if (!existsSync(dbPath)) {
      reportMissingDatabase(options, dbPath);
      return;
    }
    try {
      const windowDays = parseWindow(options.window);
      const result = await buildAuditReplayPayload(dbPath, windowDays, options.all === true);
      reportAuditReplay(options, dbPath, windowDays, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const envelope = errorEnvelope(
        "audit_failed",
        message,
        "Check the database path/permissions and run `prism doctor --json`.",
      );
      if (options.json === true) console.log(JSON.stringify(envelope, null, 2));
      else console.error(`audit-ledger failed: ${envelope.error}`);
      process.exitCode = 1;
    }
  });
