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

function homeDir(): string {
  return process.env.HOME ?? os.homedir();
}

function defaultLegacyDataDir(): string {
  return path.join(homeDir(), ".local", "share", "prism");
}

function profileDataBasenameFor(configDir: string): string {
  const base = path.basename(path.resolve(configDir));
  if (base === "prism" || base.startsWith("prism-")) return base;
  return `prism-${base}`;
}

/**
 * Paired data dir derived from a profile config dir basename
 * (`docs/config-layers.md` §6.7):
 * `~/.config/prism-<name>` -> `~/.local/share/prism-<name>`,
 * `~/.config/prism` -> `~/.local/share/prism`, a non-standard basename
 * `<basename>` -> `~/.local/share/prism-<basename>`.
 */
export function pairedDataDirForConfigDir(configDir: string): string {
  return path.join(homeDir(), ".local", "share", profileDataBasenameFor(configDir));
}

export function pairedDbPathForConfigDir(configDir: string): string {
  return path.join(pairedDataDirForConfigDir(configDir), "prism.db");
}

function resolveDataDirForEnv(
  env: Readonly<Record<string, string | undefined>>,
  sourcePin: () => string | null,
): string {
  if (env.PRISM_DATA_DIR) return env.PRISM_DATA_DIR;
  if (!env.PRISM_CONFIG_DIR) {
    const pinned = sourcePin();
    if (pinned !== null) return pinned;
    return path.join(homeDir(), ".local", "share", "prism");
  }
  const paired = pairedDataDirForConfigDir(env.PRISM_CONFIG_DIR);
  const legacy = defaultLegacyDataDir();
  if (paired === legacy) return legacy;
  // Already-paired profile dir wins.
  if (fs.existsSync(paired)) return paired;
  // No silent data move for existing boxes: if the legacy shared data dir
  // already exists, keep opening whichever DB the current env resolves to
  // (doctor warns with the one-line fix instead of pointing at an empty DB).
  if (fs.existsSync(legacy)) return legacy;
  return paired;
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
  return resolveDataDirForEnv(process.env, () =>
    isRunningFromSource() && hasProjectEnv() ? resolveProjectRoot() : null,
  );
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

/**
 * Prism Cloud API base URL, config-first. Empty string means Prism Cloud is
 * not configured (local-first: optional cloud calls no-op without an explicit
 * operator URL). A DEFINED config value wins even when empty (loadConfig
 * resolution already folded env/.env in, so "" means "unset"); an UNDEFINED
 * field (hand-built config fixtures, CLI paths without a config layer) falls
 * back to process.env.
 */
export function resolvePrismApiBaseUrl(configured?: string): string {
  if (configured !== undefined) return configured.trim();
  return process.env.PRISM_API_URL?.trim() ?? "";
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

function isPathInside(child: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

interface SimulatedPaths {
  readonly configDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
}

function resolvePathsForEnv(
  env: Readonly<Record<string, string | undefined>>,
  currentConfigDir: string,
  sourcePin: () => string | null,
): SimulatedPaths {
  const configDir = env.PRISM_CONFIG_DIR ?? currentConfigDir;
  const dataDir = resolveDataDirForEnv(env, sourcePin);
  const dbPath = env.SQLITE_DB_PATH || path.join(dataDir, "prism.db");
  return { configDir, dataDir, dbPath };
}

function siblingProfileConfigDirs(configDir: string): string[] {
  const parent = path.dirname(configDir);
  const dirs = new Set<string>();
  const defaultConfig = path.join(homeDir(), ".config", "prism");
  dirs.add(path.resolve(configDir));
  dirs.add(path.resolve(defaultConfig));
  try {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("prism")) continue;
      dirs.add(path.resolve(parent, entry.name));
    }
  } catch {
    // best-effort sibling scan only
  }
  return [...dirs];
}

export interface ProfileDirPairing {
  readonly configDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly pairedDataDir: string;
  readonly pairedDbPath: string;
  readonly explicitDataDir: boolean;
  readonly explicitDbPath: boolean;
  readonly profile: boolean;
  readonly mismatch: string | null;
  readonly collision: string | null;
  readonly fix: string | null;
}

/**
 * Inspect config-dir/data-dir pairing + DB collisions for `prism doctor`.
 * Advisory only: never moves data. A mismatch/collision yields a one-line fix.
 */
// oxlint-disable-next-line complexity -- pairing/collision diagnostics over env + filesystem probes.
export function inspectProfileDirPairing(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ProfileDirPairing {
  const sourcePin = () => (isRunningFromSource() && hasProjectEnv() ? resolveProjectRoot() : null);
  const configDir = env.PRISM_CONFIG_DIR ?? getPrismConfigDir();
  const current = resolvePathsForEnv(env, configDir, sourcePin);
  const pairedDataDir = pairedDataDirForConfigDir(configDir);
  const pairedDbPath = pairedDbPathForConfigDir(configDir);
  const explicitDataDir = (env.PRISM_DATA_DIR ?? "").trim() !== "";
  const explicitDbPath = (env.SQLITE_DB_PATH ?? "").trim() !== "";
  const base = path.basename(path.resolve(configDir));
  const profile =
    env.PRISM_CONFIG_DIR !== undefined && (base === "prism" || base.startsWith("prism-"));

  const fixParts = [`PRISM_DATA_DIR=${pairedDataDir}`, `SQLITE_DB_PATH=${pairedDbPath}`];

  let mismatch: string | null = null;
  let fix: string | null = null;
  if (!isPathInside(current.dbPath, current.dataDir)) {
    mismatch = `resolved DB path ${current.dbPath} is outside the profile data dir ${current.dataDir}`;
    fix = `export PRISM_DATA_DIR=${path.dirname(current.dbPath)}`;
  } else if (!explicitDataDir && path.resolve(current.dataDir) !== path.resolve(pairedDataDir)) {
    mismatch = `profile config dir ${configDir} is paired with ${pairedDataDir} but resolves data dir ${current.dataDir}`;
    fix = `export ${fixParts.join(" ")}`;
  }

  let collision: string | null = null;
  const siblings = siblingProfileConfigDirs(configDir);
  for (const sibling of siblings) {
    if (path.resolve(sibling) === path.resolve(configDir)) continue;
    const siblingPaths = resolvePathsForEnv(
      { ...env, PRISM_CONFIG_DIR: sibling, PRISM_DATA_DIR: undefined, SQLITE_DB_PATH: undefined },
      sibling,
      sourcePin,
    );
    if (path.resolve(siblingPaths.dbPath) === path.resolve(current.dbPath)) {
      collision = `config dir ${configDir} shares DB ${current.dbPath} with ${sibling}`;
      fix = fix ?? `export ${fixParts.join(" ")}`;
      break;
    }
  }

  return {
    configDir,
    dataDir: current.dataDir,
    dbPath: current.dbPath,
    pairedDataDir,
    pairedDbPath,
    explicitDataDir,
    explicitDbPath,
    profile,
    mismatch,
    collision,
    fix,
  };
}

/**
 * Refuse to create/start a new `prism-<name>` profile whose DB would collide
 * with the default profile (setup / profile creation guard).
 */
// oxlint-disable-next-line complexity -- profile-name + standard-root + explicit-override guards.
export function profileDbCollisionError(
  configDir: string = getPrismConfigDir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const base = path.basename(path.resolve(configDir));
  if (!base.startsWith("prism-")) return null;
  const underStandardConfigRoot = isPathInside(configDir, path.join(homeDir(), ".config"));
  if (!underStandardConfigRoot && env.PRISM_CONFIG_DIR !== configDir) return null;
  if ((env.PRISM_DATA_DIR ?? "").trim() !== "" || (env.SQLITE_DB_PATH ?? "").trim() !== "") {
    return null;
  }
  const sourcePin = () => null;
  const current = resolvePathsForEnv(
    { ...env, PRISM_CONFIG_DIR: configDir, PRISM_DATA_DIR: undefined, SQLITE_DB_PATH: undefined },
    configDir,
    sourcePin,
  );
  const defaultConfig = path.join(homeDir(), ".config", "prism");
  const defaultPaths = resolvePathsForEnv(
    { ...env, PRISM_CONFIG_DIR: undefined, PRISM_DATA_DIR: undefined, SQLITE_DB_PATH: undefined },
    defaultConfig,
    sourcePin,
  );
  if (path.resolve(current.dbPath) === path.resolve(defaultPaths.dbPath)) {
    return (
      `Profile ${configDir} would share DB ${current.dbPath} with the default profile. ` +
      `Set PRISM_DATA_DIR=${pairedDataDirForConfigDir(configDir)} ` +
      `SQLITE_DB_PATH=${pairedDbPathForConfigDir(configDir)} (or run prism config migrate).`
    );
  }
  return null;
}
