import fs from "fs";
import path from "path";
import { getPrismLogsPath } from "./paths.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Represents arbitrary runtime state that may be attached to a log line.
 * Logging is display, not a parse boundary: values may be JSON-serializable,
 * an `Error` (the common `logger.error(..., err)` shape), or a record of the
 * same. Bound (recursive) rather than `unknown`/`Record<string, unknown>` so it
 * stays a named, serde-able contract without an unsafe escape hatch.
 */
export type LoggableData =
  | import("./services.js").JsonValue
  | Error
  | readonly LoggableData[]
  | { readonly [key: string]: LoggableData | undefined };

export interface LogEntry {
  ts: string;
  level: LogLevel;
  component: string;
  msg: string;
  data?: LoggableData;
}

// AX-PERF: resolve the audit path lazily on first emit (was module-load),
// so env-based redirection (PRISM_LOGS_DIR in tests) applies regardless of
// import order.
let auditPath: string | null = null;
function getAuditPath(): string {
  auditPath ??= getPrismLogsPath();
  return auditPath;
}
let auditStream: fs.WriteStream | null = null;

/**
 * Audit-trail size cap (AX-T storage lifecycle): at 256MB the trail rotates
 * to `<path>.1` (previous backup overwritten) and a fresh file starts, so
 * the on-disk footprint is bounded at ~512MB per profile on small boxes.
 * Fail-open: rotation errors never break logging.
 */
export const AUDIT_TRAIL_MAX_BYTES = 256 * 1024 * 1024;
let auditBytesWritten = 0;

function getAuditStream(): fs.WriteStream {
  if (!auditStream) {
    const auditPathNow = getAuditPath();
    fs.mkdirSync(path.dirname(auditPathNow), { recursive: true, mode: 0o700 });
    try {
      auditBytesWritten = fs.statSync(auditPathNow).size;
    } catch {
      auditBytesWritten = 0;
    }
    auditStream = fs.createWriteStream(auditPathNow, { flags: "a" });
  }
  return auditStream;
}

function rotateAuditTrailIfNeeded(): void {
  if (auditBytesWritten < AUDIT_TRAIL_MAX_BYTES) return;
  try {
    auditStream?.end();
    auditStream = null;
    const auditPathNow = getAuditPath();
    fs.renameSync(auditPathNow, `${auditPathNow}.1`);
  } catch {
    // Keep appending to the existing stream/file on any rotation failure.
  } finally {
    auditBytesWritten = 0;
  }
}

const LEVEL_COLOR = {
  debug: "\x1b[90m",
  info: "\x1b[36m",
  warn: "\x1b[33m",
  error: "\x1b[31m",
} as const;
const RESET = "\x1b[0m";
// AX: ANSI only on a real TTY (and never with NO_COLOR) — piped/file logs
// (engine.log, agent-captured stdout) stay escape-free and parseable.
const COLOR_ENABLED =
  (process.stdout.isTTY === true || process.stderr.isTTY === true) &&
  process.env.NO_COLOR === undefined;
const IS_TTY = process.stdout.isTTY === true || process.stderr.isTTY === true;

function echoLogLine(level: LogLevel, line: string, data?: LoggableData): void {
  // AX-PERF: debug lines are audit-file-only when stdout is not a TTY.
  // Piped contexts (engine.log redirect, systemd, agent capture, tests)
  // previously paid util.inspect formatting + a second disk write for
  // every debug line on top of the JSONL audit write. The audit trail
  // still records every level; info/warn/error always echo.
  if (level !== "debug" || IS_TTY) {
    if (level === "error") {
      console.error(line, data ?? "");
    } else if (level === "warn") {
      console.warn(line, data ?? "");
    } else {
      console.log(line, data ?? "");
    }
  }
}

function emit(level: LogLevel, component: string, msg: string, data?: LoggableData) {
  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    component,
    msg,
  };
  if (data !== undefined) entry.data = data;

  const color = COLOR_ENABLED ? LEVEL_COLOR[level] : "";
  const reset = COLOR_ENABLED ? RESET : "";
  const tag = `${color}[${level.toUpperCase().padEnd(5)}]${reset}`;
  const comp = COLOR_ENABLED ? `\x1b[35m[${component}]${RESET}` : `[${component}]`;
  const line = `${entry.ts} ${tag} ${comp} ${msg}`;
  echoLogLine(level, line, data);

  rotateAuditTrailIfNeeded();
  const lineOut = JSON.stringify(entry) + "\n";
  // UTF-16 length ≤ UTF-8 byte length for the ASCII-dominated trail, so
  // rotation triggers marginally late on non-ASCII data (bounded by the
  // threshold overshoot of one line).
  auditBytesWritten += lineOut.length;
  getAuditStream().write(lineOut);
}

export function createLogger(component: string) {
  return {
    debug: (msg: string, data?: LoggableData) => emit("debug", component, msg, data),
    info: (msg: string, data?: LoggableData) => emit("info", component, msg, data),
    warn: (msg: string, data?: LoggableData) => emit("warn", component, msg, data),
    error: (msg: string, data?: LoggableData) => emit("error", component, msg, data),
  };
}

export type Logger = ReturnType<typeof createLogger>;
