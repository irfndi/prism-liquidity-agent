/* oxlint-disable anti-slop/no-console -- this module IS the logging sink: the console/stdout writes below are the output channel every other engine module reaches through createLogger. */
import fs from "fs";
import path from "path";
import { createGzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { format } from "node:util";
import { getPrismLogsPath } from "./paths.js";
import {
  RPC_SECRET_ENV_KEYS,
  configuredSecretValues,
  redactRpcText,
  redactWithConfiguredSecrets,
} from "./rpc-url.js";

type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Represents arbitrary runtime state that may be attached to a log line.
 * Logging is display, not a parse boundary: values may be JSON-serializable,
 * an `Error` (the common `logger.error(..., err)` shape), or a record of the
 * same. Bound (recursive) rather than `unknown`/`Record<string, unknown>` so it
 * stays a named, serde-able contract without an unsafe escape hatch.
 */
export type LoggableData =
  | import("./types.js").JsonValue
  | Error
  | readonly LoggableData[]
  | { readonly [key: string]: LoggableData | undefined };

interface LogEntry {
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

function envNumber(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function envInteger(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/**
 * Audit-trail size cap (storage lifecycle): at PRISM_AUDIT_LOG_MAX_MB
 * (default 64 MiB) the trail is gzip-compressed to `<path>.1.gz` and a fresh
 * file starts. Up to PRISM_AUDIT_LOG_MAX_FILES rotated archives (default 3)
 * are kept; older `.gz` files are deleted so the footprint stays bounded on
 * small boxes. Every file is mode 0600. Fail-open: rotation/write errors
 * never break logging.
 */
export const AUDIT_TRAIL_MAX_BYTES = Math.max(
  1,
  Math.floor(envNumber("PRISM_AUDIT_LOG_MAX_MB", 64, 0.0001) * 1024 * 1024),
);
export const AUDIT_LOG_MAX_FILES = envInteger("PRISM_AUDIT_LOG_MAX_FILES", 3, 0, 50);
let auditBytesWritten = 0;
let auditFd: number | null = null;

/**
 * R20 rotation streaming. The old path did `gzipSync(readFileSync(file))`,
 * allocating the whole 64 MiB audit trail plus the gzip output at once — a
 * +100-150 MB RSS spike exactly when the box was already near its limit.
 * Rotation now renames the live file out of the way synchronously (so logging
 * resumes immediately) and compresses the staged copy with a bounded
 * `createGzip` stream in the background, serialized so two rotations can never
 * interleave archive renames. Fail-open: a failed compression leaves a staging
 * file behind rather than breaking logging.
 */
const LOGGING_ROTATION_CHUNK_BYTES = 1 << 20; // 1 MiB read chunks
const LOGGING_GZIP_CHUNK_BYTES = 16 * 1024 * 1024; // bounded zlib output buffer
let rotationQueue: Promise<void> = Promise.resolve();
let rotationCounter = 0;
/** Staged sources with an in-flight compression task (dedupe). */
const queuedRotationSources = new Set<string>();
/** Staged sources whose compression failed (retried at the next rotation). */
const failedRotationSources = new Set<string>();
let recoveredStagedAuditSources = false;

async function streamGzipToArchive(
  source: string,
  archived: string,
  auditPathNow: string,
): Promise<void> {
  const staging = `${archived}.${process.pid}.${rotationCounter}.tmp`;
  const sourceStream = fs.createReadStream(source, { highWaterMark: LOGGING_ROTATION_CHUNK_BYTES });
  // The read stream is created before the sink; a sink-construction failure
  // would otherwise leave the lazy open with no error listener (an unhandled
  // ENOENT once the caller's log dir moved on).
  sourceStream.on("error", () => undefined);
  let sink: fs.WriteStream | undefined;
  try {
    sink = fs.createWriteStream(staging, { mode: 0o600 });
    await pipeline(sourceStream, createGzip({ chunkSize: LOGGING_GZIP_CHUNK_BYTES }), sink);
    try {
      fs.chmodSync(staging, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
    // Shift/rename only AFTER the compressed staging file is complete: a failed
    // gzip must never drop the oldest archive for a file that never publishes.
    shiftAuditArchives(auditPathNow);
    fs.renameSync(staging, archived);
    try {
      fs.chmodSync(archived, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
  } catch (error) {
    // Release both sides so an orphan read-stream open cannot surface as an
    // unhandled error after the caller's temp/log dir moved on.
    sourceStream.destroy();
    sink?.destroy();
    throw error;
  } finally {
    fs.rmSync(staging, { force: true });
  }
  // Publication succeeded, so the rotated copy is now redundant. Deleting it
  // only here (never in `finally`) keeps a failed compression recoverable: the
  // stashed file stays and a later rotation retries instead of losing lines.
  fs.rmSync(source, { force: true });
}

function shiftAuditArchives(auditPathNow: string): void {
  fs.rmSync(`${auditPathNow}.${AUDIT_LOG_MAX_FILES}.gz`, { force: true });
  for (let index = AUDIT_LOG_MAX_FILES - 1; index >= 1; index -= 1) {
    const source = `${auditPathNow}.${index}.gz`;
    const destination = `${auditPathNow}.${index + 1}.gz`;
    if (!fs.existsSync(source)) continue;
    fs.renameSync(source, destination);
    try {
      fs.chmodSync(destination, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
  }
}

function enqueueAuditCompression(source: string, archived: string): void {
  if (queuedRotationSources.has(source)) return;
  queuedRotationSources.add(source);
  failedRotationSources.delete(source);
  rotationQueue = rotationQueue
    .then(async () => {
      await streamGzipToArchive(source, archived, getAuditPath());
      queuedRotationSources.delete(source);
    })
    .catch(() => {
      // Rotation/compression failures must never break logging. The staged
      // source stays on disk AND registered here: the next rotation retries
      // it (and both maps survive a failed queue entry), so a failed gzip can
      // never strand a `.rotating-*` file outside archive retention.
      queuedRotationSources.delete(source);
      failedRotationSources.add(source);
    });
}

/** Chronological rank of a staged `.rotating-<timestamp>-<counter>` source. */
function stagedAuditSourceOrder(name: string): readonly [number, number] {
  const match = /-(\d+)-(\d+)$/.exec(name);
  if (match === null) return [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
  return [Number(match[1]), Number(match[2])];
}

/**
 * Order staged sources oldest-first by numeric timestamp then counter, so a
 * recovery followed by a fresh rotation applies archive retention to the
 * OLDEST lines first (directory enumeration order is not chronological, and a
 * lexicographic counter sort would put `10` before `2`).
 */
export function sortStagedAuditSources(names: ReadonlyArray<string>): ReadonlyArray<string> {
  return [...names].sort((a, b) => {
    const [aStamp, aCounter] = stagedAuditSourceOrder(a);
    const [bStamp, bCounter] = stagedAuditSourceOrder(b);
    return aStamp - bStamp || aCounter - bCounter;
  });
}

/**
 * Discover staged sources left behind by a previous process. The
 * `recoveredStagedAuditSources` flag flips only after `readdirSync` succeeds:
 * a transiently unreadable log dir must not permanently strand staged files
 * outside archive retention, so a later rotation retries the scan.
 */
function recoverStagedAuditSources(auditPathNow: string): void {
  const dir = path.dirname(auditPathNow);
  const prefix = `${path.basename(auditPathNow)}.rotating-`;
  const names = fs.readdirSync(dir).filter((name) => name.startsWith(prefix));
  recoveredStagedAuditSources = true;
  for (const name of sortStagedAuditSources(names)) {
    failedRotationSources.add(path.join(dir, name));
  }
}

/**
 * Retry staged sources whose compression failed, and rediscover them after a
 * restart. Callers invoke this at the start of a rotation so the retry runs on
 * the same serialized queue (oldest first) and cannot interleave archive
 * renames with the fresh rotation. Sources that keep failing stay registered.
 */
function retryStagedAuditSources(): void {
  const auditPathNow = getAuditPath();
  if (!recoveredStagedAuditSources) {
    try {
      recoverStagedAuditSources(auditPathNow);
    } catch {
      // Unreadable log dir: nothing to recover; retry discovery next rotation.
    }
  }
  for (const source of Array.from(failedRotationSources)) {
    if (!fs.existsSync(source)) {
      failedRotationSources.delete(source);
      continue;
    }
    if (AUDIT_LOG_MAX_FILES === 0) {
      // Retention is disabled: the staged lines are already past their cap.
      fs.rmSync(source, { force: true });
      failedRotationSources.delete(source);
      continue;
    }
    enqueueAuditCompression(source, `${auditPathNow}.1.gz`);
  }
}

function rotateAuditTrailIfNeeded(): void {
  if (auditBytesWritten < AUDIT_TRAIL_MAX_BYTES) return;
  closeAuditFd();
  try {
    const auditPathNow = getAuditPath();
    if (!fs.existsSync(auditPathNow)) return;
    // Retry/mop up staged sources from earlier failures (or a previous
    // process) before this rotation queues its own archive.
    retryStagedAuditSources();
    if (AUDIT_LOG_MAX_FILES === 0) {
      fs.rmSync(auditPathNow, { force: true });
      auditBytesWritten = 0;
      return;
    }
    // Move the live inode aside first: the next emit opens a fresh file and
    // never waits on compression. The background queue owns the staged copy.
    rotationCounter += 1;
    const staging = `${auditPathNow}.rotating-${Date.now()}-${rotationCounter}`;
    fs.renameSync(auditPathNow, staging);
    auditBytesWritten = 0;
    enqueueAuditCompression(staging, `${auditPathNow}.1.gz`);
  } catch {
    // Rotation failed: the next emit reopens the current file and retries.
  }
}

function closeAuditFd(): void {
  if (auditFd === null) return;
  try {
    fs.closeSync(auditFd);
  } catch {
    // Best-effort close.
  }
  auditFd = null;
}

/** Test/CLI hook: wait for queued rotation compression to finish. */
export function flushLogRotation(): Promise<void> {
  return rotationQueue;
}

function getAuditFd(): number | null {
  if (auditFd !== null) return auditFd;
  try {
    const auditPathNow = getAuditPath();
    fs.mkdirSync(path.dirname(auditPathNow), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(auditPathNow, "a", 0o600);
    try {
      fs.chmodSync(auditPathNow, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
    try {
      auditBytesWritten = fs.statSync(auditPathNow).size;
    } catch {
      // Stat failure: keep the running count.
    }
    auditFd = fd;
    return fd;
  } catch {
    return null;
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

export const SECRET_ENV_KEYS = [
  "WALLET_PRIVATE_KEY",
  "EVM_PRIVATE_KEY",
  "HELIUS_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "GEMINI_API_KEY",
  "OPENCODE_API_KEY",
  "SYSTEMONE_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_WEBHOOK_SECRET",
  "BOT_API_SECRET",
  "ALERT_WEBHOOK_TOKEN",
  "ALERT_DISCORD_WEBHOOK_URL",
  "ALERT_SLACK_WEBHOOK_URL",
  "ALERT_WEBHOOK_URL",
  "JUPITER_API_KEY",
  "COINGECKO_API_KEY",
  "GOPLUS_API_KEY",
  "GOPLUS_API_SECRET",
  "PYTH_API_KEY",
  "COPY_SIGNALS_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "PRISM_API_KEY",
  ...RPC_SECRET_ENV_KEYS,
] as const;

/** Redact common credential shapes: explicit env secrets and URL query secrets. */
const URL_SECRET_PARAM_RE =
  /([?&](?:api[-_]?key|apikey|access[-_]?token|token|secret|key)=)[^&\s"'\\]+/gi;

function redactSecretsWith(text: string, secrets: ReadonlyArray<string>): string {
  // Fast path for short identifier-shaped text (log keys, enums): every
  // configured secret candidate is >= 8 chars (see buildConfiguredSecretCache)
  // and the URL-credential shapes require `=` or `://`, so a shorter plain
  // identifier cannot carry either. Skips the full pass.
  if (text.length < 8 && text.indexOf("=") === -1 && text.indexOf("://") === -1) return text;
  // Exact configured values first: `redactRpcText` lowercases hostnames, so a
  // configured `https://RPC.example/opaque` would no longer match verbatim.
  let out = redactWithConfiguredSecrets(text, secrets);
  // Fast path: URL-credential redaction only applies to text containing a
  // query `=` assignment or an `http(s)://` URL. Most log fields are plain
  // prose/identifiers; skip both regex passes and the follow-up exact pass.
  if (out.indexOf("=") === -1 && out.indexOf("://") === -1) return out;
  out = redactRpcText(out).replace(URL_SECRET_PARAM_RE, "$1[REDACTED]");
  return redactWithConfiguredSecrets(out, secrets).replace(URL_SECRET_PARAM_RE, "$1[REDACTED]");
}

export function redactSecrets(text: string): string {
  return redactSecretsWith(text, configuredSecretValues(SECRET_ENV_KEYS));
}

// Output wrappers (console echo in this module, stdout/stderr redirection in
// run-engine) re-run redaction on every chunk written to the streams. Lines
// the logger emits are already fully sanitized field by field, so while the
// echo runs inside this synchronous scope those wrappers skip the redundant
// second/third scan; any other writer still gets the full redaction pass.
let sanitizedOutputDepth = 0;

export function isSanitizedOutputWrite(): boolean {
  return sanitizedOutputDepth > 0;
}

function withSanitizedOutput<T>(run: () => T): T {
  sanitizedOutputDepth += 1;
  try {
    return run();
  } finally {
    sanitizedOutputDepth -= 1;
  }
}

function isStringChunk(chunk: string | Uint8Array): chunk is string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- WriteStream chunk type is a closed string|Uint8Array union.
  return typeof chunk === "string";
}

function redactOutputChunk(chunk: string | Uint8Array, encoding?: BufferEncoding): string {
  try {
    if (isStringChunk(chunk)) return isSanitizedOutputWrite() ? chunk : redactSecrets(chunk);
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const text = buffer.toString(encoding ?? "utf8");
    return isSanitizedOutputWrite() ? text : redactSecrets(text);
  } catch {
    return isStringChunk(chunk) ? chunk : Buffer.from(chunk).toString("utf8");
  }
}

let outputRedactionInstalled = false;

function formatRedactedConsoleArgs(args: readonly unknown[]): string {
  try {
    const formatted = format(...args);
    return isSanitizedOutputWrite() ? formatted : redactSecrets(formatted);
  } catch {
    return args.map((arg) => redactSecrets(String(arg))).join(" ");
  }
}

function installConsoleRedaction(): void {
  // Bun's console.* writes directly to the stdio fd (bypassing
  // process.stdout.write), so wrap the console methods themselves and route
  // redacted lines through the streams (which run-engine redirects to
  // engine.log).
  const stdoutMethods = ["log", "info", "debug"] as const;
  const stderrMethods = ["warn", "error"] as const;
  for (const method of stdoutMethods) {
    // SAFETY: console.log/info/debug accept any args and return void.
    console[method] = (...args: unknown[]): void => {
      process.stdout.write(`${formatRedactedConsoleArgs(args)}\n`);
    };
  }
  for (const method of stderrMethods) {
    // SAFETY: console.warn/error accept any args and return void.
    console[method] = (...args: unknown[]): void => {
      process.stderr.write(`${formatRedactedConsoleArgs(args)}\n`);
    };
  }
}

/**
 * Wrap process.stdout/stderr writes and console methods so raw console/setup/
 * engine output can never print an API key or credential URL in plaintext.
 * Idempotent, fail-open.
 */
export function installOutputRedaction(): void {
  if (outputRedactionInstalled) return;
  outputRedactionInstalled = true;
  for (const stream of [process.stdout, process.stderr]) {
    // SAFETY: WriteStream.write carries these overloads; we preserve its signature.
    const original = stream.write.bind(stream) as (
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
      cb?: (error?: Error | null) => void,
    ) => boolean;
    // SAFETY: The wrapper preserves the WriteStream.write overload contract above.
    stream.write = function (
      chunk: string | Uint8Array,
      encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
      cb?: (error?: Error | null) => void,
    ): boolean {
      try {
        if (encodingOrCb instanceof Function) {
          const redacted = redactOutputChunk(chunk);
          return original(redacted, encodingOrCb);
        }
        const redacted = redactOutputChunk(chunk, encodingOrCb);
        if (encodingOrCb === undefined && cb === undefined) return original(redacted);
        return original(redacted, encodingOrCb, cb);
      } catch {
        return original(chunk, encodingOrCb, cb);
      }
    } as typeof stream.write;
  }
  installConsoleRedaction();
}

function sanitizeError(value: Error, secrets: ReadonlyArray<string>): LoggableData {
  return {
    name: value.name,
    message: redactSecretsWith(value.message, secrets),
    stack: value.stack === undefined ? undefined : redactSecretsWith(value.stack, secrets),
  };
}

type LogRecord = { readonly [key: string]: LoggableData | undefined };

function sanitizeArray(
  value: readonly LoggableData[],
  seen: WeakSet<object>,
  depth: number,
  secrets: ReadonlyArray<string>,
): LoggableData {
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  try {
    return value.map((entry) => sanitizeData(entry, seen, depth + 1, secrets));
  } finally {
    seen.delete(value);
  }
}

function sanitizeRecord(
  value: LogRecord,
  seen: WeakSet<object>,
  depth: number,
  secrets: ReadonlyArray<string>,
): LoggableData {
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  const out: Record<string, LoggableData | undefined> = {};
  try {
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry !== undefined) {
        out[redactSecretsWith(key, secrets)] = sanitizeData(entry, seen, depth + 1, secrets);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeObject(
  value: LoggableData,
  seen: WeakSet<object>,
  depth: number,
  secrets: ReadonlyArray<string>,
): LoggableData {
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return sanitizeError(value, secrets);
  if (depth >= 8) return "[depth-limit]";
  if (Array.isArray(value)) return sanitizeArray(value, seen, depth, secrets);
  if (value instanceof Object && !(value instanceof Function)) {
    // SAFETY: the runtime Object/Function guard above establishes a record-like value.
    return sanitizeRecord(value as LogRecord, seen, depth, secrets);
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
  secrets: ReadonlyArray<string>,
): LoggableData {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- caller-owned log data may hold JS primitives before the object walk.
  const valueType = typeof value;
  if (valueType === "string") {
    // SAFETY: valueType === "string" establishes the string primitive.
    return redactSecretsWith(value as string, secrets);
  }
  if (valueType === "number" || valueType === "boolean") {
    // SAFETY: valueType establishes the number|boolean primitive.
    return value as number | boolean;
  }
  if (value === null) return null;
  if (valueType === "bigint") {
    // SAFETY: valueType === "bigint" establishes the bigint primitive.
    return (value as bigint).toString();
  }
  // SAFETY: the typeof branches above handled strings, numbers, booleans,
  // null, and bigints; the remaining values are objects/functions/symbols.
  return sanitizeObject(value as LoggableData, seen, depth, secrets);
}

function serializeEntry(entry: LogEntry): string {
  try {
    // The entry is already sanitized (no bigints/cycles), so the plain
    // serializer matches stringifySafe without the per-value replacer cost.
    return JSON.stringify(entry);
  } catch {
    try {
      return JSON.stringify({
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

let forceConsoleToStderr = false;

/**
 * Route logger console echoes to stderr. CLI commands that emit a pure JSON
 * document on stdout call this whenever `--json` is passed, so info/debug
 * lines can never corrupt machine-readable output (audit-trail writes are
 * unchanged).
 */
export function setLoggerConsoleTarget(target: "stdout" | "stderr"): void {
  forceConsoleToStderr = target === "stderr";
}

function echoConsoleLine(level: LogLevel, line: string, data?: LoggableData): void {
  const echo = (): void => {
    if (level === "error") {
      console.error(line, data ?? "");
      return;
    }
    if (level === "warn") {
      console.warn(line, data ?? "");
      return;
    }
    if (forceConsoleToStderr) {
      console.error(line, data ?? "");
      return;
    }
    // Level-faithful echo: a reader (and a test) can tell an info line from a
    // debug line on stdout, and `console.info` is what every cycle-observing
    // harness watches for.
    if (level === "info") {
      console.info(line, data ?? "");
      return;
    }
    console.debug(line, data ?? "");
  };
  withSanitizedOutput(echo);
}

function echoLogLine(level: LogLevel, line: string, data?: LoggableData): void {
  // AX-PERF: debug lines are audit-file-only when stdout is not a TTY.
  // Piped contexts (engine.log redirect, systemd, agent capture, tests)
  // previously paid util.inspect formatting + a second disk write for
  // every debug line on top of the JSONL audit write. The audit trail
  // still records every level; info/warn/error always echo.
  if (level !== "debug" || IS_TTY) {
    try {
      echoConsoleLine(level, line, data);
    } catch {
      // Console echoing is display-only; never let a closed/patched stream break emit.
    }
  }
}

function buildSafeData(
  data: LoggableData | undefined,
  secrets: ReadonlyArray<string>,
): LoggableData | undefined {
  if (data === undefined) return undefined;
  try {
    return sanitizeData(data, new WeakSet<object>(), 0, secrets);
  } catch {
    return "[unserializable]";
  }
}

const LEVEL_LABEL = {
  debug: "[DEBUG]",
  info: "[INFO ]",
  warn: "[WARN ]",
  error: "[ERROR]",
} as const;

function formatConsoleLine(entry: LogEntry): string {
  const tag = COLOR_ENABLED
    ? `${LEVEL_COLOR[entry.level]}${LEVEL_LABEL[entry.level]}${RESET}`
    : LEVEL_LABEL[entry.level];
  const comp = COLOR_ENABLED ? `\x1b[35m[${entry.component}]${RESET}` : `[${entry.component}]`;
  return `${entry.ts} ${tag} ${comp} ${entry.msg}`;
}

function writeAuditLine(entry: LogEntry): void {
  // Ensure the fd exists (which seeds the byte count from an existing file)
  // before deciding whether this emit needs to rotate.
  let fd = getAuditFd();
  if (fd === null) return;
  if (auditBytesWritten >= AUDIT_TRAIL_MAX_BYTES) {
    rotateAuditTrailIfNeeded();
    fd = getAuditFd();
    if (fd === null) return;
  }
  const lineOut = serializeEntry(entry) + "\n";
  try {
    fs.writeSync(fd, lineOut);
    auditBytesWritten += Buffer.byteLength(lineOut, "utf8");
  } catch {
    closeAuditFd();
  }
}

function emit(level: LogLevel, safeComponent: string, msg: string, data?: LoggableData): void {
  try {
    // Resolve (and cache-validate) the configured secrets once per emit so
    // every field in the line reuses the same candidate list.
    const secrets = configuredSecretValues(SECRET_ENV_KEYS);
    const safeData = buildSafeData(data, secrets);
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level,
      component: safeComponent,
      msg: redactSecretsWith(msg, secrets),
    };
    if (safeData !== undefined) entry.data = safeData;

    echoLogLine(level, formatConsoleLine(entry), safeData);
    writeAuditLine(entry);
  } catch {
    // Logging is fail-open by contract: never throw into engine code paths.
  }
}

export function createLogger(component: string) {
  // The component is fixed at logger construction: redact it once instead of
  // on every emit (redaction is part of the per-line hot path).
  const safeComponent = redactSecrets(component);
  return {
    debug: (msg: string, data?: LoggableData) => emit("debug", safeComponent, msg, data),
    info: (msg: string, data?: LoggableData) => emit("info", safeComponent, msg, data),
    warn: (msg: string, data?: LoggableData) => emit("warn", safeComponent, msg, data),
    error: (msg: string, data?: LoggableData) => emit("error", safeComponent, msg, data),
  };
}

export type Logger = ReturnType<typeof createLogger>;
