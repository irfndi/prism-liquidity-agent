import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { Command } from "commander";
import { getPrismDbPath } from "../engine/paths.js";
import {
  applyRentBackfill,
  auditRows,
  overheadNullRate,
  readClosedPositions,
  type PnlAudit,
} from "../engine/pnl-audit.js";
import {
  repairClosedOverheadsFromChain,
  type OverheadRepairReport,
} from "../engine/overhead-repair.js";
import { productionReconcileChain, resolveReconcileWallet } from "./forensics.js";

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

function money(value: number): string {
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatOverheadNull(rate: ReturnType<typeof overheadNullRate>): string {
  return rate.ratePct === null
    ? "n/a"
    : `${rate.ratePct.toFixed(1)}% (${rate.unmeasured}/${rate.liveCloses} live)`;
}

function printRepairSection(repair: OverheadRepairReport): void {
  console.log(
    `${"overhead repair".padEnd(22)} ${repair.repairable}/${repair.candidates} repairable, ${repair.applied} applied, ${repair.skipped.length} skipped`,
  );
  for (const entry of repair.skipped.slice(0, 10)) {
    console.log(`  skipped ${entry.positionId}: ${entry.reason}`);
  }
}

function printReport(
  audit: PnlAudit,
  applied: number,
  rate: ReturnType<typeof overheadNullRate>,
  repair: OverheadRepairReport | null,
): void {
  const line = (label: string, value: string) => console.log(`${label.padEnd(22)} ${value}`);
  line("closed positions", String(audit.closedCount));
  line("identity ok", String(audit.counts.ok));
  line("drift", String(audit.counts.drift));
  line("unpriced (n/a)", String(audit.counts.unpriced));
  line("rent-unaccounted", String(audit.counts["rent-unaccounted"]));
  line(
    "quarantined (non-economic)",
    `${audit.quarantined.count} ${JSON.stringify(audit.quarantined.byReason)}`,
  );
  line("overhead null (7d)", formatOverheadNull(rate));
  if (rate.alarm) {
    console.log(
      `WARNING: recent live overhead-null rate exceeds 5% — run --apply-overhead-repair or audit the entry transactions`,
    );
  }
  line("reported PnL", money(audit.reportedUsd));
  line("trusted-only PnL", money(audit.adjustedUsd));
  // Everything the report flagged: unpriced, drift and rent-unaccounted. The
  // trusted total above contains ONLY rows that re-derived and had provenance.
  line("excluded (n/a+drift+rent)", money(audit.reportedUsd - audit.adjustedUsd));
  if (audit.rentBackfill.length > 0) {
    line(
      "rent backfill",
      `${audit.rentBackfill.length} row(s)${applied > 0 ? " voided" : " pending --apply-rent-backfill"}`,
    );
  }
  if (repair !== null) printRepairSection(repair);
  const drift = audit.findings.filter((f) => f.status === "drift").slice(0, 10);
  if (drift.length > 0) {
    console.log("\nfirst drift findings");
    for (const f of drift) console.log(`  ${f.positionId}: ${f.reason}`);
  }
  if (audit.counts.drift > 0) {
    console.log(
      `\nFAIL: ${audit.counts.drift} position(s) do not satisfy realized = withdrawn + fees + rewards - deposit - costs`,
    );
  }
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
    printReport(audit, applied, rate, overheadRepair);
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
          const rows = readClosedPositions(db);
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
