/**
 * Read-only rollback preflight before canary promotion (#499 / #555 §1).
 *
 * Verifies that a clean rollback is possible BEFORE promoting a canary:
 *   - the backup archive exists, parses, covers the target DB, and every
 *     artifact matches the manifest (size, SHA-256, quick_check, integrity,
 *     row counts, required tables, schema version)
 *   - the live database passes integrity + required-table checks
 *   - schema migration compatibility: backup schema <= live schema and both
 *     are readable by the current binary (`MAX_SUPPORTED_DB_MIGRATION_VERSION`)
 *   - binary compatibility (valid semver, executable, not newer than current)
 *   - bundle compatibility when a bundle is supplied (exists, size, SHA-256
 *     against `--bundle-sha256` or a sibling `.sha256` file)
 *   - config compatibility when a config is supplied (parses, known keys,
 *     valid values, version not newer than the binary, paper-only lane guard)
 *   - no destructive step: the preflight itself opens every SQLite file
 *     read-only and never writes, moves, or deletes anything.
 *
 * Every fact is collected read-only; the pure evaluator decides pass/fail.
 */

import { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readBackupManifest, sha256File } from "./backup.js";
import { CURRENT_CONFIG_VERSION, detectConfigVersion, parseConfigBoolean } from "./config/parse.js";
import { KNOWN_CONFIG_KEYS } from "./config/fields.js";
import { numericLimitViolation } from "./config/limits.js";
import { attachVecExtension, setupCustomSQLite } from "./db.js";
import {
  findRetiredConfigTomlKeys,
  findUnknownConfigTomlKeys,
  isEnvOnlyConfigTomlKey,
  parseConfigTomlText,
} from "./config-toml.js";
import { findDbConfigSpec, parseDbConfigValue } from "./db-config.js";
import { MAX_SUPPORTED_DB_MIGRATION_VERSION } from "./harness-contracts.js";
import { compareVersions, isValidVersion } from "./semver-utils.js";

const REQUIRED_ROLLBACK_TABLES = ["positions", "position_events"] as const;
const PAPER_ONLY_PROFILE_KEYS = [
  "SOL_BID_RESEARCH_ENABLED",
  "SUPPORT_RANGE_ENABLED",
  "HEDGE_SHADOW_ENABLED",
] as const;

export interface RollbackPreflightOptions {
  readonly backupDir: string;
  readonly targetDbPath: string;
  readonly configPath: string | null;
  readonly binaryPath: string | null;
  readonly binaryVersion: string | null;
  readonly bundlePath: string | null;
  readonly expectedBundleSha256: string | null;
  readonly currentVersion: string;
  readonly nowMs: number;
}

interface RollbackBackupDatabaseFact {
  readonly artifact: string;
  readonly sourcePath: string;
  readonly matchesTarget: boolean;
  readonly artifactExists: boolean;
  readonly sizeMatches: boolean;
  readonly sha256Matches: boolean;
  readonly manifestQuickCheck: string;
  readonly integrityCheck: "ok" | "failed" | "missing";
  readonly schemaVersion: number | null;
  readonly manifestSchemaVersion: number | null;
  readonly schemaMatchesManifest: boolean;
  readonly userVersionConsistent: boolean;
  readonly tableCountsOk: boolean;
  readonly requiredTablesPresent: boolean;
}

interface RollbackBackupFact {
  readonly dir: string;
  readonly exists: boolean;
  readonly manifestReadable: boolean;
  readonly error: string | null;
  readonly createdAt: string | null;
  readonly prismVersion: string | null;
  readonly databaseCount: number;
  readonly databases: readonly RollbackBackupDatabaseFact[];
}

interface RollbackDatabaseFact {
  readonly path: string;
  readonly exists: boolean;
  readonly integrityCheck: "ok" | "failed" | "missing";
  readonly schemaVersion: number | null;
  readonly userVersion: number | null;
  readonly userVersionConsistent: boolean;
  readonly requiredTablesPresent: boolean;
  readonly missingTables: readonly string[];
}

interface RollbackBinaryFact {
  readonly provided: boolean;
  readonly path: string | null;
  readonly exists: boolean;
  readonly executable: boolean;
  readonly sizeBytes: number;
  readonly version: string | null;
  readonly versionValid: boolean;
  readonly notNewerThanCurrent: boolean;
  readonly currentVersion: string;
}

interface RollbackBundleFact {
  readonly provided: boolean;
  readonly path: string | null;
  readonly exists: boolean;
  readonly sizeBytes: number;
  readonly sha256: string | null;
  readonly expectedSha256: string | null;
  readonly sha256Matches: boolean;
}

interface RollbackConfigFact {
  readonly provided: boolean;
  readonly path: string | null;
  readonly exists: boolean;
  readonly parseOk: boolean;
  readonly parseError: string | null;
  readonly unknownKeys: readonly string[];
  readonly retiredKeys: readonly string[];
  readonly envOnlyKeys: readonly string[];
  readonly invalidValues: readonly string[];
  readonly detectedVersion: number | null;
  readonly currentVersion: number;
  readonly versionCompatible: boolean;
  readonly paperOnlyViolation: boolean;
  readonly prismTomlPath: string | null;
  readonly prismTomlExists: boolean;
}

/** First release that reads Tier 0 config v3 (`prism.toml`). */
const CONFIG_V3_MIN_BINARY_VERSION = "0.26.0";

export interface RollbackPreflightFacts {
  readonly generatedAt: string;
  readonly targetDbPath: string;
  readonly maxSupportedSchemaVersion: number;
  readonly backup: RollbackBackupFact;
  readonly liveDatabase: RollbackDatabaseFact;
  readonly binary: RollbackBinaryFact;
  readonly bundle: RollbackBundleFact;
  readonly config: RollbackConfigFact;
}

interface RollbackCheck {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface RollbackPreflightReport {
  readonly ok: boolean;
  readonly ready: boolean;
  readonly code: string | null;
  readonly generatedAt: string;
  readonly readOnly: true;
  readonly destructiveSteps: readonly string[];
  readonly targetDbPath: string;
  readonly maxSupportedSchemaVersion: number;
  readonly backup: RollbackBackupFact;
  readonly liveDatabase: RollbackDatabaseFact;
  readonly binary: RollbackBinaryFact;
  readonly bundle: RollbackBundleFact;
  readonly config: RollbackConfigFact;
  readonly checks: readonly RollbackCheck[];
  readonly failures: readonly string[];
}

interface SqliteInspection {
  readonly exists: boolean;
  readonly integrityCheck: "ok" | "failed" | "missing";
  readonly schemaVersion: number | null;
  readonly userVersion: number | null;
  readonly userVersionConsistent: boolean;
  readonly requiredTablesPresent: boolean;
  readonly missingTables: readonly string[];
  readonly tableCounts: Readonly<Record<string, number>>;
}

interface TableNameRow {
  readonly name: string;
}

interface SchemaVersionRow {
  readonly v: number | null;
}

interface UserVersionRow {
  readonly user_version: number | null;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) ? Number(value) : null;
}

function tableNames(db: Database): readonly string[] {
  // SAFETY: sqlite_master returns a TEXT name column.
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as readonly TableNameRow[];
  return rows
    .map((row) => row.name)
    .filter((name) => !name.startsWith("sqlite_") && name !== "_migrations");
}

interface RollbackTableCounts {
  readonly [table: string]: number;
}

function readTableCounts(db: Database, tables: readonly string[]): RollbackTableCounts {
  const counts: Record<string, number> = {};
  for (const table of tables) {
    try {
      // SAFETY: COUNT(*) returns one numeric row; table names come from sqlite_master.
      const row = db.query(`SELECT COUNT(*) AS n FROM "${table.replaceAll('"', '""')}"`).get() as {
        readonly n: number;
      } | null;
      counts[table] = Number(row?.n ?? 0);
    } catch {
      // Virtual tables whose module is unavailable are skipped rather than failing the preflight.
    }
  }
  return counts;
}

function runIntegrity(db: Database): "ok" | "failed" {
  try {
    // SAFETY: PRAGMA integrity_check returns rows whose first value is "ok" when healthy.
    const rows = db.query("PRAGMA integrity_check").all() as readonly Readonly<
      Record<string, string>
    >[];
    const messages = rows.map((row) => Object.values(row)[0] ?? "");
    return messages.length === 1 && messages[0] === "ok" ? "ok" : "failed";
  } catch {
    return "failed";
  }
}

function readSchemaVersion(db: Database): number | null {
  try {
    // SAFETY: MAX(version) returns one numeric-or-null row.
    const row = db
      .query("SELECT MAX(version) AS v FROM _migrations")
      .get() as SchemaVersionRow | null;
    return finiteOrNull(row?.v ?? null);
  } catch {
    return null;
  }
}

function readUserVersion(db: Database): number | null {
  try {
    // SAFETY: PRAGMA user_version returns one integer row.
    const row = db.query("PRAGMA user_version").get() as UserVersionRow | null;
    return finiteOrNull(row?.user_version ?? null);
  } catch {
    return null;
  }
}

function inspectSqlite(path: string): SqliteInspection {
  if (!existsSync(path)) {
    return {
      exists: false,
      integrityCheck: "missing",
      schemaVersion: null,
      userVersion: null,
      userVersionConsistent: false,
      requiredTablesPresent: false,
      missingTables: [...REQUIRED_ROLLBACK_TABLES],
      tableCounts: {},
    };
  }
  let db: Database;
  try {
    setupCustomSQLite();
    db = new Database(path, { readonly: true });
  } catch {
    return {
      exists: false,
      integrityCheck: "failed",
      schemaVersion: null,
      userVersion: null,
      userVersionConsistent: false,
      requiredTablesPresent: false,
      missingTables: [...REQUIRED_ROLLBACK_TABLES],
      tableCounts: {},
    };
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    attachVecExtension(db);
    const integrityCheck = runIntegrity(db);
    const schemaVersion = readSchemaVersion(db);
    const userVersion = readUserVersion(db);
    const names = tableNames(db);
    const present = new Set(names);
    const missingTables = REQUIRED_ROLLBACK_TABLES.filter((table) => !present.has(table));
    const userVersionConsistent =
      userVersion === null ||
      schemaVersion === null ||
      userVersion === 0 ||
      userVersion === schemaVersion;
    return {
      exists: true,
      integrityCheck,
      schemaVersion,
      userVersion,
      userVersionConsistent,
      requiredTablesPresent: missingTables.length === 0,
      missingTables,
      tableCounts: readTableCounts(db, names),
    };
  } finally {
    db.close();
  }
}

function tableCountsSatisfy(
  manifestCounts: Readonly<Record<string, number>>,
  actualCounts: Readonly<Record<string, number>>,
): boolean {
  for (const [table, expected] of Object.entries(manifestCounts)) {
    if (expected < 0) continue;
    const actual = actualCounts[table];
    if (actual === undefined || actual < expected) return false;
  }
  return true;
}

interface ManifestEntry {
  readonly sourcePath: string;
  readonly artifact: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly schemaVersion: number | null;
  readonly tableCounts: Readonly<Record<string, number>>;
  readonly quickCheck: string;
}

async function inspectBackupDatabase(
  backupDir: string,
  entry: ManifestEntry,
  targetDbPath: string,
): Promise<RollbackBackupDatabaseFact> {
  const artifactPath = resolve(backupDir, entry.artifact);
  const artifactExists = existsSync(artifactPath);
  let sizeMatches = false;
  let sha256Matches = false;
  if (artifactExists) {
    try {
      sizeMatches = statSync(artifactPath).size === entry.bytes;
      sha256Matches = (await sha256File(artifactPath)) === entry.sha256;
    } catch {
      sizeMatches = false;
      sha256Matches = false;
    }
  }
  const inspection = inspectSqlite(artifactPath);
  return {
    artifact: entry.artifact,
    sourcePath: entry.sourcePath,
    matchesTarget: resolve(entry.sourcePath) === resolve(targetDbPath),
    artifactExists,
    sizeMatches,
    sha256Matches,
    manifestQuickCheck: entry.quickCheck,
    integrityCheck: inspection.integrityCheck,
    schemaVersion: inspection.schemaVersion,
    manifestSchemaVersion: entry.schemaVersion,
    schemaMatchesManifest: inspection.schemaVersion === entry.schemaVersion,
    userVersionConsistent: inspection.userVersionConsistent,
    tableCountsOk: tableCountsSatisfy(entry.tableCounts, inspection.tableCounts),
    requiredTablesPresent: inspection.requiredTablesPresent,
  };
}

async function collectBackupFacts(
  backupDir: string,
  targetDbPath: string,
): Promise<RollbackBackupFact> {
  const base: RollbackBackupFact = {
    dir: backupDir,
    exists: existsSync(backupDir),
    manifestReadable: false,
    error: null,
    createdAt: null,
    prismVersion: null,
    databaseCount: 0,
    databases: [],
  };
  if (!base.exists) return { ...base, error: "backup directory not found" };
  let manifest: ReturnType<typeof readBackupManifest>;
  try {
    manifest = readBackupManifest(backupDir);
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : "manifest unreadable" };
  }
  const databases: RollbackBackupDatabaseFact[] = [];
  for (const entry of manifest.databases) {
    databases.push(await inspectBackupDatabase(backupDir, entry, targetDbPath));
  }
  return {
    ...base,
    manifestReadable: true,
    createdAt: manifest.createdAt,
    prismVersion: manifest.prismVersion,
    databaseCount: manifest.databases.length,
    databases,
  };
}

function collectLiveDatabaseFacts(targetDbPath: string): RollbackDatabaseFact {
  const inspection = inspectSqlite(targetDbPath);
  return {
    path: targetDbPath,
    exists: inspection.exists,
    integrityCheck: inspection.integrityCheck,
    schemaVersion: inspection.schemaVersion,
    userVersion: inspection.userVersion,
    userVersionConsistent: inspection.userVersionConsistent,
    requiredTablesPresent: inspection.requiredTablesPresent,
    missingTables: inspection.missingTables,
  };
}

interface StatFileFacts {
  readonly exists: boolean;
  readonly sizeBytes: number;
  readonly executable: boolean;
}

function statRegularFile(path: string): StatFileFacts {
  if (!existsSync(path)) return { exists: false, sizeBytes: 0, executable: false };
  try {
    const stat = statSync(path);
    return {
      exists: stat.isFile(),
      sizeBytes: stat.isFile() ? stat.size : 0,
      executable: stat.isFile() && (stat.mode & 0o111) !== 0,
    };
  } catch {
    return { exists: false, sizeBytes: 0, executable: false };
  }
}

function collectBinaryFacts(options: RollbackPreflightOptions): RollbackBinaryFact {
  const currentVersion = options.currentVersion;
  if (options.binaryPath === null) {
    const version = options.binaryVersion ?? currentVersion;
    const valid = isValidVersion(version);
    return {
      provided: false,
      path: null,
      exists: true,
      executable: true,
      sizeBytes: 0,
      version,
      versionValid: valid,
      notNewerThanCurrent: valid && compareVersions(version, currentVersion) <= 0,
      currentVersion,
    };
  }
  const stat = statRegularFile(options.binaryPath);
  const version = options.binaryVersion;
  const valid = version !== null && isValidVersion(version);
  return {
    provided: true,
    path: options.binaryPath,
    exists: stat.exists,
    executable: stat.executable,
    sizeBytes: stat.sizeBytes,
    version,
    versionValid: valid,
    notNewerThanCurrent: valid && version !== null && compareVersions(version, currentVersion) <= 0,
    currentVersion,
  };
}

function readSiblingChecksum(bundlePath: string): string | null {
  const checksumPath = `${bundlePath}.sha256`;
  if (!existsSync(checksumPath)) return null;
  try {
    const token = readFileSync(checksumPath, "utf8").trim().split(/\s+/)[0];
    return token !== undefined && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

async function collectBundleFacts(options: RollbackPreflightOptions): Promise<RollbackBundleFact> {
  if (options.bundlePath === null) {
    return {
      provided: false,
      path: null,
      exists: false,
      sizeBytes: 0,
      sha256: null,
      expectedSha256: null,
      sha256Matches: false,
    };
  }
  const stat = statRegularFile(options.bundlePath);
  const expected = options.expectedBundleSha256 ?? readSiblingChecksum(options.bundlePath);
  let sha256: string | null = null;
  if (stat.exists) {
    try {
      sha256 = await sha256File(options.bundlePath);
    } catch {
      sha256 = null;
    }
  }
  return {
    provided: true,
    path: options.bundlePath,
    exists: stat.exists,
    sizeBytes: stat.sizeBytes,
    sha256,
    expectedSha256: expected,
    sha256Matches:
      expected !== null && sha256 !== null && sha256.toLowerCase() === expected.toLowerCase(),
  };
}

const KNOWN_KEY_SET = new Set(KNOWN_CONFIG_KEYS);

function configInvalidValues(values: ReadonlyMap<string, string>): readonly string[] {
  const invalid: string[] = [];
  for (const [key, value] of values) {
    if (!KNOWN_KEY_SET.has(key)) continue;
    const spec = findDbConfigSpec(key);
    if (spec !== undefined) {
      const parsed = parseDbConfigValue(spec, value);
      if (parsed === null) {
        invalid.push(`${key}: invalid value`);
        continue;
      }
      if (spec.kind === "number" && Number(parsed) !== Number(value)) {
        invalid.push(`${key}: out of range`);
        continue;
      }
    }
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      const limitViolation = numericLimitViolation(key, numeric);
      if (limitViolation !== null) invalid.push(`${key}: ${limitViolation}`);
    }
  }
  return invalid;
}

function configPaperOnlyViolation(values: ReadonlyMap<string, string>): boolean {
  const isLive = parseConfigBoolean(values.get("PAPER_TRADING") ?? "") === false;
  if (!isLive) return false;
  return PAPER_ONLY_PROFILE_KEYS.some((key) => parseConfigBoolean(values.get(key) ?? "") === true);
}

function collectConfigFacts(configPath: string | null): RollbackConfigFact {
  const prismTomlPath = configPath === null ? null : join(dirname(configPath), "prism.toml");
  const prismTomlExists = prismTomlPath !== null && existsSync(prismTomlPath);
  if (configPath === null) {
    return {
      provided: false,
      path: null,
      exists: false,
      parseOk: false,
      parseError: null,
      unknownKeys: [],
      retiredKeys: [],
      envOnlyKeys: [],
      invalidValues: [],
      detectedVersion: null,
      currentVersion: CURRENT_CONFIG_VERSION,
      versionCompatible: true,
      paperOnlyViolation: false,
      prismTomlPath,
      prismTomlExists,
    };
  }
  if (!existsSync(configPath)) {
    return {
      provided: true,
      path: configPath,
      exists: false,
      parseOk: false,
      parseError: "config file not found",
      unknownKeys: [],
      retiredKeys: [],
      envOnlyKeys: [],
      invalidValues: [],
      detectedVersion: null,
      currentVersion: CURRENT_CONFIG_VERSION,
      versionCompatible: false,
      paperOnlyViolation: false,
      prismTomlPath,
      prismTomlExists,
    };
  }
  const text = readFileSync(configPath, "utf8");
  const parsed = parseConfigTomlText(text);
  const detectedVersion = detectConfigVersion({ tomlText: text });
  return {
    provided: true,
    path: configPath,
    exists: true,
    parseOk: parsed.parseError === null,
    parseError: parsed.parseError,
    unknownKeys: findUnknownConfigTomlKeys(parsed.values).map((entry) => entry.key),
    retiredKeys: findRetiredConfigTomlKeys(parsed.values),
    envOnlyKeys: [...parsed.values.keys()].filter(isEnvOnlyConfigTomlKey).sort(),
    invalidValues: configInvalidValues(parsed.values),
    detectedVersion,
    currentVersion: CURRENT_CONFIG_VERSION,
    versionCompatible: detectedVersion <= CURRENT_CONFIG_VERSION,
    paperOnlyViolation: configPaperOnlyViolation(parsed.values),
    prismTomlPath,
    prismTomlExists,
  };
}

export async function collectRollbackPreflightFacts(
  options: RollbackPreflightOptions,
): Promise<RollbackPreflightFacts> {
  return {
    generatedAt: new Date(options.nowMs).toISOString(),
    targetDbPath: options.targetDbPath,
    maxSupportedSchemaVersion: MAX_SUPPORTED_DB_MIGRATION_VERSION,
    backup: await collectBackupFacts(options.backupDir, options.targetDbPath),
    liveDatabase: collectLiveDatabaseFacts(options.targetDbPath),
    binary: collectBinaryFacts(options),
    bundle: await collectBundleFacts(options),
    config: collectConfigFacts(options.configPath),
  };
}

function backupArtifactsOk(backup: RollbackBackupFact): boolean {
  return (
    backup.databases.length > 0 &&
    backup.databases.every(
      (database) =>
        database.artifactExists &&
        database.sizeMatches &&
        database.sha256Matches &&
        database.manifestQuickCheck === "ok",
    )
  );
}

function backupIntegrityOk(backup: RollbackBackupFact): boolean {
  return (
    backup.databases.length > 0 &&
    backup.databases.every(
      (database) =>
        database.integrityCheck === "ok" &&
        database.tableCountsOk &&
        database.requiredTablesPresent &&
        database.schemaMatchesManifest &&
        database.userVersionConsistent,
    )
  );
}

function schemaCompatibilityOk(facts: RollbackPreflightFacts): boolean {
  const liveSchema = facts.liveDatabase.schemaVersion;
  if (!facts.liveDatabase.exists || liveSchema === null) return false;
  if (liveSchema > facts.maxSupportedSchemaVersion) return false;
  if (facts.backup.databases.length === 0) return false;
  return facts.backup.databases.every(
    (database) =>
      database.schemaVersion !== null &&
      database.schemaVersion <= facts.maxSupportedSchemaVersion &&
      database.schemaVersion <= liveSchema,
  );
}

function binaryCompatibilityOk(binary: RollbackBinaryFact): boolean {
  if (!isValidVersion(binary.currentVersion)) return false;
  if (!binary.provided) return binary.versionValid && binary.notNewerThanCurrent;
  return (
    binary.exists &&
    binary.executable &&
    binary.sizeBytes > 0 &&
    binary.versionValid &&
    binary.notNewerThanCurrent
  );
}

function bundleCompatibilityOk(bundle: RollbackBundleFact): boolean {
  if (!bundle.provided) return true;
  return (
    bundle.exists && bundle.sizeBytes > 0 && bundle.expectedSha256 !== null && bundle.sha256Matches
  );
}

function configCompatibilityOk(config: RollbackConfigFact): boolean {
  if (!config.provided) return true;
  return (
    config.exists &&
    config.parseOk &&
    config.unknownKeys.length === 0 &&
    config.retiredKeys.length === 0 &&
    config.envOnlyKeys.length === 0 &&
    config.invalidValues.length === 0 &&
    config.versionCompatible &&
    !config.paperOnlyViolation
  );
}

function schemaDetail(facts: RollbackPreflightFacts): string {
  const backupVersions = facts.backup.databases
    .map((database) =>
      database.schemaVersion === null ? "unknown" : String(database.schemaVersion),
    )
    .join(",");
  return `backup schema [${backupVersions}] <= live ${facts.liveDatabase.schemaVersion ?? "unknown"} <= max ${facts.maxSupportedSchemaVersion}`;
}

function binaryDetail(binary: RollbackBinaryFact): string {
  if (!binary.provided) return `current binary ${binary.version ?? "unknown"}`;
  return `${binary.path ?? "binary"} version ${binary.version ?? "unknown"} (current ${binary.currentVersion})`;
}

function configDetail(config: RollbackConfigFact): string {
  if (!config.provided) return "no config provided (skipped)";
  const problems = [
    ...config.unknownKeys.map((key) => `unknown:${key}`),
    ...config.retiredKeys.map((key) => `retired:${key}`),
    ...config.envOnlyKeys.map((key) => `env-only:${key}`),
    ...config.invalidValues,
    ...(config.versionCompatible
      ? []
      : [`config version ${config.detectedVersion ?? 0} > ${config.currentVersion}`]),
    ...(config.paperOnlyViolation ? ["paper-only lane enabled while PAPER_TRADING=false"] : []),
  ];
  return problems.length === 0 ? `${config.path ?? "config"} ok` : problems.join("; ");
}

function bundleDetail(bundle: RollbackBundleFact): string {
  if (!bundle.provided) return "no bundle provided (skipped)";
  if (!bundle.exists) return "bundle not found";
  if (bundle.expectedSha256 === null) return "no expected SHA-256 provided";
  return bundle.sha256Matches ? "SHA-256 matches" : "SHA-256 mismatch";
}

function backupChecks(facts: RollbackPreflightFacts): readonly RollbackCheck[] {
  const coversTarget = facts.backup.databases.some((database) => database.matchesTarget);
  const artifactsOk = backupArtifactsOk(facts.backup);
  const integrityOk = backupIntegrityOk(facts.backup);
  return [
    {
      name: "backup_archive",
      pass: facts.backup.exists && facts.backup.manifestReadable && facts.backup.databaseCount > 0,
      detail: facts.backup.manifestReadable
        ? `${facts.backup.dir} (${facts.backup.databaseCount} database(s))`
        : (facts.backup.error ?? "manifest unreadable"),
    },
    {
      name: "backup_covers_target",
      pass: coversTarget,
      detail: coversTarget
        ? `archive covers ${facts.targetDbPath}`
        : `no archive entry matches ${facts.targetDbPath}`,
    },
    {
      name: "backup_artifacts",
      pass: artifactsOk,
      detail: artifactsOk
        ? "size, SHA-256 and manifest quick_check ok"
        : "artifact missing, size/SHA-256 mismatch, or manifest quick_check failed",
    },
    {
      name: "backup_db_integrity",
      pass: integrityOk,
      detail: integrityOk
        ? "integrity_check ok, row counts and schema match manifest"
        : "backup artifact failed integrity, row-count, schema, or required-table checks",
    },
  ];
}

function liveChecks(facts: RollbackPreflightFacts): readonly RollbackCheck[] {
  const live = facts.liveDatabase;
  const livePass =
    live.exists &&
    live.integrityCheck === "ok" &&
    live.requiredTablesPresent &&
    live.userVersionConsistent;
  return [
    {
      name: "live_db_integrity",
      pass: livePass,
      detail: live.exists
        ? `integrity ${live.integrityCheck}, schema ${live.schemaVersion ?? "unknown"}`
        : "live database not found",
    },
    {
      name: "schema_migration_compatibility",
      pass: schemaCompatibilityOk(facts),
      detail: schemaDetail(facts),
    },
  ];
}

function configV3RollbackCheck(facts: RollbackPreflightFacts): RollbackCheck {
  const version = facts.binary.version;
  const targetPredatesV3 =
    version !== null &&
    isValidVersion(version) &&
    compareVersions(version, CONFIG_V3_MIN_BINARY_VERSION) < 0;
  const fails = facts.config.prismTomlExists && targetPredatesV3;
  return {
    name: "config_v3_rollback",
    pass: !fails,
    detail: fails
      ? `prism.toml exists (${facts.config.prismTomlPath ?? "prism.toml"}) but target binary ${version ?? "unknown"} predates config v3; run "prism config migrate --rollback" before downgrading`
      : facts.config.prismTomlExists
        ? `prism.toml present; target binary ${version ?? "unknown"} reads config v3`
        : "no prism.toml present",
  };
}

function compatibilityChecks(facts: RollbackPreflightFacts): readonly RollbackCheck[] {
  return [
    {
      name: "binary_compatibility",
      pass: binaryCompatibilityOk(facts.binary),
      detail: binaryDetail(facts.binary),
    },
    {
      name: "bundle_compatibility",
      pass: bundleCompatibilityOk(facts.bundle),
      detail: bundleDetail(facts.bundle),
    },
    {
      name: "config_compatibility",
      pass: configCompatibilityOk(facts.config),
      detail: configDetail(facts.config),
    },
    configV3RollbackCheck(facts),
    {
      name: "no_destructive_step",
      pass: true,
      detail: "preflight is read-only; no writes, moves, or deletes",
    },
  ];
}

export function evaluateRollbackPreflight(facts: RollbackPreflightFacts): RollbackPreflightReport {
  const checks: readonly RollbackCheck[] = [
    ...backupChecks(facts),
    ...liveChecks(facts),
    ...compatibilityChecks(facts),
  ];
  const failures = checks
    .filter((check) => !check.pass)
    .map((check) => `${check.name}: ${check.detail}`);
  const ready = failures.length === 0;
  return {
    ok: ready,
    ready,
    code: ready ? null : facts.backup.exists ? "preflight_failed" : "backup_missing",
    generatedAt: facts.generatedAt,
    readOnly: true,
    destructiveSteps: [],
    targetDbPath: facts.targetDbPath,
    maxSupportedSchemaVersion: facts.maxSupportedSchemaVersion,
    backup: facts.backup,
    liveDatabase: facts.liveDatabase,
    binary: facts.binary,
    bundle: facts.bundle,
    config: facts.config,
    checks,
    failures,
  };
}
