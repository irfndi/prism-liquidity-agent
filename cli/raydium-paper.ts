import { existsSync } from "node:fs";
import { Command } from "commander";
import { readRaydiumPaperBookReadOnly, resetRaydiumPaperBook } from "../engine/db-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import { summarizeRaydiumPaperBook } from "../engine/raydium-paper-service.js";
import type { RaydiumPaperPositionRecord } from "../engine/types.js";
import { renderVenuePaperReport } from "./lib/venue-paper-render.js";

/**
 * `prism raydium-paper [--json]` reads the opt-in paper-only Raydium CLMM
 * simulation book (`raydium_paper_positions`) without writes/migrations/DB
 * creation; `prism raydium-paper reset` explicitly clears only that isolated
 * table and bumps its reset generation so in-flight refreshes abort stale
 * writes.
 */

const DESCRIPTION = "Read-only report of the opt-in paper-only Raydium CLMM book";

function resolveDbPath(): string {
  return process.env.SQLITE_DB_PATH ?? getPrismDbPath();
}

function loadBook(): ReadonlyArray<RaydiumPaperPositionRecord> {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return [];
  return readRaydiumPaperBookReadOnly(dbPath);
}

function reportError<T>(error: T): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const resetCommand = new Command("reset")
  .description("Delete all rows from the isolated Raydium paper book")
  .option("-j, --json", "Emit JSON")
  .action((_options: { readonly json?: boolean }, command: Command) => {
    let deleted = 0;
    try {
      const dbPath = resolveDbPath();
      if (existsSync(dbPath)) deleted = resetRaydiumPaperBook(dbPath);
    } catch (error) {
      reportError(error);
      return;
    }
    if (command.optsWithGlobals().json === true) {
      console.log(JSON.stringify({ ok: true, command: "reset", deleted }, null, 2));
      return;
    }
    console.log(`Reset Raydium paper book (${deleted} rows deleted)`);
  });

export const raydiumPaperCommand = new Command("raydium-paper")
  .description(DESCRIPTION)
  .option("-j, --json", "Emit JSON")
  .action((options: { readonly json?: boolean }) => {
    let positions: ReadonlyArray<RaydiumPaperPositionRecord>;
    try {
      positions = loadBook();
    } catch (error) {
      reportError(error);
      return;
    }
    const summary = summarizeRaydiumPaperBook(positions);
    if (options.json === true) {
      console.log(JSON.stringify({ ok: true, summary, positions }, null, 2));
      return;
    }
    console.log(
      renderVenuePaperReport("prism raydium-paper", {
        venue: "Raydium",
        kind: "summary",
        summary,
        positions,
      }),
    );
  })
  .addCommand(resetCommand);
