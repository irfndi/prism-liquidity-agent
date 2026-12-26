import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as Schema from "effect/Schema";
import { getPrismConfigDir } from "./paths.js";

/**
 * Shared daemon-lock record: parsing, PID-liveness plus owner-identity checks.
 *
 * A bare PID is not proof that the process which wrote `dev.lock` still owns
 * it — the OS may reuse the PID for an unrelated process. Every surface that
 * reports "engine running" (harness read model, `prism doctor`, backups,
 * updates) must go through {@link activeDaemonLock} so a recycled PID cannot
 * mask a stale lock. Lives in `engine/` so both engine and CLI can reuse it
 * without an engine→cli import.
 */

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

/** Mutable builder shape for the optional identity fields. */
interface MutableLockfileData {
  pid: number;
  timestamp: number;
  processStartTime?: string;
  bootId?: string;
  command?: string;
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
export function parseLockfileData(raw: string): LockfileData | null {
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

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 2_147_483_647) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // SAFETY: Error instances may carry a string errno code; the `in` guard checks the property before reading it.
    const code =
      error instanceof Error &&
      "code" in error &&
      Object.prototype.toString.call(error.code) === "[object String]"
        ? error.code
        : undefined;
    // ESRCH is the only proof the PID does not exist. EPERM (and unexpected
    // probe errors) mean the process exists but cannot be signaled — treat it
    // as alive so a live daemon lock is never reclaimed as stale.
    return code !== "ESRCH";
  }
}

function runProcess(command: string, args: ReadonlyArray<string>): string | null {
  if (process.platform === "win32") return null;
  try {
    const result = spawnSync(command, [...args], {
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

function runPs(args: ReadonlyArray<string>): string | null {
  return runProcess("ps", args);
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
    const boot = runProcess("sysctl", ["-n", "kern.boottime"]);
    return boot === null ? null : `darwin:${boot.replace(/\s+/g, " ").trim()}`;
  }
  return null;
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

/** Whether the lock record's PID still matches the process that wrote it. */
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
export function isLockRecordActive(lock: LockfileData): boolean {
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

/** Parse an inspected lock path; null when absent/corrupt. */
export function readLockfile(lockfilePath: string): LockfileData | null {
  try {
    return parseLockfileData(fs.readFileSync(lockfilePath, "utf-8"));
  } catch {
    return null;
  }
}

/** Canonical daemon lock path for the resolved profile config dir. */
export function defaultLockfilePath(): string {
  return path.join(getPrismConfigDir(), "dev.lock");
}

/** Build the lock record for the current process (identity metadata included). */
export function buildLockfileData(): LockfileData {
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

/** Create the lock directory (0700) when missing. */
export function ensureLockfileDir(lockfileDir: string = getPrismConfigDir()): void {
  if (!fs.existsSync(lockfileDir)) {
    fs.mkdirSync(lockfileDir, { recursive: true, mode: 0o700 });
  }
}

/** The live daemon lock record, or null when absent/stale/dead/recycled. */
export function activeDaemonLock(
  lockfilePath: string = defaultLockfilePath(),
): LockfileData | null {
  const lock = readLockfile(lockfilePath);
  if (lock === null) return null;
  return isLockRecordActive(lock) ? lock : null;
}
