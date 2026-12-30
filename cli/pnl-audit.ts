import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { Command } from "commander";
import { getPrismDbPath } from "../engine/paths.js";
import {
  applyRentBackfill,
  auditRows,
  overheadNullRate,
  readClosedPositionsPrimary,
  type PnlAudit,
} from "../engine/pnl-audit.js";
import {
  repairClosedOverheadsFromChain,
  type OverheadRepairReport,
} from "../engine/overhead-repair.js";
import { productionReconcileChain, resolveReconcileWallet } from "./forensics.js";
import { requireBloodFrame } from "../engine/blood-binary.js";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

interface Args {
  readonly dbPath: string;
  readonly apply: boolean;
  readonly repairOverhead: boolean;
  readonly json: boolean;
}

// oxlint-disable-next-line complexity -- a small CLI flag parser; splitting it would hide the accepted forms.
function parseArgs(argv: readonly string[]): Args {
  let dbPath: string | null = null;
  let apply = false;
  let repairOverhead = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--db" || arg === "-d") {
      dbPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--apply-rent-backfill") {
      apply = true;
    } else if (arg === "--apply-overhead-repair") {
      repairOverhead = true;
    } else if (arg === "--json" || arg === "-j") {
      json = true;
    }
  }
  return { dbPath: dbPath ?? getPrismDbPath(), apply, repairOverhead, json };
}

export interface PnlAuditFrameDocument {
  readonly closedCount: number;
  readonly findings: ReadonlyArray<{
    readonly positionId: string;
    readonly status: PnlAudit["findings"][number]["status"];
    readonly reason: string;
  }>;
  readonly counts: {
    readonly ok: number;
    readonly drift: number;
    readonly unpriced: number;
    readonly rentUnaccounted: number;
  };
  readonly rentBackfill: ReadonlyArray<string>;
  readonly reportedUsd: number;
  readonly adjustedUsd: number;
  readonly quarantined: {
    readonly count: number;
    readonly byReason: PnlAudit["quarantined"]["byReason"];
  };
  readonly applied: number;
  readonly overheadNullRate: ReturnType<typeof overheadNullRate>;
  readonly overheadRepair: {
    readonly candidates: number;
    readonly repairable: number;
    readonly applied: number;
    readonly skipped: ReadonlyArray<{ readonly positionId: string; readonly reason: string }>;
  } | null;
}

function toPnlAuditFrameDocument(
  audit: PnlAudit,
  applied: number,
  rate: ReturnType<typeof overheadNullRate>,
  overheadRepair: OverheadRepairReport | null,
): PnlAuditFrameDocument {
  return {
    closedCount: audit.closedCount,
    findings: audit.findings.map((finding) => ({
      positionId: finding.positionId,
      status: finding.status,
      reason: finding.reason,
    })),
    counts: {
      ok: audit.counts.ok,
      drift: audit.counts.drift,
      unpriced: audit.counts.unpriced,
      rentUnaccounted: audit.counts["rent-unaccounted"],
    },
    rentBackfill: audit.rentBackfill,
    reportedUsd: audit.reportedUsd,
    adjustedUsd: audit.adjustedUsd,
    quarantined: {
      count: audit.quarantined.count,
      byReason: audit.quarantined.byReason,
    },
    applied,
    overheadNullRate: rate,
    overheadRepair:
      overheadRepair === null
        ? null
        : {
            candidates: overheadRepair.candidates,
            repairable: overheadRepair.repairable,
            applied: overheadRepair.applied,
            skipped: overheadRepair.skipped.map((entry) => ({
              positionId: entry.positionId,
              reason: entry.reason,
            })),
          },
  };
}

/**
 * The human report: rendered in Blood (`native/blood/pnl_audit_frame.blood`) from the
 * audit frame document. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderPnlAuditReport(
  document: PnlAuditFrameDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism audit-pnl",
    "pnl-audit",
    JSON.stringify(document),
    "Run `prism audit-pnl --json` to emit the JSON document without the renderer.",
    env,
  );
}

async function runOverheadRepair(db: Database): Promise<OverheadRepairReport> {
  const chain = productionReconcileChain();
  const walletAddress = resolveReconcileWallet(undefined);
  return repairClosedOverheadsFromChain({ db, chain, walletAddress, apply: true });
}

async function maybeRepairOverhead(args: Args, db: Database): Promise<OverheadRepairReport | null> {
  if (!args.repairOverhead) return null;
  try {
    return await runOverheadRepair(db);
  } catch (error) {
    console.error(
      `overhead repair failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

function emitAuditOutput(
  audit: PnlAudit,
  applied: number,
  rate: ReturnType<typeof overheadNullRate>,
  overheadRepair: OverheadRepairReport | null,
  json: boolean,
): void {
  if (!json) {
    console.log(
      renderPnlAuditReport(toPnlAuditFrameDocument(audit, applied, rate, overheadRepair)),
    );
    return;
  }
  const payload =
    overheadRepair === null
      ? { ...audit, applied, overheadNullRate: rate }
      : { ...audit, applied, overheadNullRate: rate, overheadRepair };
  console.log(JSON.stringify(payload, null, 2));
}

export function registerPnlAuditCommand(program: Command): void {
  program
    .command("audit-pnl")
    .description(
      "Verify the closed-position ledger (identity + rent provenance). Exits 1 on drift.",
    )
    .option("-d, --db <path>", "SQLite database path")
    .option("--apply-rent-backfill", "Void realized PnL on rows without measured rent basis")
    .option(
      "--apply-overhead-repair",
      "Reconstruct missing entry overhead from chain evidence and re-derive realized PnL",
    )
    .option("-j, --json", "Emit the report as JSON")
    .action(
      async (options: {
        db?: string;
        applyRentBackfill?: boolean;
        applyOverheadRepair?: boolean;
        json?: boolean;
      }) => {
        const args = parseArgs([
          ...(options.db ? ["--db", options.db] : []),
          ...(options.applyRentBackfill ? ["--apply-rent-backfill"] : []),
          ...(options.applyOverheadRepair ? ["--apply-overhead-repair"] : []),
          ...(options.json ? ["--json"] : []),
        ]);
        if (!existsSync(args.dbPath)) {
          console.error(`Database not found: ${args.dbPath}`);
          process.exit(1);
        }
        const writable = args.apply || args.repairOverhead;
        const db = new Database(args.dbPath, { readonly: !writable });
        try {
          const overheadRepair = await maybeRepairOverhead(args, db);
          const rows = readClosedPositionsPrimary(db, args.dbPath);
          const audit = auditRows(rows);
          const applied = args.apply ? applyRentBackfill(db, audit.rentBackfill) : 0;
          const rate = overheadNullRate(rows, { sinceMs: Date.now() - SEVEN_DAYS_MS });
          emitAuditOutput(audit, applied, rate, overheadRepair, args.json);
          process.exitCode = audit.counts.drift > 0 ? 1 : 0;
        } finally {
          db.close();
        }
      },
    );
}
