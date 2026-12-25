import { existsSync } from "node:fs";
import { Command } from "commander";
import { readDlmmProPaperBookReadOnly, resetDlmmProPaperBook } from "../engine/db-service.js";
import { summarizeDlmmProPaperBook } from "../engine/dlmm-pro-paper-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";
import { renderVenuePaperReport } from "./lib/venue-paper-render.js";

/**
 * `prism dlmm-pro-paper status|list|history|reset` — inspect (and explicitly
 * clear) the opt-in paper-only Meteora DLMM Pro simulation book
 * (`dlmm_pro_paper_positions`). status/list/history never write, migrate, or
 * create the DB; a missing DB/table reports an empty book. `reset` deletes
 * only the isolated `dlmm_pro_paper_positions` rows and never creates a
 * missing DB or touches any other table.
 */

const DESCRIPTION = "Inspect or reset the opt-in paper-only Meteora DLMM Pro book";

function resolveDbPath(): string {
  return process.env.SQLITE_DB_PATH ?? getPrismDbPath();
}

function loadBook(): ReadonlyArray<DlmmProPaperPositionRecord> {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return [];
  return readDlmmProPaperBookReadOnly(dbPath);
}

function closedNewestFirst(
  positions: ReadonlyArray<DlmmProPaperPositionRecord>,
): ReadonlyArray<DlmmProPaperPositionRecord> {
  return positions
    .filter((position) => position.closedAt !== null)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}

function reportError<T>(error: T): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const statusCommand = new Command("status")
  .description("Summary of the DLMM Pro paper book (read-only)")
  .option("-j, --json", "Emit JSON")
  .action((options: { readonly json?: boolean }) => {
    let positions: ReadonlyArray<DlmmProPaperPositionRecord>;
    try {
      positions = loadBook();
    } catch (error) {
      reportError(error);
      return;
    }
    const summary = summarizeDlmmProPaperBook(positions);
    if (options.json === true) {
      console.log(JSON.stringify({ ok: true, command: "status", summary, positions }, null, 2));
      return;
    }
    console.log(
      renderVenuePaperReport("prism dlmm-pro-paper status", {
        venue: "DLMM Pro",
        kind: "summary",
        summary,
        positions,
      }),
    );
  });

const listCommand = new Command("list")
  .description("List open DLMM Pro paper positions (read-only)")
  .option("-j, --json", "Emit JSON")
  .action((options: { readonly json?: boolean }) => {
    let positions: ReadonlyArray<DlmmProPaperPositionRecord>;
    try {
      positions = loadBook();
    } catch (error) {
      reportError(error);
      return;
    }
    const open = positions.filter((position) => position.closedAt === null);
    if (options.json === true) {
      console.log(
        JSON.stringify({ ok: true, command: "list", count: open.length, positions: open }, null, 2),
      );
      return;
    }
    console.log(
      renderVenuePaperReport("prism dlmm-pro-paper list", {
        venue: "DLMM Pro",
        kind: "list",
        summary: null,
        positions,
      }),
    );
  });

const historyCommand = new Command("history")
  .description("List closed DLMM Pro paper positions (read-only)")
  .option("-j, --json", "Emit JSON")
  .action((options: { readonly json?: boolean }) => {
    let positions: ReadonlyArray<DlmmProPaperPositionRecord>;
    try {
      positions = loadBook();
    } catch (error) {
      reportError(error);
      return;
    }
    const closed = closedNewestFirst(positions);
    if (options.json === true) {
      console.log(
        JSON.stringify(
          { ok: true, command: "history", count: closed.length, positions: closed },
          null,
          2,
        ),
      );
      return;
    }
    console.log(
      renderVenuePaperReport("prism dlmm-pro-paper history", {
        venue: "DLMM Pro",
        kind: "history",
        summary: null,
        positions,
      }),
    );
  });

const resetCommand = new Command("reset")
  .description("Delete all rows from the isolated DLMM Pro paper book")
  .option("-j, --json", "Emit JSON")
  .action((options: { readonly json?: boolean }) => {
    let deleted = 0;
    try {
      const dbPath = resolveDbPath();
      if (existsSync(dbPath)) deleted = resetDlmmProPaperBook(dbPath);
    } catch (error) {
      reportError(error);
      return;
    }
    if (options.json === true) {
      console.log(JSON.stringify({ ok: true, command: "reset", deleted }, null, 2));
      return;
    }
    console.log(`Reset DLMM Pro paper book (${deleted} rows deleted)`);
  });

export const dlmmProPaperCommand = new Command("dlmm-pro-paper")
  .description(DESCRIPTION)
  .addCommand(statusCommand)
  .addCommand(listCommand)
  .addCommand(historyCommand)
  .addCommand(resetCommand);
