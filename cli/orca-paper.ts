import { existsSync } from "node:fs";
import { Command } from "commander";
import { readOrcaPaperBookReadOnly, resetOrcaPaperBook } from "../engine/db-service.js";
import { summarizeOrcaPaperBook } from "../engine/orca-paper-service.js";
import { getPrismDbPath } from "../engine/paths.js";
import type { OrcaPaperPositionRecord } from "../engine/types.js";

/**
 * `prism orca-paper [--json]` reads the opt-in paper-only Orca Whirlpool
 * simulation book (`orca_paper_positions`) without writes/migrations/DB
 * creation; `prism orca-paper reset` explicitly clears only that isolated
 * table and bumps its reset generation so in-flight refreshes abort stale
 * writes.
 */

const DESCRIPTION = "Read-only report of the opt-in paper-only Orca Whirlpool book";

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

function loadBook(): ReadonlyArray<OrcaPaperPositionRecord> {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return [];
  return readOrcaPaperBookReadOnly(dbPath);
}

function reportError<T>(error: T): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

function formatOpenPosition(position: OrcaPaperPositionRecord): string[] {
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

function formatClosedPosition(position: OrcaPaperPositionRecord): string {
  return (
    `  ${sanitizeText(position.pairName)}  ${formatUsd(position.realizedPnlUsd)}  ` +
    `reason=${position.closeReason ?? "—"}  closed ${position.closedAt === null ? "—" : new Date(position.closedAt).toISOString()}  ` +
    `id ${position.positionId}`
  );
}

export function formatOrcaSummaryText(positions: ReadonlyArray<OrcaPaperPositionRecord>): string {
  const summary = summarizeOrcaPaperBook(positions);
  const open = positions.filter((position) => position.closedAt === null);
  const closed = positions
    .filter((position) => position.closedAt !== null)
    .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0))
    .slice(0, 10);
  const lines = [
    "Orca paper book (read-only)",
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
    console.log(formatOrcaSummaryText(positions));
  })
  .addCommand(resetCommand);
