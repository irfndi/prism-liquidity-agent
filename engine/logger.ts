import fs from "fs";
import path from "path";
import { stringifySafe } from "./bigint-json.js";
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
 * Fail-open: rotation/write errors never break logging.
 */
export const AUDIT_TRAIL_MAX_BYTES = 256 * 1024 * 1024;
let auditBytesWritten = 0;

function getAuditStream(): fs.WriteStream | null {
  if (auditStream) return auditStream;
  try {
    const auditPathNow = getAuditPath();
    fs.mkdirSync(path.dirname(auditPathNow), { recursive: true, mode: 0o700 });
    try {
      auditBytesWritten = Math.max(auditBytesWritten, fs.statSync(auditPathNow).size);
    } catch {
      // File does not exist yet (fresh or just rotated): keep the running count.
    }
    const stream = fs.createWriteStream(auditPathNow, { flags: "a" });
    // Async open/write failures (EPIPE, ENOSPC, EACCES) arrive here; drop the
    // stream so the next emit retries and the error never becomes an uncaught
    // exception. The audit trail is best-effort observability.
    stream.on("error", () => {
      if (auditStream === stream) auditStream = null;
    });
    auditStream = stream;
    return stream;
  } catch {
    return null;
  }
}

function rotateAuditTrailIfNeeded(): void {
  if (auditBytesWritten < AUDIT_TRAIL_MAX_BYTES) return;
  const current = auditStream;
  auditStream = null;
  try {
    // End (flush) the old stream before renaming; POSIX rename keeps any
    // already-queued writes on the old inode (`<path>.1`), so the new file at
    // `<path>` never receives pre-rotation bytes.
    current?.end();
    const auditPathNow = getAuditPath();
    fs.renameSync(auditPathNow, `${auditPathNow}.1`);
  } catch {
    // Rotation failed: keep the path appendable; the next emit reopens it.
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

const SECRET_ENV_KEYS = [
  "WALLET_PRIVATE_KEY",
  "HELIUS_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "BOT_API_SECRET",
] as const;

/** Redact common credential shapes: explicit env secrets and URL query secrets. */
const URL_SECRET_PARAM_RE =
  /([?&](?:api[-_]?key|apikey|access[-_]?token|token|secret)=)[^&\s"'\\]+/gi;

function redactSecrets(text: string): string {
  let out = text.replace(URL_SECRET_PARAM_RE, "$1[REDACTED]");
  for (const key of SECRET_ENV_KEYS) {
    const secret = process.env[key];
    // Very short values would redact ordinary words; real keys are long.
    if (secret !== undefined && secret.length >= 8 && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeError(value: Error): LoggableData {
  return {
    name: value.name,
    message: redactSecrets(value.message),
    stack: value.stack === undefined ? undefined : redactSecrets(value.stack),
  };
}

type LogRecord = { readonly [key: string]: LoggableData | undefined };

function sanitizeArray(
  value: readonly LoggableData[],
  seen: WeakSet<object>,
  depth: number,
): LoggableData {
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    return value.map((entry) => sanitizeData(entry, seen, depth + 1));
  } finally {
    seen.delete(value);
  }
}

function sanitizeRecord(value: LogRecord, seen: WeakSet<object>, depth: number): LoggableData {
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  const out: Record<string, LoggableData | undefined> = {};
  try {
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry !== undefined) {
        out[redactSecrets(key)] = sanitizeData(entry, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeObject(value: LoggableData, seen: WeakSet<object>, depth: number): LoggableData {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return sanitizeError(value);
  if (depth >= 8) return "[depth-limit]";
  if (Array.isArray(value)) return sanitizeArray(value, seen, depth);
  if (value instanceof Object && !(value instanceof Function)) {
    // SAFETY: the runtime Object/Function guard above establishes a record-like value.
    return sanitizeRecord(value as LogRecord, seen, depth);
  }
  return "[unserializable]";
}

/**
 * Convert input to a JSON-safe, redacted shape before echoing/serializing:
 * strings redact credentials, bigints become decimal strings, cycles and deep
 * graphs become markers, and Errors keep name/message/stack. This keeps the
 * logger fail-open even when callers pass SDK-originated values outside the
 * nominal LoggableData contract.
 */
function sanitizeData(
  value: LoggableData | bigint,
  seen: WeakSet<object>,
  depth: number,
): LoggableData {
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object String]") {
    // SAFETY: the toString tag check establishes a string primitive.
    return redactSecrets(value as string);
  }
  if (tag === "[object Number]" || tag === "[object Boolean]") {
    // SAFETY: the toString tag check establishes a number or boolean primitive.
    return value as number | boolean;
  }
  if (value === null) return null;
  if (tag === "[object BigInt]") {
    // SAFETY: the toString tag check establishes a bigint primitive.
    return (value as bigint).toString();
  }
  // SAFETY: the tag branches above handled strings, primitives, null, and bigints.
  return sanitizeObject(value as LoggableData, seen, depth);
}

function serializeEntry(entry: LogEntry): string {
  try {
    return stringifySafe(entry);
  } catch {
    try {
      return stringifySafe({
        ts: entry.ts,
        level: entry.level,
        component: entry.component,
        msg: entry.msg,
        data: "[unserializable]",
      });
    } catch {
      return '{"level":"error","component":"logger","msg":"unserializable log entry"}';
    }
  }
}

function echoLogLine(level: LogLevel, line: string, data?: LoggableData): void {
  // AX-PERF: debug lines are audit-file-only when stdout is not a TTY.
  // Piped contexts (engine.log redirect, systemd, agent capture, tests)
  // previously paid util.inspect formatting + a second disk write for
  // every debug line on top of the JSONL audit write. The audit trail
  // still records every level; info/warn/error always echo.
  if (level !== "debug" || IS_TTY) {
    try {
      if (level === "error") {
        console.error(line, data ?? "");
      } else if (level === "warn") {
        console.warn(line, data ?? "");
      } else {
        console.log(line, data ?? "");
      }
    } catch {
      // Console echoing is display-only; never let a closed/patched stream break emit.
    }
  }
}

function buildSafeData(data: LoggableData | undefined): LoggableData | undefined {
  if (data === undefined) return undefined;
  try {
    return sanitizeData(data, new WeakSet<object>(), 0);
  } catch {
    return "[unserializable]";
  }
}

function formatConsoleLine(entry: LogEntry): string {
  const color = COLOR_ENABLED ? LEVEL_COLOR[entry.level] : "";
  const reset = COLOR_ENABLED ? RESET : "";
  const tag = `${color}[${entry.level.toUpperCase().padEnd(5)}]${reset}`;
  const comp = COLOR_ENABLED ? `\x1b[35m[${entry.component}]${RESET}` : `[${entry.component}]`;
  return `${entry.ts} ${tag} ${comp} ${entry.msg}`;
}

function writeAuditLine(entry: LogEntry): void {
  // Ensure the stream exists (which seeds the byte count from an existing
  // file) before deciding whether this emit needs to rotate.
  getAuditStream();
  rotateAuditTrailIfNeeded();
  const lineOut = serializeEntry(entry) + "\n";
  auditBytesWritten += Buffer.byteLength(lineOut, "utf8");
  const stream = getAuditStream();
  if (stream === null) return;
  try {
    stream.write(lineOut);
  } catch {
    if (auditStream === stream) auditStream = null;
  }
}

function emit(level: LogLevel, component: string, msg: string, data?: LoggableData): void {
  try {
    const safeData = buildSafeData(data);
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      component: redactSecrets(component),
      msg: redactSecrets(msg),
    };
    if (safeData !== undefined) entry.data = safeData;

    echoLogLine(level, formatConsoleLine(entry), safeData);
    writeAuditLine(entry);
  } catch {
    // Logging is fail-open by contract: never throw into engine code paths.
  }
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
