import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { spawnSync } from "child_process";
import { Schema } from "effect";
import { getPrismConfigDir } from "../engine/paths.js";

// Profile-aware: the lock lives in the resolved config dir, so two
// profiles (PRISM_CONFIG_DIR=~/.config/prism-<name>) can run concurrently —
// one process per wallet. Export the env before launch (module-level const).
export const LOCKFILE_DIR = getPrismConfigDir();
export const LOCKFILE_PATH = path.join(LOCKFILE_DIR, "dev.lock");

/**
 * How long an unparsable/empty lockfile may be treated as a concurrent
 * mid-write before it is reclaimed as corrupt. Keeps a fresh partial file from
 * blocking a second launcher while preventing a permanent PID-0 deadlock.
 */
export const CORRUPT_LOCK_GRACE_MS = 5_000;

/** Temp files older than this (or owned by a dead PID) are orphaned leftovers. */
const ORPHANED_LOCK_TEMP_MAX_AGE_MS = 10 * 60_000;

export interface LockfileData {
  readonly pid: number;
  readonly timestamp: number;
  /** PID start timestamp from /proc or ps (PID-reuse defense). */
  readonly processStartTime?: string;
  /** Boot identifier where the OS exposes one (Linux /proc, macOS sysctl). */
  readonly bootId?: string;
  /** Command line observed when the lock was acquired. */
  readonly command?: string;
}

interface MutableLockfileData {
  pid: number;
  timestamp: number;
  processStartTime?: string;
  bootId?: string;
  command?: string;
}

function isNodeError(cause: unknown): cause is NodeJS.ErrnoException {
  return cause instanceof Error && "code" in cause;
}

export function ensureLockfileDir(lockfileDir = LOCKFILE_DIR): void {
  if (!fs.existsSync(lockfileDir)) {
    fs.mkdirSync(lockfileDir, { recursive: true, mode: 0o700 });
  }
}

const LockfileJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    pid: Schema.Number,
    timestamp: Schema.Number,
    processStartTime: Schema.optional(Schema.String),
    bootId: Schema.optional(Schema.String),
    command: Schema.optional(Schema.String),
  }),
);

/** Parse and validate lockfile JSON; null for missing/corrupt/legacy-invalid. */
function parseLockfileData(raw: string): LockfileData | null {
  try {
    const parsed = Schema.decodeUnknownSync(LockfileJsonSchema)(raw);
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    if (!Number.isFinite(parsed.timestamp)) return null;
    const data: MutableLockfileData = { pid: parsed.pid, timestamp: parsed.timestamp };
    if (parsed.processStartTime !== undefined) data.processStartTime = parsed.processStartTime;
    if (parsed.bootId !== undefined) data.bootId = parsed.bootId;
    if (parsed.command !== undefined) data.command = parsed.command;
    return data;
  } catch {
    return null;
  }
}

type LockFileState =
  | { readonly kind: "missing" }
  | { readonly kind: "valid"; readonly data: LockfileData; readonly raw: string }
  | { readonly kind: "corrupt"; readonly raw: string; readonly mtimeMs: number };

function readLockFileState(lockfilePath: string): LockFileState {
  try {
    const raw = fs.readFileSync(lockfilePath, "utf-8");
    const parsed = parseLockfileData(raw);
    if (parsed !== null) {
      return { kind: "valid", data: parsed, raw };
    }
    try {
      return { kind: "corrupt", raw, mtimeMs: fs.statSync(lockfilePath).mtimeMs };
    } catch (statErr) {
      if (isNodeError(statErr) && statErr.code === "ENOENT") return { kind: "missing" };
      return { kind: "corrupt", raw, mtimeMs: 0 };
    }
  } catch (cause) {
    if (isNodeError(cause) && cause.code === "ENOENT") {
      return { kind: "missing" };
    }
    try {
      return { kind: "corrupt", raw: "", mtimeMs: fs.statSync(lockfilePath).mtimeMs };
    } catch {
      return { kind: "missing" };
    }
  }
}

export function readLockfile(lockfilePath = LOCKFILE_PATH): LockfileData | null {
  const state = readLockFileState(lockfilePath);
  return state.kind === "valid" ? state.data : null;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runPs(args: ReadonlyArray<string>): string | null {
  if (process.platform === "win32") return null;
  try {
    const result = spawnSync("ps", [...args], {
      encoding: "utf-8",
      shell: false,
      timeout: 2_000,
    });
    if (result.error || result.status !== 0) return null;
    const rawStdout = result.stdout;
    if (rawStdout === null || rawStdout === undefined) return null;
    const stdout = Buffer.isBuffer(rawStdout) ? rawStdout.toString("utf-8") : rawStdout;
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

/** Best-effort process command line (ps args); null when unavailable. */
export function readProcessCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return runPs(["-o", "args=", "-p", String(pid)]);
}

/** Process start timestamp: /proc <pid>/stat ticks on Linux, `ps lstart` elsewhere. */
export function getProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
      const closeParen = stat.lastIndexOf(")");
      if (closeParen >= 0) {
        const fields = stat
          .slice(closeParen + 2)
          .trim()
          .split(/\s+/);
        // Field 3 is state; field 22 (starttime) is index 19 after it.
        const startTicks = fields[19];
        if (startTicks !== undefined && /^\d+$/.test(startTicks)) {
          return `linux:${startTicks}`;
        }
      }
    } catch {
      // Fall through to ps.
    }
  }
  const lstart = runPs(["-o", "lstart=", "-p", String(pid)]);
  return lstart === null ? null : `ps:${lstart.replace(/\s+/g, " ").trim()}`;
}

/** Boot identifier where the OS exposes one; null when unavailable. */
export function getBootId(): string | null {
  if (process.platform === "linux") {
    try {
      const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
      return bootId.length > 0 ? `linux:${bootId}` : null;
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    const boot = runPs(["-n", "kern.boottime"]);
    return boot === null ? null : `darwin:${boot.replace(/\s+/g, " ").trim()}`;
  }
  return null;
}

function buildLockfileData(): LockfileData {
  const data: MutableLockfileData = { pid: process.pid, timestamp: Date.now() };
  const processStartTime = getProcessStartTime(process.pid);
  if (processStartTime !== null) data.processStartTime = processStartTime;
  const bootId = getBootId();
  if (bootId !== null) data.bootId = bootId;
  let observedCommand = readProcessCommandLine(process.pid);
  if (observedCommand === null) {
    const fallback = process.argv.join(" ").trim();
    observedCommand = fallback.length > 0 ? fallback : null;
  }
  if (observedCommand !== null) data.command = observedCommand;
  return data;
}

const EXCLUDED_PATTERNS = [
  "bun install",
  "bun add",
  "bun remove",
  "bun update",
  "bun test",
  "bun run test",
  "bun run lint",
  "bun run format",
  "bun run setup",
  "bun run backtest",
];

/** Spawner signature for `ps` scans (defaults to `spawnSync`). */
type PsSpawner = (
  command: string,
  args: ReadonlyArray<string>,
  options: { encoding: "utf-8"; shell: false; timeout?: number },
) => { readonly stdout?: string | Buffer; readonly error?: Error };

/** Run `ps` and return stdout text, or null when the scan itself fails. */
function readPsStdout(spawner: PsSpawner): string | null {
  try {
    const result = spawner("ps", ["-eo", "pid,args"], {
      encoding: "utf-8",
      shell: false,
      timeout: 3000,
    });
    if (result.error || !result.stdout) return null;
    return Buffer.isBuffer(result.stdout) ? result.stdout.toString("utf-8") : result.stdout;
  } catch {
    return null;
  }
}

/** Parse one `ps -eo pid,args` line, excluding our own process. */
function parsePsLine(
  line: string,
  selfPid: number,
): { readonly pid: number; readonly command: string } | null {
  const trimmed = line.trim();
  const match = trimmed.match(/^(\d+)\s+(.+)$/);
  if (match === null) return null;
  const pidStr = match[1];
  const args = match[2];
  if (pidStr === undefined || args === undefined) return null;
  const pid = Number.parseInt(pidStr, 10);
  if (pid === selfPid) return null;
  return { pid, command: args };
}

function hasDevArgument(args: string): boolean {
  return /(^|\s)dev($|\s)/.test(args);
}

function isBunEngineCommandLine(args: string): boolean {
  if (!/(^|[\s/])bun(\s|$)/.test(args)) return false;
  if (args.includes("engine/index.ts") || args.includes("run dev") || args.includes("cli/dev.ts")) {
    return true;
  }
  // Bundled/source CLI dev process (e.g. `bun /root/.prism/dist/cli/
  // index.mjs dev` under systemd, or a relative `bun cli/index.ts dev`
  // from the repo root): the source-path patterns above do not match
  // the bundle. Scoped to Prism's CLI layout — the `cli/` segment must
  // be preceded by a whitespace, slash, or line start (so an unrelated
  // `*-cli/` or `mycli/` directory cannot match) — with a STANDALONE
  // `dev` argument: a bare substring `dev` (dev-server, development,
  // /devtools/) or an unrelated project's index.mjs must never
  // false-positive the RESTART REQUIRED notice and its kill hint.
  return /(^|[\s/])cli\/index\.(mjs|ts)(\s|$)/.test(args) && hasDevArgument(args);
}

function isCompiledPrismCommandLine(args: string): boolean {
  // Compiled binary or wrapper executable (`/usr/local/bin/prism dev`,
  // `prism dev`): no `bun` token on the command line at all.
  const tokens = args.trim().split(/\s+/);
  const executable = tokens[0] ?? "";
  return /(^|\/)prism$/.test(executable) && tokens.slice(1).includes("dev");
}

/** Whether a process command line is a Prism engine/dev process. */
export function isEngineCommandLine(args: string): boolean {
  if (EXCLUDED_PATTERNS.some((pattern) => args.includes(pattern))) return false;
  return isBunEngineCommandLine(args) || isCompiledPrismCommandLine(args);
}

export function findRunningEngineProcess(
  spawner: PsSpawner = spawnSync,
): { readonly pid: number; readonly command: string } | null {
  if (process.platform === "win32") return null;
  const stdout = readPsStdout(spawner);
  if (stdout === null) return null;
  const lines = stdout.trim().split("\n").slice(1);
  for (const line of lines) {
    const parsed = parsePsLine(line, process.pid);
    if (parsed === null) continue;
    if (!isEngineCommandLine(parsed.command)) continue;
    return parsed;
  }
  return null;
}

function lockIdentityMatches(lock: LockfileData): boolean {
  if (lock.bootId !== undefined) {
    const bootId = getBootId();
    if (bootId !== null && bootId !== lock.bootId) return false;
  }
  if (lock.processStartTime !== undefined) {
    const startTime = getProcessStartTime(lock.pid);
    if (startTime !== null && startTime !== lock.processStartTime) return false;
  }
  return true;
}

/** Whether a lock record still points at the live Prism process that wrote it. */
function isLockRecordActive(lock: LockfileData): boolean {
  if (!isProcessAlive(lock.pid)) return false;
  const hasIdentity =
    lock.processStartTime !== undefined || lock.bootId !== undefined || lock.command !== undefined;
  if (!hasIdentity) {
    // Legacy lockfiles written before identity metadata existed: liveness is
    // the only signal available. New locks always carry identity metadata.
    return true;
  }
  if (!lockIdentityMatches(lock)) return false;
  if (lock.pid === process.pid) return true;
  const commandLine = readProcessCommandLine(lock.pid) ?? lock.command;
  return commandLine === undefined ? true : isEngineCommandLine(commandLine);
}

/** The live daemon lock record, or null when absent/stale/dead. */
export function activeDaemonLock(lockfilePath = LOCKFILE_PATH): LockfileData | null {
  const lock = readLockfile(lockfilePath);
  if (lock === null) return null;
  return isLockRecordActive(lock) ? lock : null;
}

function isOrphanedLockTemp(tempPath: string, stem: string, now: number): boolean {
  try {
    const stat = fs.statSync(tempPath);
    const ownerPid = Number.parseInt(stem.split(".")[0] ?? "", 10);
    const ownerDead = Number.isInteger(ownerPid) && ownerPid > 0 && !isProcessAlive(ownerPid);
    return ownerDead || now - stat.mtimeMs > ORPHANED_LOCK_TEMP_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** Remove temp files left behind by crashed launchers (never in-flight live ones). */
function cleanupOrphanedLockTemps(lockfilePath: string): void {
  const dir = path.dirname(lockfilePath);
  const base = path.basename(lockfilePath);
  const prefix = `${base}.`;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
    const full = path.join(dir, name);
    const stem = name.slice(prefix.length, -".tmp".length);
    if (!isOrphanedLockTemp(full, stem, now)) continue;
    try {
      fs.unlinkSync(full);
    } catch {
      // Vanished between readdir and unlink — ignore.
    }
  }
}

function makeTempPath(lockfilePath: string): string {
  return `${lockfilePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
}

/** Write the complete lock JSON to an exclusive 0600 temp file. */
function writeLockTemp(tempPath: string, data: LockfileData): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify(data));
    try {
      fs.fsyncSync(fd);
    } catch {
      // fsync is best-effort hardening; the write itself already completed.
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tempPath, 0o600);
  } catch {
    // Best-effort permission hardening.
  }
}

type CreateResult =
  | { readonly acquired: true }
  | { readonly acquired: false; readonly state: LockFileState };

/**
 * Acquire atomically: write the full record to a unique 0600 temp file, then
 * hard-link it into place (fails EEXIST if a lock already exists). Unlike
 * open("wx") + write, a crash or disk-full can never leave an empty/corrupt
 * lockfile at the live path.
 */
function tryAtomicCreate(lockfilePath: string): CreateResult {
  const data = buildLockfileData();
  const tempPath = makeTempPath(lockfilePath);
  try {
    writeLockTemp(tempPath, data);
    try {
      fs.linkSync(tempPath, lockfilePath);
      return { acquired: true };
    } catch (err) {
      if (isNodeError(err) && err.code === "EEXIST") {
        return { acquired: false, state: readLockFileState(lockfilePath) };
      }
      throw err;
    }
  } finally {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup of the temp file.
    }
  }
}

/**
 * The moved file is not the stale lock we read — a concurrent launcher
 * re-acquired it (or the file was mid-write). Restore it with a hard
 * link (never clobbers a lock that appeared in the meantime) and fail
 * with the owner we displaced, falling back to the current owner.
 */
type LockFailure = { readonly acquired: false; readonly pid: number };

function restoreDisplacedLock(
  backupPath: string,
  lockfilePath: string,
  moved: LockfileData | null,
): LockFailure {
  try {
    fs.linkSync(backupPath, lockfilePath);
    try {
      fs.unlinkSync(backupPath);
    } catch {
      // Best-effort cleanup of the restored lock.
    }
  } catch (restoreErr) {
    if (!isNodeError(restoreErr) || restoreErr.code !== "EEXIST") {
      throw restoreErr;
    }
  }
  const current = readLockfile(lockfilePath);
  return { acquired: false, pid: current?.pid ?? moved?.pid ?? 0 };
}

/** Rename the stale lock aside; false when it vanished under us (ENOENT). */
function tryRenameAside(lockfilePath: string, backupPath: string): boolean {
  try {
    fs.renameSync(lockfilePath, backupPath);
    return true;
  } catch (err) {
    if (!isNodeError(err) || err.code !== "ENOENT") {
      throw err;
    }
    return false;
  }
}

/** The lock vanished mid-replace — only an exclusive create can win now. */
function claimVacantLock(lockfilePath: string): { readonly acquired: true } | LockFailure {
  const created = tryAtomicCreate(lockfilePath);
  if (created.acquired) return { acquired: true };
  return {
    acquired: false,
    pid: created.state.kind === "valid" ? created.state.data.pid : 0,
  };
}

interface LockSnapshot {
  readonly raw: string;
  readonly data: LockfileData | null;
}

/**
 * Replace a stale or corrupt lock atomically. Renaming the old file aside
 * first is atomic, and comparing the moved copy against our snapshot detects
 * a concurrent re-acquisition without a check-then-act race; the exclusive
 * link-based create can then only fail if another launcher already owns it.
 */
function replaceStaleLockFile(
  lockfilePath: string,
  snapshot: LockSnapshot,
): { readonly acquired: true } | LockFailure {
  const backupPath = makeTempPath(lockfilePath);
  if (!tryRenameAside(lockfilePath, backupPath)) {
    return claimVacantLock(lockfilePath);
  }
  try {
    let movedRaw: string | null = null;
    try {
      movedRaw = fs.readFileSync(backupPath, "utf-8");
    } catch {
      movedRaw = null;
    }
    if (movedRaw === null || movedRaw !== snapshot.raw) {
      const moved = movedRaw === null ? null : parseLockfileData(movedRaw);
      return restoreDisplacedLock(backupPath, lockfilePath, moved);
    }
    const second = tryAtomicCreate(lockfilePath);
    if (second.acquired) return { acquired: true };
    return {
      acquired: false,
      pid: second.state.kind === "valid" ? second.state.data.pid : 0,
    };
  } finally {
    try {
      fs.unlinkSync(backupPath);
    } catch {
      // Best-effort cleanup of the moved stale lock.
    }
  }
}

export function acquireLock(
  lockfilePath = LOCKFILE_PATH,
): { readonly acquired: true } | { readonly acquired: false; readonly pid: number } {
  ensureLockfileDir(path.dirname(lockfilePath));
  cleanupOrphanedLockTemps(lockfilePath);

  let attempt = tryAtomicCreate(lockfilePath);
  for (let retries = 0; retries < 2 && !attempt.acquired; retries += 1) {
    const state = attempt.state;
    if (state.kind === "missing") {
      attempt = tryAtomicCreate(lockfilePath);
      continue;
    }
    if (state.kind === "valid") {
      if (isLockRecordActive(state.data)) {
        return { acquired: false, pid: state.data.pid };
      }
      return replaceStaleLockFile(lockfilePath, { raw: state.raw, data: state.data });
    }
    // Corrupt/empty lockfile: fail closed while it may be a concurrent write,
    // then reclaim it after the brief grace so PID 0 can never deadlock.
    if (Date.now() - state.mtimeMs < CORRUPT_LOCK_GRACE_MS) {
      return { acquired: false, pid: 0 };
    }
    return replaceStaleLockFile(lockfilePath, { raw: state.raw, data: null });
  }
  if (attempt.acquired) return { acquired: true };
  return {
    acquired: false,
    pid: attempt.state.kind === "valid" ? attempt.state.data.pid : 0,
  };
}

export function releaseLock(lockfilePath = LOCKFILE_PATH): void {
  try {
    const existing = readLockfile(lockfilePath);
    if (existing && existing.pid === process.pid) {
      fs.unlinkSync(lockfilePath);
    }
  } catch (err) {
    if (isNodeError(err) && err.code === "ENOENT") {
      return;
    }
    // Best-effort cleanup; ignore other errors.
  }
}
