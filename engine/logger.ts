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

const AUDIT_PATH = getPrismLogsPath();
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
    fs.mkdirSync(path.dirname(AUDIT_PATH), { recursive: true, mode: 0o700 });
    try {
      auditBytesWritten = fs.statSync(AUDIT_PATH).size;
    } catch {
      auditBytesWritten = 0;
    }
    auditStream = fs.createWriteStream(AUDIT_PATH, { flags: "a" });
  }
  return auditStream;
}

function rotateAuditTrailIfNeeded(): void {
  if (auditBytesWritten < AUDIT_TRAIL_MAX_BYTES) return;
  try {
    auditStream?.end();
    auditStream = null;
    fs.renameSync(AUDIT_PATH, `${AUDIT_PATH}.1`);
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
  if (level === "error") {
    console.error(line, data ?? "");
  } else if (level === "warn") {
    console.warn(line, data ?? "");
  } else {
    console.log(line, data ?? "");
  }

  rotateAuditTrailIfNeeded();
  const lineOut = JSON.stringify(entry) + "\n";
  auditBytesWritten += Buffer.byteLength(lineOut);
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
