import { existsSync } from "node:fs";
import { Command } from "commander";
import { readOrcaPaperBookReadOnly, resetOrcaPaperBook } from "../engine/db-service.js";
import { summarizeOrcaPaperBook } from "../engine/orca-paper-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import type { OrcaPaperPositionRecord } from "../engine/types.js";
import { renderVenuePaperReport } from "./lib/venue-paper-render.js";

/**
 * `prism orca-paper [--json]` reads the opt-in paper-only Orca Whirlpool
 * simulation book (`orca_paper_positions`) without writes/migrations/DB
 * creation; `prism orca-paper reset` explicitly clears only that isolated
 * table and bumps its reset generation so in-flight refreshes abort stale
 * writes.
 */

const DESCRIPTION = "Read-only report of the opt-in paper-only Orca Whirlpool book";

function resolveDbPath(): string {
  return process.env.SQLITE_DB_PATH ?? getPrismDbPath();
}

function loadBook(): ReadonlyArray<OrcaPaperPositionRecord> {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return [];
  return readOrcaPaperBookReadOnly(dbPath);
}

function reportError<T>(error: T): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const resetCommand = new Command("reset")
  .description("Delete all rows from the isolated Orca paper book")
  .option("-j, --json", "Emit JSON")
  .action((_options: { readonly json?: boolean }, command: Command) => {
    let deleted = 0;
    try {
      const dbPath = resolveDbPath();
      if (existsSync(dbPath)) deleted = resetOrcaPaperBook(dbPath);
    } catch (error) {
      reportError(error);
      return;
    }
    if (command.optsWithGlobals().json === true) {
      console.log(JSON.stringify({ ok: true, command: "reset", deleted }, null, 2));
      return;
    }
    console.log(`Reset Orca paper book (${deleted} rows deleted)`);
  });

export const orcaPaperCommand = new Command("orca-paper")
  .description(DESCRIPTION)
  .option("-j, --json", "Emit JSON")
  .action((options: { readonly json?: boolean }) => {
    let positions: ReadonlyArray<OrcaPaperPositionRecord>;
    try {
      positions = loadBook();
    } catch (error) {
      reportError(error);
      return;
    }
    const summary = summarizeOrcaPaperBook(positions);
    if (options.json === true) {
      console.log(JSON.stringify({ ok: true, summary, positions }, null, 2));
      return;
    }
    console.log(
      renderVenuePaperReport("prism orca-paper", {
        venue: "Orca",
        kind: "summary",
        summary,
        positions,
      }),
    );
  })
  .addCommand(resetCommand);
