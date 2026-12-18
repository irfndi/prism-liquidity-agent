import fs from "fs";
import path from "path";
import { randomBytes } from "crypto";
import { spawnSync } from "child_process";
import { getPrismConfigDir } from "../engine/paths.js";
import {
  buildLockfileData,
  ensureLockfileDir,
  isEngineCommandLine,
  isLockRecordActive,
  isProcessAlive,
  parseLockfileData,
  readLockfile,
  type LockfileData,
} from "../engine/lock-record.js";

// Re-exported so existing CLI/tests keep one lock-record surface; the
// identity-aware implementation lives in the engine module (shared with the
// harness read model and doctor).
export {
  activeDaemonLock,
  buildLockfileData,
  defaultLockfilePath,
  ensureLockfileDir,
  getBootId,
  getProcessStartTime,
  isEngineCommandLine,
  isLockRecordActive,
  isProcessAlive,
  readLockfile,
  readProcessCommandLine,
  type LockfileData,
} from "../engine/lock-record.js";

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

function isNodeError(cause: unknown): cause is NodeJS.ErrnoException {
  return cause instanceof Error && "code" in cause;
}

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
