/** Shared Portfolio CLI logger, age helper, and terminal-safe symbol sanitizer. */
import type { PositionRecord } from "../../engine/db-service.js";
import { createLogger } from "../../engine/logger.js";

export const logger = createLogger("portfolio-cli");
export const DAY_MS = 24 * 60 * 60 * 1000;

export function formatAge(timestampMs: number, nowMs: number = Date.now()): string {
  const diffMs = nowMs - timestampMs;
  if (diffMs < 0) return "just now";

  const totalMinutes = Math.floor(diffMs / (60 * 1000));
  const days = Math.floor(totalMinutes / (24 * 60));
  const remainingMinutesAfterDays = totalMinutes % (24 * 60);
  const hours = Math.floor(remainingMinutesAfterDays / 60);
  const minutes = remainingMinutesAfterDays % 60;

  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** Daily realized-PnL closes view: one entry per exited position (UTC close day). */
export function dailyClosesOf(positions: ReadonlyArray<PositionRecord>) {
  return positions.map((pos) => ({
    closedAtMs: pos.closedAt ?? pos.paperExitedAt,
    realizedPnlUsd: pos.realizedPnlUsd,
    realizedPnlSol: pos.realizedPnlSol ?? null,
  }));
}

// On-chain token symbols are attacker-controlled; strip ANSI escape sequences
// and terminal control characters before printing so a crafted symbol cannot
// corrupt the terminal or inject log output. Built with String.fromCharCode so
// the control bytes are not written as regex-literal escapes (no-control-regex).
const ANSI_ESCAPE_RE = new RegExp(
  `[${String.fromCharCode(0x1b, 0x9b)}][[\\]()#;?]*(?:(?:[a-zA-Z\\d]*(?:;[-a-zA-Z\\d/#&.:=?%@~_]+)*)?${String.fromCharCode(0x07)}|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))`,
  "g",
);
const CONTROL_CHAR_RE = new RegExp(
  `[${String.fromCharCode(0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f, 0x7f)}]`,
  "g",
);

export function sanitizeSymbol(value: string): string {
  return value.replace(ANSI_ESCAPE_RE, "").replace(CONTROL_CHAR_RE, "");
}
