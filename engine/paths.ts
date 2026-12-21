import fs from "fs";
import os from "os";
import path from "path";
import { isSourceInstall } from "./install-method.js";

/**
 * Prism path resolution.
 *
 * When running from a source checkout (e.g. `bun cli/index.ts`), the active
 * project directory is derived from the entry script so the wrapper can be a
 * symlink anywhere on PATH and the engine still finds the repo's `.env`,
 * `prism.db`, and logs.
 *
 * When running as a compiled binary, config and data are kept under the user's
 * home directory so the binary can be invoked from anywhere.
 */

let entryScriptOverride: string | undefined;

export function setPrismEntryScriptOverride(entry: string | undefined): void {
  entryScriptOverride = entry;
}

function resolveEntryScript(): string {
  if (entryScriptOverride !== undefined) return entryScriptOverride;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const bun = (globalThis as { Bun?: { readonly main?: string } }).Bun;
  if (bun !== undefined && bun.main) {
    return bun.main;
  }
  return process.argv[1] ?? "";
}

function tryRealpath(candidate: string): string | null {
  try {
    return path.resolve(fs.realpathSync(candidate));
  } catch {
    return null;
  }
}

/**
 * Real entry path, or null when neither Bun.main nor argv[1] resolves.
 * Compiled binaries report Bun.main inside the $bunfs virtual fs
 * ("/$bunfs/root/prism"), which does not lstat — realpathSync throws
 * ENOENT there (hit by the compiled-binaries CI smoke after the CLI
 * bundle code-split changed the embedded entry name). argv[1] is the
 * real exe path on disk; a compiled binary is never a source install,
 * so the caller falls back to cwd/home resolution when both fail.
 */
function resolveRealEntry(): string | null {
  const entry = resolveEntryScript();
  if (!entry) return null;
  const direct = tryRealpath(entry);
  if (direct !== null) return direct;
  const argvEntry = process.argv[1] ?? "";
  return argvEntry && argvEntry !== entry ? tryRealpath(argvEntry) : null;
}

/** Source-tree root for a resolved entry path, or null when the entry is
 *  not inside a Prism source checkout (bundled/compiled installs). */
function sourceInstallRootForEntry(realEntry: string): string | null {
  const entryDir = path.dirname(realEntry);
  const entryDirName = path.basename(entryDir);
  const parentDir = path.dirname(entryDir);

  // Explicitly support the two known entry layouts so we don't rely on a
  // blind two-level dirname assumption that breaks for bundled installs.
  const entryFile = path.basename(realEntry);
  if (entryFile === "index.ts" && entryDirName === "cli") {
    return parentDir;
  }
  if (entryFile === "index.mjs" && entryDirName === "cli" && path.basename(parentDir) === "dist") {
    return path.dirname(parentDir);
  }

  // Fallback: walk up from the entry script looking for a Prism source tree.
  let dir = entryDir;
  while (dir !== path.dirname(dir)) {
    if (isSourceInstall(dir)) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  return null;
}

function resolveProjectRoot(): string {
  // The wrapper sets this so bundled/source installs resolve consistently
  // regardless of how the binary was invoked or where the caller's CWD is.
  if (process.env.PRISM_INSTALL_DIR) {
    return path.resolve(process.env.PRISM_INSTALL_DIR);
  }
  const realEntry = resolveRealEntry();
  if (realEntry === null) return process.cwd();
  return sourceInstallRootForEntry(realEntry) ?? process.cwd();
}

function isRunningFromSource(): boolean {
  return isSourceInstall(resolveProjectRoot());
}

function hasProjectEnv(): boolean {
  return fs.existsSync(path.join(resolveProjectRoot(), ".env"));
}

function getDefaultConfigDir(): string {
  return process.env.PRISM_CONFIG_DIR ?? path.join(os.homedir(), ".config", "prism");
}

function getDefaultDataDir(): string {
  return process.env.PRISM_DATA_DIR ?? path.join(os.homedir(), ".local", "share", "prism");
}

export function getPrismConfigDir(): string {
  // An explicitly exported profile dir always wins over the source pin:
  // multi-profile (multi-wallet) runs from a checkout depend on it.
  if (!process.env.PRISM_CONFIG_DIR && isRunningFromSource() && hasProjectEnv()) {
    return resolveProjectRoot();
  }
  return getDefaultConfigDir();
}

export function getPrismUserConfigDir(): string {
  return getDefaultConfigDir();
}

export function getPrismDataDir(): string {
  if (!process.env.PRISM_DATA_DIR && isRunningFromSource() && hasProjectEnv()) {
    return resolveProjectRoot();
  }
  return getDefaultDataDir();
}

export function getPrismEnvPath(): string {
  return path.join(getPrismConfigDir(), ".env");
}

export function getPrismDbPath(): string {
  if (process.env.SQLITE_DB_PATH) return process.env.SQLITE_DB_PATH;
  return path.join(getPrismDataDir(), "prism.db");
}

export function getPrismLogsDir(): string {
  // AX-PERF: explicit override (tests redirect logs to a tmp dir instead of
  // appending test fixtures to the live audit trail / paying live-path IO).
  if (process.env.PRISM_LOGS_DIR) return path.resolve(process.env.PRISM_LOGS_DIR);
  return path.join(getPrismDataDir(), "logs");
}

export function getPrismLogsPath(): string {
  return path.join(getPrismLogsDir(), "audit-trail.jsonl");
}

export function ensurePrismConfigDir(): void {
  fs.mkdirSync(getPrismConfigDir(), { recursive: true, mode: 0o700 });
}

/** Built-in Prism Cloud API base URL (alerts/feedback/engine status/installs). */
const DEFAULT_PRISM_API_BASE_URL = "https://prism-api.irfndi.workers.dev";

/**
 * Prism Cloud API base URL, config-first. A DEFINED config value wins even
 * when empty (loadConfig resolution already folded env/.env in, so "" means
 * "unset" -> built-in default); an UNDEFINED field (hand-built config
 * fixtures, CLI paths without a config layer) falls back to process.env.
 */
export function resolvePrismApiBaseUrl(configured?: string): string {
  if (configured !== undefined) {
    const trimmed = configured.trim();
    return trimmed.length > 0 ? trimmed : DEFAULT_PRISM_API_BASE_URL;
  }
  const fromEnv = process.env.PRISM_API_URL?.trim() ?? "";
  return fromEnv.length > 0 ? fromEnv : DEFAULT_PRISM_API_BASE_URL;
}

/**
 * Prism credentials file, config-first: a non-empty configured value wins,
 * then PRISM_CREDENTIALS_FILE in process env, then the default
 * `<config-dir>/credentials.json`. All three Prism authorizations (alerts,
 * feedback, engine status) and the CLI credential store resolve through
 * this one helper so a configured location is never silently ignored.
 */
export function resolvePrismCredentialsFile(configured?: string): string {
  const fromConfig = configured?.trim() ?? "";
  if (fromConfig.length > 0) return fromConfig;
  const fromEnv = process.env.PRISM_CREDENTIALS_FILE?.trim() ?? "";
  if (fromEnv.length > 0) return fromEnv;
  return path.join(getPrismUserConfigDir(), "credentials.json");
}
