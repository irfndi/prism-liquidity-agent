import { existsSync } from "node:fs";
import { Command } from "commander";
import { readDlmmProPaperBookReadOnly, resetDlmmProPaperBook } from "../engine/db-service.js";
import { summarizeDlmmProPaperBook } from "../engine/dlmm-pro-paper-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";

/**
 * `prism dlmm-pro-paper status|list|history|reset` — inspect (and explicitly
 * clear) the opt-in paper-only Meteora DLMM Pro simulation book
 * (`dlmm_pro_paper_positions`). status/list/history never write, migrate, or
 * create the DB; a missing DB/table reports an empty book. `reset` deletes
 * only the isolated `dlmm_pro_paper_positions` rows and never creates a
 * missing DB or touches any other table.
 */

const DESCRIPTION = "Inspect or reset the opt-in paper-only Meteora DLMM Pro book";

const CONTROL_CHARS = new RegExp(
  `[${String.fromCharCode(0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f)}]`,
  "g",
);

function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARS, "");
}

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `$${value.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function formatPct(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  return `${value.toFixed(2)}%`;
}

function formatPrice(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  if (Math.abs(value) < 1e-4 || Math.abs(value) >= 1e9) return value.toExponential(6);
  return value.toLocaleString("en-US", { maximumSignificantDigits: 8, useGrouping: false });
}

function resolveDbPath(): string {
  return process.env.SQLITE_DB_PATH ?? getPrismDbPath();
}

function loadBook(): ReadonlyArray<DlmmProPaperPositionRecord> {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return [];
  return readDlmmProPaperBookReadOnly(dbPath);
}

function formatOpenPosition(position: DlmmProPaperPositionRecord): string[] {
  const equityUsd = position.currentValueUsd + position.cumulativeFeesUsd;
  return [
    `  ${sanitizeText(position.pairName)}  ${position.venue}  pool ${position.poolAddress}`,
    `    id ${position.positionId}  deposited ${formatUsd(position.depositedUsd)}  ` +
      `value ${formatUsd(position.currentValueUsd)}  fees ${formatUsd(position.cumulativeFeesUsd)}  ` +
      `equity ${formatUsd(equityUsd)}  entryAPR ${formatPct(position.entryFeeAprPct)}`,
    `    range ${formatPrice(position.lowerPrice)} .. ${formatPrice(position.upperPrice)}  ` +
      `entry ${formatPrice(position.entryPriceNative)}  opened ${new Date(position.openedAt).toISOString()}`,
  ];
}

function formatClosedPosition(position: DlmmProPaperPositionRecord): string {
  return (
    `  ${sanitizeText(position.pairName)}  ${formatUsd(position.realizedPnlUsd)}  ` +
    `reason=${position.closeReason ?? "—"}  closed ${position.closedAt === null ? "—" : new Date(position.closedAt).toISOString()}  ` +
    `id ${position.positionId}`
  );
}

function closedNewestFirst(
  positions: ReadonlyArray<DlmmProPaperPositionRecord>,
): ReadonlyArray<DlmmProPaperPositionRecord> {
  return positions
    .filter((position) => position.closedAt !== null)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
}

/** Human summary report (status). Pure formatter for tests. */
export function formatDlmmProSummaryText(
  positions: ReadonlyArray<DlmmProPaperPositionRecord>,
): string {
  const summary = summarizeDlmmProPaperBook(positions);
  const open = positions.filter((position) => position.closedAt === null);
  const closed = closedNewestFirst(positions).slice(0, 10);
  const lines = [
    "DLMM Pro paper book (read-only)",
    `  open ${summary.openPositions}  closed ${summary.closedPositions}  ` +
      `open deposited ${formatUsd(summary.openDepositedUsd)}  value ${formatUsd(summary.openValueUsd)}  ` +
      `fees ${formatUsd(summary.openFeesUsd)}  unrealized ${formatUsd(summary.openUnrealizedPnlUsd)}  ` +
      `realized ${formatUsd(summary.realizedPnlUsd)}`,
    "",
    "open positions",
  ];
  if (open.length === 0) lines.push("  (none)");
  for (const position of open) lines.push(...formatOpenPosition(position));
  lines.push("", "recent closed");
  if (closed.length === 0) lines.push("  (none)");
  for (const position of closed) lines.push(formatClosedPosition(position));
  return lines.join("\n");
}

function formatListText(positions: ReadonlyArray<DlmmProPaperPositionRecord>): string {
  const open = positions.filter((position) => position.closedAt === null);
  const lines = ["DLMM Pro paper book — open positions"];
  if (open.length === 0) lines.push("  (none)");
  for (const position of open) lines.push(...formatOpenPosition(position));
  return lines.join("\n");
}

function formatHistoryText(positions: ReadonlyArray<DlmmProPaperPositionRecord>): string {
  const closed = closedNewestFirst(positions);
  const lines = ["DLMM Pro paper book — closed history"];
  if (closed.length === 0) lines.push("  (none)");
  for (const position of closed) lines.push(formatClosedPosition(position));
  return lines.join("\n");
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
    console.log(formatDlmmProSummaryText(positions));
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
    console.log(formatListText(positions));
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
    console.log(formatHistoryText(positions));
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
