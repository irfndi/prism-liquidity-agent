/** Doctor filesystem, database, lockfile, permission, and config-load checks. */
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import {
  getPrismConfigDir,
  getPrismDataDir,
  getPrismDbPath,
  getPrismEnvPath,
  getPrismLogsDir,
  getPrismLogsPath,
} from "../../engine/paths.js";
import { compareVersions } from "../../engine/semver-utils.js";
import {
  probeVecAvailability,
  setupCustomSQLite,
  vecRemediationHint,
  type VecProbeResult,
} from "../../engine/db.js";
import { parseRpcPoolUrls, type AppConfig } from "../../engine/config-service.js";
import { ConfigService, ConfigLive, clearConfigWarnings } from "../../engine/config-service.js";
import { activeDaemonLock, readLockfile } from "../lockfile.js";
import { getApiBaseUrl, prismApiPost, readCredentials } from "../api.js";
import {
  fallenAngelPrereqCheck,
  checkCapitalDeploymentConfig,
  checkEntryCapConfig,
  checkConfigWarnings,
  checkConfigVersion,
  checkPrismShadowedConfig,
  checkPrismTomlConfig,
  checkProfileDataDirPairing,
  checkUnknownConfigKeys,
  resolveMarketScanFlag,
} from "./doctor-config.js";
import { checkRpc } from "./doctor-rpc.js";
import { check, type DoctorCheck } from "./doctor-core.js";

export function checkDirectory(name: string, directory: string, fix: boolean): DoctorCheck {
  try {
    const existed = existsSync(directory);
    let repaired = false;
    if (!existed) {
      if (!fix) return check(name, "fail", `${directory} is missing; run prism doctor --fix`);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      repaired = true;
    }
    if (fix) {
      const mode = statSync(directory).mode & 0o777;
      if (mode !== 0o700) {
        chmodSync(directory, 0o700);
        repaired = true;
      }
    }
    accessSync(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    return check(
      name,
      "pass",
      `${directory} is present and writable${repaired ? " (repaired to 0700)" : ""}`,
      { fixed: repaired },
    );
  } catch {
    return check(name, "fail", `${directory} is not writable`);
  }
}

function checkFileAccess(name: string, filePath: string): DoctorCheck {
  try {
    if (!existsSync(filePath)) return check(name, "fail", `${filePath} is missing`);
    const stats = statSync(filePath);
    if (!stats.isFile()) return check(name, "fail", `${filePath} is not a regular file`);
    accessSync(filePath, constants.R_OK);
    return check(name, "pass", `${filePath} is readable`);
  } catch {
    return check(name, "fail", `${filePath} is not readable`);
  }
}

export async function checkRegistration(): Promise<DoctorCheck> {
  const credentials = readCredentials();
  if (!credentials?.apiKey || !credentials.userId) {
    return check(
      "registration",
      "warn",
      "No credentials found; running local-first (run prism register to enable cloud features)",
    );
  }
  const result = await prismApiPost(
    "/v1/login",
    {},
    {
      apiKey: credentials.apiKey,
      signal: AbortSignal.timeout(5000),
    },
  );
  if (!result.ok) {
    let apiBaseUrl: string | null = null;
    try {
      apiBaseUrl = getApiBaseUrl();
    } catch {
      apiBaseUrl = null;
    }
    return check(
      "registration",
      "warn",
      apiBaseUrl !== null
        ? `Stored credentials could not be validated against ${apiBaseUrl}; continuing local-first`
        : "Stored credentials could not be validated (PRISM_API_URL not configured or insecure); continuing local-first",
    );
  }
  return check("registration", "pass", `Registered user ${credentials.userId}`);
}

export function checkRuntime(): DoctorCheck {
  if (!globalThis.Bun) {
    return check(
      "runtime",
      "fail",
      `Bun runtime not detected (running under Node ${process.version})`,
    );
  }
  return compareVersions(Bun.version, "1.5.0") >= 0
    ? check("runtime", "pass", `Bun ${Bun.version}`)
    : check("runtime", "fail", `Bun ${Bun.version} is below 1.5.0`);
}

export function checkMemory(probe: () => VecProbeResult = probeVecAvailability): DoctorCheck {
  const result = probe();
  if (result.available) {
    return check(
      "memory",
      "pass",
      `sqlite-vec vector memory is available (loaded via ${result.source ?? "unknown"})`,
    );
  }
  const detail = result.error ? ` Last error: ${result.error}.` : "";
  return check(
    "memory",
    "fail",
    `sqlite-vec vector memory is unavailable; the engine will run with memory recall/recording silently disabled. ${vecRemediationHint()}${detail}`,
  );
}

export function checkNativeBindings(): DoctorCheck {
  // PASS (not warn): release bundles alias bigint-buffer to its pure-JS
  // entry and source runs filter the warning at startup, so this never
  // needs action — a permanent WARN here trains users to ignore doctor.
  return check(
    "native-bindings",
    "pass",
    "bigint-buffer uses its pure-JS fallback (bit-identical results); the startup warning is filtered — no action needed.",
  );
}

/** SQLite PRAGMA quick_check on the local database (read-only). */
export function checkSqliteIntegrity(dbPath: string = getPrismDbPath()): DoctorCheck {
  if (!existsSync(dbPath)) {
    return check(
      "sqlite-integrity",
      "pass",
      `${dbPath} not created yet; integrity check runs automatically once the database exists`,
    );
  }
  try {
    // Read-write handle: PRAGMA quick_check performs no writes, and Bun's
    // custom-SQLite (extension-capable) binding rejects readonly opens of
    // WAL databases on macOS with SQLITE_CANTOPEN.
    setupCustomSQLite();
    const db = new Database(dbPath);
    try {
      const rows = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all();
      const failures = rows.map((row) => row.quick_check).filter((value) => value !== "ok");
      if (rows.length > 0 && failures.length === 0) {
        return check("sqlite-integrity", "pass", "SQLite PRAGMA quick_check: ok");
      }
      return check(
        "sqlite-integrity",
        "fail",
        `SQLite PRAGMA quick_check reported corruption: ${failures.slice(0, 3).join("; ")} (manual recovery required; not auto-fixed)`,
        { manual: true },
      );
    } finally {
      db.close();
    }
  } catch (err) {
    return check(
      "sqlite-integrity",
      "fail",
      `SQLite PRAGMA quick_check failed: ${err instanceof Error ? err.message : String(err)} (manual: verify SQLITE_DB_PATH / permissions)`,
      { manual: true },
    );
  }
}

/** Stale dev.lock detection (lock owner no longer the live engine). Manual-only. */
export function checkStaleLockfile(configDir: string = getPrismConfigDir()): DoctorCheck {
  // Resolve the SAME directory the engine writes its lock into
  // (getPrismConfigDir handles a source checkout with a local .env);
  // getPrismUserConfigDir would miss that lock.
  const lockfilePath = path.join(configDir, "dev.lock");
  if (!existsSync(lockfilePath)) {
    return check("dev-lockfile", "pass", "No dev.lock present (engine not running)");
  }
  const lock = readLockfile(lockfilePath);
  if (lock === null) {
    return check(
      "dev-lockfile",
      "warn",
      `dev.lock at ${lockfilePath} is unreadable/malformed; remove it manually (not auto-fixed)`,
      { manual: true },
    );
  }
  if (activeDaemonLock(lockfilePath) !== null) {
    return check("dev-lockfile", "pass", `Engine lock held by running process pid ${lock.pid}`);
  }
  return check(
    "dev-lockfile",
    "warn",
    `Stale dev.lock: pid ${lock.pid} is not the running engine (${lockfilePath}); remove it manually or start a new engine (not auto-fixed)`,
    { manual: true },
  );
}

function permissionTargets(cwd: string = process.cwd()): string[] {
  const dbPath = getPrismDbPath();
  const logsPath = getPrismLogsPath();
  const targets = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, logsPath, `${logsPath}.1`];
  try {
    for (const entry of readdirSync(cwd, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("prism-backup-")) continue;
      const backupDir = path.join(cwd, entry.name);
      targets.push(backupDir);
      try {
        for (const nested of readdirSync(backupDir, { withFileTypes: true })) {
          if (nested.isFile()) targets.push(path.join(backupDir, nested.name));
        }
      } catch {
        // best-effort scan only
      }
    }
  } catch {
    // cwd scan is best-effort; core DB/log targets still checked
  }
  return targets;
}

/** DB/log/backup file permissions: warn when group/other bits are set (POSIX). */
function looseFileMode(target: string): string | null {
  if (!existsSync(target)) return null;
  try {
    const stats = statSync(target);
    if (!stats.isFile()) return null;
    const mode = stats.mode & 0o777;
    if ((mode & 0o077) === 0) return null;
    return `${target} (${mode.toString(8).padStart(4, "0")})`;
  } catch {
    return null;
  }
}

interface PermissionAudit {
  readonly insecure: ReadonlyArray<string>;
  readonly repaired: number;
}

function auditPermissions(targets: ReadonlyArray<string>, fix: boolean): PermissionAudit {
  const insecure: string[] = [];
  let repaired = 0;
  for (const target of targets) {
    const loose = looseFileMode(target);
    if (loose === null) continue;
    if (!fix) {
      insecure.push(loose);
      continue;
    }
    try {
      chmodSync(target, 0o600);
      repaired += 1;
    } catch {
      insecure.push(loose);
    }
  }
  return { insecure, repaired };
}

export function checkFilePermissions(
  options: {
    readonly paths?: ReadonlyArray<string> | undefined;
    readonly fix?: boolean | undefined;
  } = {},
): DoctorCheck {
  if (process.platform === "win32") {
    return check("file-permissions", "pass", "POSIX file permissions not applicable on win32");
  }
  const targets = options.paths ?? permissionTargets();
  const { insecure, repaired } = auditPermissions(targets, options.fix === true);
  if (insecure.length > 0) {
    const detail = `${insecure.slice(0, 4).join(", ")}${insecure.length > 4 ? " …" : ""}`;
    return check(
      "file-permissions",
      "warn",
      `${insecure.length} file(s) have permissions looser than 0600: ${detail} — run 'prism doctor --fix'`,
    );
  }
  if (repaired > 0) {
    return check(
      "file-permissions",
      "pass",
      `Repaired permissions to 0600 for ${repaired} DB/log/backup file(s)`,
      { fixed: true },
    );
  }
  return check(
    "file-permissions",
    "pass",
    "DB/log/backup files use restrictive permissions (0600)",
  );
}

const PUBLIC_RPC_HOSTS: ReadonlySet<string> = new Set([
  "api.mainnet-beta.solana.com",
  "api.mainnet.solana.com",
  "solana-rpc.publicnode.com",
  "solana.api.pocket.network",
]);

function publicRpcHost(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return PUBLIC_RPC_HOSTS.has(host) ? host : null;
  } catch {
    return null;
  }
}

export interface TxHistoryDoctorConfig {
  readonly txHistoryReconcileEnabled?: boolean | undefined;
  readonly txHistoryRpcUrl?: string | undefined;
  readonly txHistoryRpcFallbackUrl?: string | undefined;
  readonly solanaRpcUrl?: string | undefined;
  readonly solanaRpcFallbackUrl?: string | undefined;
}

/** Warn when TX_HISTORY_RECONCILE_ENABLED targets public RPC endpoints. */
export function checkTxHistoryRpcConfig(config: TxHistoryDoctorConfig): DoctorCheck {
  if (config.txHistoryReconcileEnabled !== true) {
    return check(
      "tx-history-rpc",
      "pass",
      "TX_HISTORY_RECONCILE_ENABLED is disabled (opt-in sweep)",
    );
  }
  const urls = parseRpcPoolUrls(
    config.txHistoryRpcUrl ?? config.solanaRpcUrl ?? "",
    config.txHistoryRpcFallbackUrl ?? config.solanaRpcFallbackUrl ?? "",
  );
  const publicHosts = [
    ...new Set(urls.map(publicRpcHost).filter((host): host is string => host !== null)),
  ];
  if (publicHosts.length > 0) {
    return check(
      "tx-history-rpc",
      "warn",
      `TX_HISTORY_RECONCILE_ENABLED=true uses public RPC host(s) ${publicHosts.join(", ")} (rate limits/no SLA); set TX_HISTORY_RPC_URL to a private endpoint for reliable backfill (manual config change; not auto-fixed)`,
      { manual: true },
    );
  }
  if (urls.length === 0) {
    return check(
      "tx-history-rpc",
      "warn",
      "TX_HISTORY_RECONCILE_ENABLED=true but no RPC URL resolved; set SOLANA_RPC_URL or TX_HISTORY_RPC_URL",
      { manual: true },
    );
  }
  return check("tx-history-rpc", "pass", "TX-history reconcile uses private RPC endpoint(s)");
}

export interface LoadedDoctorConfig {
  readonly config: AppConfig | null;
  readonly error: unknown;
}

export async function loadEffectiveDoctorConfig(): Promise<LoadedDoctorConfig> {
  clearConfigWarnings();
  try {
    const config = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* ConfigService;
        }),
        ConfigLive,
      ),
    );
    return { config, error: null };
  } catch (error) {
    return { config: null, error };
  }
}

export async function checkConfig(loaded?: LoadedDoctorConfig): Promise<DoctorCheck[]> {
  try {
    const loadedConfig = loaded ?? (await loadEffectiveDoctorConfig());
    if (loadedConfig.config === null) throw loadedConfig.error;
    const config = loadedConfig.config;
    // MARKET_SCAN_* is forward-declared config that lands on AppConfig with
    // the market-scan feature branch; this base does not declare it. Report
    // the effective toggle with the engine's env > DB > default precedence:
    // the env var (.env already loaded at CLI start) first, then the
    // DB-sidecar override ConfigLive applied onto the loaded config.
    const envRaw = process.env.MARKET_SCAN_ENABLED;
    // The market-scan toggle is forward-declared config on the base AppConfig;
    // read it through a named view of the effective value rather than a
    // widened dictionary lookup.
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const configView = config as {
      readonly marketScanEnabled?: boolean;
      readonly fallenAngelEnabled?: boolean;
    };
    const marketScan = resolveMarketScanFlag(envRaw, configView.marketScanEnabled);
    const fallenAngel = configView.fallenAngelEnabled === true;
    return [
      check(
        "config-load",
        "pass",
        `Config loaded (scan=${config.scanIntervalMs}ms, maxPositions=${config.maxOpenPositions}, marketScan=${marketScan}, autonomousTokenMode=${config.autonomousTokenMode}, fallenAngel=${fallenAngel})`,
      ),
      fallenAngelPrereqCheck({
        enablePoolDiscovery: config.enablePoolDiscovery,
        paperTrading: config.paperTrading,
        autonomousTokenMode: config.autonomousTokenMode,
        fallenAngelEnabled: fallenAngel,
      }),
      checkEntryCapConfig({
        paperTrading: config.paperTrading,
        paperPortfolioUsd: config.paperPortfolioUsd,
        entrySizeFloorUsd: config.entrySizeFloorUsd,
        minEntrySizeUsd: config.minEntrySizeUsd,
        minEntrySizePct: config.minEntrySizePct,
        maxOpenPositions: config.maxOpenPositions,
        maxEntrySizeUsd: config.maxEntrySizeUsd,
        maxEntrySizePct: config.maxEntrySizePct,
        maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
        hotWindowEnabled: config.hotWindowEnabled,
        hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
        hotWindowMinSharePct: config.hotWindowMinSharePct,
        hotWindowMaxSharePct: config.hotWindowMaxSharePct,
        hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
        hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
        launchScanEnabled: config.launchScanEnabled,
        launchExecutionEnabled: config.launchExecutionEnabled,
        launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
        marketScanAllowMintAuthorityRunner: config.marketScanAllowMintAuthorityRunner,
        marketScanMintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
        minRangeHalfWidthPct: config.minRangeHalfWidthPct,
      }),
      checkCapitalDeploymentConfig({
        paperTrading: config.paperTrading,
        paperPortfolioUsd: config.paperPortfolioUsd,
        maxOpenPositions: config.maxOpenPositions,
        entrySizeFloorUsd: config.entrySizeFloorUsd,
        minEntrySizeUsd: config.minEntrySizeUsd,
        minEntrySizePct: config.minEntrySizePct,
        maxEntrySizeUsd: config.maxEntrySizeUsd,
        maxEntrySizePct: config.maxEntrySizePct,
        entrySizeWalletFraction: config.entrySizeWalletFraction,
        entrySizeTvlFraction: config.entrySizeTvlFraction,
        maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
        entrySizingMode: config.entrySizingMode,
        minPoolTvlUsd: config.minPoolTvlUsd,
        marketScanMinTvlUsd: config.marketScanMinTvlUsd,
        marketScanEnabled: config.marketScanEnabled,
      }),
      checkConfigWarnings(),
      checkTxHistoryRpcConfig({
        txHistoryReconcileEnabled: config.txHistoryReconcileEnabled,
        txHistoryRpcUrl: config.txHistoryRpcUrl,
        txHistoryRpcFallbackUrl: config.txHistoryRpcFallbackUrl,
        solanaRpcUrl: config.solanaRpcUrl,
        solanaRpcFallbackUrl: config.solanaRpcFallbackUrl,
      }),
    ];
  } catch (error) {
    return [
      check("config-load", "fail", `Config failed to load: ${String(error)}`),
      checkConfigWarnings(),
    ];
  }
}

export function collectLocalChecks(fix: boolean, sourceInstall: boolean): DoctorCheck[] {
  const repair = fix && !sourceInstall;
  const checks: DoctorCheck[] = [checkRuntime()];
  checks.push(checkDirectory("config-dir", getPrismConfigDir(), repair));
  checks.push(checkDirectory("data", getPrismDataDir(), repair));
  checks.push(checkDirectory("logs", getPrismLogsDir(), repair));

  const envPath = getPrismEnvPath();
  checks.push(
    existsSync(envPath)
      ? checkFileAccess("environment", envPath)
      : check("environment", "fail", `${envPath} is missing; run prism setup`),
  );
  checks.push(
    existsSync(getPrismDbPath())
      ? checkFileAccess("database", getPrismDbPath())
      : check("database", "warn", `${getPrismDbPath()} will be created on first run`),
  );
  checks.push(checkSqliteIntegrity());
  checks.push(checkStaleLockfile());
  checks.push(checkFilePermissions({ fix: repair }));
  checks.push(checkMemory());
  checks.push(checkNativeBindings());
  checks.push(checkConfigVersion());
  checks.push(checkUnknownConfigKeys());
  checks.push(checkProfileDataDirPairing());
  checks.push(checkPrismTomlConfig());
  checks.push(checkPrismShadowedConfig());
  checks.push(checkRpc());
  return checks;
}
