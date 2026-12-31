/** `prism config migrate` planning, serialization, and apply engine. */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import {
  admitConfigTomlValues,
  configTomlPath,
  configYamlPath,
  isEnvOnlyConfigTomlKey,
  parseConfigTomlText,
  parseLegacyConfigYamlText,
  parseDotEnvText,
  PROCESS_ENV_AT_STARTUP,
} from "../../engine/config-toml.js";
import {
  pairedDataDirForConfigDir,
  pairedDbPathForConfigDir,
  getPrismConfigDir,
  getPrismEnvPath,
} from "../../engine/paths.js";
import { findDbConfigSpec } from "../../engine/db-config.js";
import {
  parseConfigBoolean,
  configDefaultFor,
  classifyConfigKeyForMigration,
  LEGACY_CONFIG_KEY_MAP,
  mapLegacyConfigValue,
  INTENTIONAL_EMPTY_KEYS,
  CURRENT_CONFIG_VERSION,
  MIN_AUTO_MIGRATE_VERSION,
  CONFIG_MIGRATION_STEPS,
  detectConfigVersion,
  CONFIG_VERSION_MARKER,
  isBreakingMigrationPath,
  loadConfigSnapshot,
  type AppConfig,
  type ConfigMigrationStep,
} from "../../engine/config-service.js";
import { FALLEN_ANGEL_PREREQ_MESSAGE } from "./config-layers.js";
import {
  applyPrismTomlLayer,
  parsePrismTomlText,
  prismTomlPath,
  serializeTier0Toml,
} from "../../engine/config/prism-toml.js";
import {
  configFieldSnapshotValue,
  planConfigReload,
  type ConfigSnapshotValue,
} from "../../engine/config/hot-reload.js";
import * as Effect from "effect/Effect";
import { expandTier0Preset } from "../../engine/config/tier0.js";
import {
  TIER0_ENV_KEYS,
  TIER0_ENV_TO_TOML_KEY,
  TIER0_FIELDS,
  TIER0_V2_CODE_DEFAULTS,
  type RpcProvider,
} from "../../engine/config/tier0.js";
import { DEFAULT_TIER0_PRESET, type Tier0Preset } from "../../engine/config/presets.js";

// ── Migration (old .env-pin system → layered config, versioned) ────────────

export interface MigrateInventoryEntry {
  readonly key: string;
  readonly value: string;
  readonly source: "env" | "toml" | "yaml";
}

export interface MigrateMove {
  readonly key: string;
  readonly from: string;
  readonly to: string;
  via?: string;
  renamedFrom?: string;
  valueMappedFrom?: string;
  /** Friendly Tier 0 toml alias for prism.toml moves. */
  readonly tomlKey?: string;
}

interface MigrateTier0Conflict {
  readonly key: string;
  readonly tomlKey: string;
  readonly envValue: string;
  readonly tomlValue: string;
  readonly resolved: string;
}

interface MigratePrismPlan {
  readonly preset: string;
  readonly provider: string;
  /** Friendly toml key -> explicit value written (non-secret). */
  readonly values: Readonly<Record<string, string>>;
  readonly conflicts: ReadonlyArray<MigrateTier0Conflict>;
  readonly commentedDefaults: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

export interface MigratePlan {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly breaking: boolean;
  readonly breakingChanges: ReadonlyArray<string>;
  readonly requiresManualAcknowledge: boolean;
  readonly acknowledged: boolean;
  readonly move: MigrateMove[];
  readonly drop: Array<{ key: string; reason: string }>;
  readonly quarantine: Array<{ key: string; reason: string }>;
  readonly warnings: string[];
  readonly conflicts: ReadonlyArray<MigrateTier0Conflict>;
  readonly prism?: MigratePrismPlan | undefined;
}

export interface MigrateBuild {
  readonly plan: MigratePlan;
  readonly envOut: Map<string, string>;
  readonly tomlOut: Map<string, string>;
  readonly prismOut: Map<string, string>;
  readonly prismPreset: Tier0Preset | null;
  readonly prismProvider: RpcProvider | null;
  readonly commentedDefaults: Array<{ key: string; value: string }>;
  readonly changes: number;
  readonly chainBroken: boolean;
}

function migrationStepsInPath(fromVersion: number) {
  const steps: ConfigMigrationStep[] = [];
  let current = fromVersion;
  const guard = new Set<number>();
  while (current < CURRENT_CONFIG_VERSION) {
    if (guard.has(current)) return { steps, broken: true };
    guard.add(current);
    const step = CONFIG_MIGRATION_STEPS.find((s) => s.from === current);
    if (!step) return { steps, broken: true };
    steps.push(step);
    current = step.to;
  }
  return { steps, broken: current !== CURRENT_CONFIG_VERSION };
}

const INERT_CLUSTERS: ReadonlyArray<{ enabledKey: string; prefix: string }> = [
  { enabledKey: "FALLEN_ANGEL_ENABLED", prefix: "FALLEN_ANGEL_" },
  { enabledKey: "HOT_WINDOW_ENABLED", prefix: "HOT_WINDOW_" },
  { enabledKey: "LAUNCH_EXECUTION_ENABLED", prefix: "LAUNCH_" },
  { enabledKey: "MARKET_SCAN_RUNNER_ENABLED", prefix: "MARKET_SCAN_RUNNER_" },
  { enabledKey: "MARKET_SCAN_ENABLED", prefix: "MARKET_SCAN_" },
];

type PlaceClass = "secret-env" | "tuning-toml" | "db-settable" | "unknown";

function classifyForPlace(key: string): PlaceClass {
  const classified: string = classifyConfigKeyForMigration(key);
  if (classified === "secret-env" || classified === "tuning-toml" || classified === "db-settable") {
    return classified;
  }
  return "unknown";
}

interface MigrateAccum {
  readonly envOut: Map<string, string>;
  readonly tomlOut: Map<string, string>;
  commentedDefaults: Array<{ key: string; value: string }>;
  move: MigrateMove[];
  drop: Array<{ key: string; reason: string }>;
  readonly quarantine: Array<{ key: string; reason: string }>;
  readonly seen: Set<string>;
  /** Keys dropped because their effective value equals the engine default. */
  readonly defaultDropped: Map<
    string,
    { readonly source: "env" | "toml" | "yaml"; readonly value: string }
  >;
  readonly warnings: string[];
  readonly intentionalEmpty: ReadonlySet<string>;
  readonly watchlistPresent: boolean;
  changes: number;
}

function sourceLabel(source: "env" | "toml" | "yaml"): string {
  return source === "env" ? ".env" : source === "toml" ? "config.toml" : "config.yaml";
}

function makeMove(
  key: string,
  from: string,
  to: string,
  via?: string,
  renamedFrom?: string,
  valueMappedFrom?: string,
): MigrateMove {
  const mv: MigrateMove = { key, from, to };
  if (via !== undefined) mv.via = via;
  if (renamedFrom !== undefined) mv.renamedFrom = renamedFrom;
  if (valueMappedFrom !== undefined) mv.valueMappedFrom = valueMappedFrom;
  return mv;
}

function placeMigrateKey(
  acc: MigrateAccum,
  key: string,
  value: string,
  source: "env" | "toml" | "yaml",
  renamedFrom?: string,
  valueMappedFrom?: string,
): void {
  const cls = classifyForPlace(key);
  const to = cls === "secret-env" ? ".env" : "config.toml";
  if (cls === "secret-env") acc.envOut.set(key, value);
  else acc.tomlOut.set(key, value);
  const via = cls === "db-settable" ? "db-settable" : undefined;
  acc.move.push(makeMove(key, sourceLabel(source), to, via, renamedFrom, valueMappedFrom));
  if (sourceLabel(source) !== to || renamedFrom !== undefined || valueMappedFrom !== undefined)
    acc.changes++;
}

function handleDiscoveryKey(acc: MigrateAccum, entry: MigrateInventoryEntry): void {
  const parsed = parseConfigBoolean(entry.value);
  if (parsed === true && !acc.watchlistPresent) {
    acc.seen.add("MARKET_SCAN_ENABLED");
    placeMigrateKey(acc, "MARKET_SCAN_ENABLED", "true", entry.source, "ENABLE_POOL_DISCOVERY");
    acc.drop.push({
      key: "ENABLE_POOL_DISCOVERY",
      reason: "legacy discovery converted to MARKET_SCAN_ENABLED=true (no watchlist)",
    });
  } else if (parsed === true) {
    acc.drop.push({
      key: "ENABLE_POOL_DISCOVERY",
      reason: "legacy discovery dropped — watchlist present",
    });
  } else {
    acc.drop.push({
      key: "ENABLE_POOL_DISCOVERY",
      reason: "legacy discovery key dropped (off)",
    });
  }
  acc.changes++;
}

function handleEmptyMigrateEntry(
  acc: MigrateAccum,
  entry: MigrateInventoryEntry,
  newKey: string,
  renamedFrom: string | undefined,
): void {
  if (acc.intentionalEmpty.has(newKey)) {
    acc.envOut.set(newKey, "");
    acc.move.push(makeMove(newKey, sourceLabel(entry.source), ".env", undefined, renamedFrom));
    if (entry.source !== "env" || renamedFrom !== undefined) acc.changes++;
    return;
  }
  const classified: string = classifyConfigKeyForMigration(newKey);
  if (classified === "unknown") {
    acc.quarantine.push({ key: newKey, reason: "unknown key — not read by engine; excluded" });
  } else {
    acc.drop.push({ key: newKey, reason: "empty value — dropped" });
  }
  acc.changes++;
}

function isDefaultEqualDrop(key: string, value: string, classified: string): boolean {
  if (classified === "secret-env") return false;
  const dflt = configDefaultFor(key);
  return dflt !== undefined && value.trim() === dflt.trim();
}

function removeDropEntriesForKey(acc: MigrateAccum, key: string): void {
  for (let index = acc.drop.length - 1; index >= 0; index -= 1) {
    if (acc.drop[index]?.key === key) acc.drop.splice(index, 1);
  }
}

/**
 * A duplicate key arrives from a lower-precedence file (sys env/.env before
 * config.toml). Normally earlier-layer-wins, EXCEPT when the earlier entry was
 * dropped as default-equivalent: blindly dropping the lower layer then loses a
 * real non-default setting (e.g. `.env AGENT_PROPOSAL_MODE=veto` mapping to the
 * `autonomous` default while config.toml sets `supervised`). Preserve the
 * lower-precedence non-default value and warn explicitly.
 */
function handleDuplicateMigrateEntry(
  acc: MigrateAccum,
  entry: MigrateInventoryEntry,
  newKey: string,
  renamedFrom: string | undefined,
  valueMappedFrom: string | undefined,
): void {
  const priorDefaultDrop = acc.defaultDropped.get(newKey);
  if (priorDefaultDrop === undefined) {
    acc.drop.push({ key: entry.key, reason: "duplicate — earlier layer wins" });
    return;
  }
  acc.defaultDropped.delete(newKey);
  if (entry.value.trim() === "") {
    acc.drop.push({
      key: entry.key,
      reason: "duplicate — earlier default-equivalent entry dropped",
    });
    return;
  }
  const classified: string = classifyConfigKeyForMigration(newKey);
  if (classified === "unknown") {
    acc.quarantine.push({
      key: newKey,
      reason: "unknown key — not read by engine; excluded",
    });
    acc.changes++;
    return;
  }
  if (isDefaultEqualDrop(newKey, entry.value, classified)) {
    acc.drop.push({ key: newKey, reason: "duplicate — default-equal value" });
    return;
  }
  const commentIndex = acc.commentedDefaults.findIndex(
    (entryDefault) => entryDefault.key === newKey,
  );
  if (commentIndex >= 0) acc.commentedDefaults.splice(commentIndex, 1);
  removeDropEntriesForKey(acc, newKey);
  placeMigrateKey(acc, newKey, entry.value, entry.source, renamedFrom, valueMappedFrom);
  acc.warnings.push(
    `${newKey}: higher-precedence ${sourceLabel(priorDefaultDrop.source)} value ` +
      `"${priorDefaultDrop.value}" maps to the engine default and would be dropped; ` +
      `preserving ${sourceLabel(entry.source)} value "${entry.value}" instead of silently losing it`,
  );
  acc.changes++;
}

function processMigrateEntry(acc: MigrateAccum, entry: MigrateInventoryEntry): void {
  const mapped = LEGACY_CONFIG_KEY_MAP[entry.key];
  const newKey = mapped !== undefined && mapped !== "" ? mapped : entry.key;
  const renamedFrom = newKey !== entry.key ? entry.key : undefined;
  // Legacy enum values (AGENT_PROPOSAL_MODE veto/full/…) map onto the
  // canonical literals before classification side-effects see the value.
  const mappedValue = mapLegacyConfigValue(newKey, entry.value.trim());
  const valueMappedFrom = mappedValue !== entry.value.trim() ? entry.value.trim() : undefined;
  const effectiveEntry: MigrateInventoryEntry =
    valueMappedFrom !== undefined ? { ...entry, value: mappedValue } : entry;
  if (acc.seen.has(newKey)) {
    handleDuplicateMigrateEntry(acc, effectiveEntry, newKey, renamedFrom, valueMappedFrom);
    return;
  }
  acc.seen.add(newKey);

  // Legacy discovery conversion (before generic classification).
  if (entry.key === "ENABLE_POOL_DISCOVERY" || newKey === "ENABLE_POOL_DISCOVERY") {
    handleDiscoveryKey(acc, entry);
    return;
  }

  const classified: string = classifyConfigKeyForMigration(newKey);
  if (entry.value.trim() === "") {
    handleEmptyMigrateEntry(acc, entry, newKey, renamedFrom);
    return;
  }
  handleClassifiedEntry(acc, effectiveEntry, newKey, classified, renamedFrom, valueMappedFrom);
}

function handleClassifiedEntry(
  acc: MigrateAccum,
  entry: MigrateInventoryEntry,
  newKey: string,
  classified: string,
  renamedFrom: string | undefined,
  valueMappedFrom?: string,
): void {
  if (classified === "unknown") {
    acc.quarantine.push({
      key: newKey,
      reason: renamedFrom
        ? `unknown key (renamed from ${renamedFrom}) — not read by engine; excluded`
        : "unknown key — not read by engine; excluded",
    });
    acc.changes++;
    return;
  }
  if (isDefaultEqualDrop(newKey, entry.value, classified)) {
    acc.drop.push({
      key: newKey,
      reason: "equals engine default — kept as commented default in .env",
    });
    acc.commentedDefaults.push({ key: newKey, value: entry.value.trim() });
    acc.defaultDropped.set(newKey, {
      source: entry.source,
      value: valueMappedFrom ?? entry.value.trim(),
    });
    acc.changes++;
    return;
  }
  placeMigrateKey(acc, newKey, entry.value, entry.source, renamedFrom, valueMappedFrom);
}

function fallenAngelPlanWarning(planned: ReadonlyMap<string, string>): string | null {
  const fallenVal = planned.get("FALLEN_ANGEL_ENABLED");
  if (fallenVal === undefined || parseConfigBoolean(fallenVal) !== true) return null;
  const autonomous = planned.get("AUTONOMOUS_TOKEN_MODE");
  const autonomousOk = autonomous !== undefined && autonomous.trim().toLowerCase() !== "off";
  // ENABLE_POOL_DISCOVERY=true is converted away by design, so a planned
  // config can only satisfy the fallen-angel prereq via autonomous mode.
  return autonomousOk ? null : FALLEN_ANGEL_PREREQ_MESSAGE;
}

function migratePlanWarnings(planned: ReadonlyMap<string, string>): string[] {
  const warnings: string[] = [];
  const fallenWarning = fallenAngelPlanWarning(planned);
  if (fallenWarning) warnings.push(fallenWarning);
  for (const cluster of INERT_CLUSTERS) {
    const members = [...planned.keys()].filter(
      (k) => k.startsWith(cluster.prefix) && k !== cluster.enabledKey,
    );
    const enabledVal = planned.get(cluster.enabledKey);
    const enabledOn = enabledVal !== undefined && parseConfigBoolean(enabledVal) === true;
    if (cluster.enabledKey === "FALLEN_ANGEL_ENABLED") {
      if (members.length > 0 && enabledVal === undefined) {
        warnings.push(
          `${members[0]} has no effect until FALLEN_ANGEL_ENABLED=true (opt-in lane: enable via profile or FALLEN_ANGEL_ENABLED=true; discovery prerequisite: ENABLE_POOL_DISCOVERY=true (paper) or AUTONOMOUS_TOKEN_MODE!=off)`,
        );
      }
      continue;
    }
    if (members.length > 0 && !enabledOn) {
      warnings.push(
        `${cluster.prefix}* keys set but ${cluster.enabledKey} is off — inert until ${cluster.enabledKey}=true (opt-in lane: enable via profile or ${cluster.enabledKey}=true)`,
      );
    }
  }
  return warnings;
}

function migrateVersionFields(fromVersion: number, acknowledged: boolean) {
  const { steps, broken } = migrationStepsInPath(fromVersion);
  const breakingChanges = steps.flatMap((s) =>
    s.breakingChanges.length > 0 ? [...s.breakingChanges] : s.breaking ? [s.title] : [],
  );
  let breaking: boolean;
  try {
    breaking = isBreakingMigrationPath(fromVersion);
  } catch {
    breaking = breakingChanges.length > 0;
  }
  return {
    breaking,
    breakingChanges,
    chainBroken: broken,
    requiresManualAcknowledge: fromVersion < MIN_AUTO_MIGRATE_VERSION,
    acknowledged,
  };
}

const TIER0_BOOLEAN_ENV_KEYS: ReadonlySet<string> = new Set([
  "PAPER_TRADING",
  "MARKET_SCAN_ENABLED",
  "LADDER_ENABLED",
  "MARKET_SCAN_RUNNER_ENABLED",
  "LAUNCH_EXECUTION_ENABLED",
  "LAUNCH_SCAN_ENABLED",
  "HOT_WINDOW_ENABLED",
  "FALLEN_ANGEL_ENABLED",
  "POOL_PNL_KILL_SWITCH_ENABLED",
  "DEXSCREENER_ENABLED",
  "GECKO_TERMINAL_ENABLED",
]);

function canonicalTier0Value(envKey: string, raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (TIER0_BOOLEAN_ENV_KEYS.has(envKey)) {
    const parsed = parseConfigBoolean(trimmed);
    return parsed === undefined ? trimmed : String(parsed);
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? String(num) : trimmed;
}

interface Tier0ExplicitEntry {
  readonly value: string;
  readonly source: "env" | "toml" | "yaml";
  readonly renamedFrom?: string | undefined;
}

interface Tier0InventoryScan {
  readonly byKey: ReadonlyMap<string, Tier0ExplicitEntry>;
  readonly conflicts: ReadonlyArray<MigrateTier0Conflict>;
}

// oxlint-disable-next-line complexity -- scans env/toml sources + conflict pairs for every Tier 0 key.
function scanTier0Inventory(
  entries: ReadonlyArray<MigrateInventoryEntry>,
  watchlistPresent: boolean,
): Tier0InventoryScan {
  const envByKey = new Map<string, Tier0ExplicitEntry>();
  const tomlByKey = new Map<string, Tier0ExplicitEntry>();
  const record = (
    key: string,
    value: string,
    source: "env" | "toml" | "yaml",
    renamedFrom?: string,
  ): void => {
    const target = source === "env" ? envByKey : tomlByKey;
    if (target.has(key)) return;
    const entry: Tier0ExplicitEntry =
      renamedFrom !== undefined
        ? { value: canonicalTier0Value(key, value), source, renamedFrom }
        : { value: canonicalTier0Value(key, value), source };
    target.set(key, entry);
  };
  for (const entry of entries) {
    if (entry.key === "ENABLE_POOL_DISCOVERY") {
      if (parseConfigBoolean(entry.value) === true && !watchlistPresent) {
        record("MARKET_SCAN_ENABLED", "true", entry.source, "ENABLE_POOL_DISCOVERY");
      }
      continue;
    }
    if (!TIER0_ENV_KEYS.includes(entry.key)) continue;
    record(entry.key, entry.value, entry.source);
  }
  const byKey = new Map<string, Tier0ExplicitEntry>();
  const conflicts: MigrateTier0Conflict[] = [];
  for (const key of TIER0_ENV_KEYS) {
    const envEntry = envByKey.get(key);
    const tomlEntry = tomlByKey.get(key);
    if (envEntry !== undefined) {
      byKey.set(key, envEntry);
      if (tomlEntry !== undefined && tomlEntry.value !== envEntry.value) {
        conflicts.push({
          key,
          tomlKey: TIER0_ENV_TO_TOML_KEY[key] ?? key,
          envValue: envEntry.value,
          tomlValue: tomlEntry.value,
          resolved: envEntry.value,
        });
      }
    } else if (tomlEntry !== undefined) {
      byKey.set(key, tomlEntry);
    }
  }
  return { byKey, conflicts };
}

function chooseTier0Preset(effective: ReadonlyMap<string, string>): Tier0Preset {
  const on = (key: string): boolean => effective.get(key) === "true";
  const num = (key: string): number => Number(effective.get(key) ?? "0");
  if (
    on("MARKET_SCAN_ENABLED") &&
    on("LADDER_ENABLED") &&
    on("MARKET_SCAN_RUNNER_ENABLED") &&
    on("LAUNCH_EXECUTION_ENABLED") &&
    on("HOT_WINDOW_ENABLED") &&
    on("FALLEN_ANGEL_ENABLED")
  ) {
    return "research";
  }
  if (num("MIN_POOL_TVL_USD") >= 100_000 && num("MAX_ENTRY_SIZE_PCT") <= 0.025) {
    return "conservative";
  }
  return DEFAULT_TIER0_PRESET;
}

function inferTier0Provider(entries: ReadonlyArray<MigrateInventoryEntry>): RpcProvider {
  const envMap = new Map<string, string>();
  for (const entry of entries) {
    if (entry.source === "env") envMap.set(entry.key, entry.value.trim());
  }
  if ((envMap.get("SOLANA_RPC_URL") ?? "") !== "") return "custom";
  if ((envMap.get("HELIUS_API_KEY") ?? "") !== "") return "helius";
  return "keyless";
}

interface Tier0MigrationResult {
  readonly preset: Tier0Preset;
  readonly provider: RpcProvider;
  readonly overrides: Map<string, string>;
  readonly planValues: Record<string, string>;
  readonly conflicts: MigrateTier0Conflict[];
  readonly moves: MigrateMove[];
  readonly drops: Array<{ key: string; reason: string }>;
  readonly commentedDefaults: Array<{ key: string; value: string }>;
  readonly warnings: string[];
}

// oxlint-disable-next-line complexity -- one branch per Tier 0 field/preset-preservation/conflict rule.
function buildTier0Migration(
  entries: ReadonlyArray<MigrateInventoryEntry>,
  watchlistPresent: boolean,
  presetOverride: Tier0Preset | undefined,
): Tier0MigrationResult {
  const scan = scanTier0Inventory(entries, watchlistPresent);
  const conflicts: MigrateTier0Conflict[] = [...scan.conflicts];
  const effective = new Map<string, string>();
  for (const key of TIER0_ENV_KEYS) {
    effective.set(key, scan.byKey.get(key)?.value ?? TIER0_V2_CODE_DEFAULTS.get(key) ?? "");
  }
  const execEntry = scan.byKey.get("LAUNCH_EXECUTION_ENABLED");
  const scanEntry = scan.byKey.get("LAUNCH_SCAN_ENABLED");
  const execVal =
    execEntry?.value ?? TIER0_V2_CODE_DEFAULTS.get("LAUNCH_EXECUTION_ENABLED") ?? "false";
  const scanVal = scanEntry?.value ?? TIER0_V2_CODE_DEFAULTS.get("LAUNCH_SCAN_ENABLED") ?? "false";
  let launchVal = execVal;
  if (execVal !== scanVal) {
    conflicts.push({
      key: "lanes.launch",
      tomlKey: "lanes.launch",
      envValue: `LAUNCH_EXECUTION_ENABLED=${execVal}`,
      tomlValue: `LAUNCH_SCAN_ENABLED=${scanVal}`,
      resolved: "false",
    });
    launchVal = "false";
  }
  effective.set("LAUNCH_EXECUTION_ENABLED", launchVal);
  effective.set("LAUNCH_SCAN_ENABLED", launchVal);

  const preset = presetOverride ?? chooseTier0Preset(effective);
  const presetBundle = expandTier0Preset(preset);
  const overrides = new Map<string, string>();
  const planValues: Record<string, string> = {};
  const moves: MigrateMove[] = [];
  const drops: Array<{ key: string; reason: string }> = [];
  const commentedDefaults: Array<{ key: string; value: string }> = [];
  const warnings: string[] = [];

  for (const conflict of conflicts) {
    warnings.push(
      `${conflict.key}: conflict between .env (${conflict.envValue}) and config.toml (${conflict.tomlValue}) — resolved to ${conflict.resolved}`,
    );
  }

  const writeOverride = (envKey: string, tomlKey: string, value: string): void => {
    overrides.set(envKey, value);
    planValues[tomlKey] = value;
  };

  for (const field of TIER0_FIELDS) {
    if (field.tomlKey === "rpc.provider") continue;
    if (field.tomlKey === "lanes.launch") {
      const explicitEntries = [execEntry, scanEntry].filter(
        (entry): entry is Tier0ExplicitEntry => entry !== undefined,
      );
      const explicitPresent = explicitEntries.length > 0;
      const defaultVal = TIER0_V2_CODE_DEFAULTS.get("LAUNCH_EXECUTION_ENABLED") ?? "false";
      const presetVal = presetBundle.get("LAUNCH_EXECUTION_ENABLED") ?? "false";
      if (explicitPresent) {
        const allDefault = explicitEntries.every((entry) => entry.value === defaultVal);
        if (launchVal === defaultVal && presetVal === defaultVal && allDefault) {
          commentedDefaults.push({ key: "LAUNCH_EXECUTION_ENABLED", value: defaultVal });
          drops.push({
            key: "LAUNCH_EXECUTION_ENABLED",
            reason: "equals engine default — kept as commented default in .env",
          });
        } else {
          writeOverride("LAUNCH_EXECUTION_ENABLED", "lanes.launch", launchVal);
          writeOverride("LAUNCH_SCAN_ENABLED", "lanes.launch", launchVal);
          for (const entry of explicitEntries) {
            const envKey = entry === execEntry ? "LAUNCH_EXECUTION_ENABLED" : "LAUNCH_SCAN_ENABLED";
            moves.push({
              key: envKey,
              from: sourceLabel(entry.source),
              to: "prism.toml",
              tomlKey: "lanes.launch",
              via: "tier0",
            });
          }
        }
      } else if (presetVal !== launchVal) {
        writeOverride("LAUNCH_EXECUTION_ENABLED", "lanes.launch", launchVal);
        writeOverride("LAUNCH_SCAN_ENABLED", "lanes.launch", launchVal);
      }
      continue;
    }
    const envKey = field.envKeys[0];
    if (envKey === undefined) continue;
    const defaultVal = TIER0_V2_CODE_DEFAULTS.get(envKey) ?? "";
    const presetVal = presetBundle.get(envKey) ?? defaultVal;
    const explicit = scan.byKey.get(envKey);
    const effectiveVal = effective.get(envKey) ?? defaultVal;
    if (explicit !== undefined) {
      if (effectiveVal === defaultVal && presetVal === defaultVal) {
        commentedDefaults.push({ key: envKey, value: explicit.value });
        drops.push({
          key: envKey,
          reason: "equals engine default — kept as commented default in .env",
        });
        continue;
      }
      writeOverride(envKey, field.tomlKey, effectiveVal);
      const move: MigrateMove = {
        key: envKey,
        from: sourceLabel(explicit.source),
        to: "prism.toml",
        tomlKey: field.tomlKey,
        via: "tier0",
      };
      moves.push(
        explicit.renamedFrom !== undefined ? { ...move, renamedFrom: explicit.renamedFrom } : move,
      );
    } else if (presetVal !== effectiveVal) {
      // Preserve v2 behavior: materialize the code default explicitly when
      // the chosen preset would otherwise change it.
      writeOverride(envKey, field.tomlKey, effectiveVal);
    }
  }

  return {
    preset,
    provider: inferTier0Provider(entries),
    overrides,
    planValues,
    conflicts,
    moves,
    drops,
    commentedDefaults,
    warnings,
  };
}

// oxlint-disable-next-line complexity -- base v0-v2 planner + v2-v3 Tier 0 extraction/pairing step.
export function buildMigratePlan(
  entries: ReadonlyArray<MigrateInventoryEntry>,
  opts: {
    readonly acknowledged?: boolean;
    readonly fromVersion?: number;
    readonly configDir?: string | undefined;
    readonly preset?: Tier0Preset | undefined;
  } = {},
): MigrateBuild {
  const fromVersion = opts.fromVersion ?? 0;
  const versionFields = migrateVersionFields(fromVersion, opts.acknowledged === true);
  const acc: MigrateAccum = {
    envOut: new Map<string, string>(),
    tomlOut: new Map<string, string>(),
    commentedDefaults: [],
    move: [],
    drop: [],
    quarantine: [],
    seen: new Set<string>(),
    defaultDropped: new Map(),
    warnings: [],
    intentionalEmpty: new Set<string>(INTENTIONAL_EMPTY_KEYS),
    watchlistPresent: entries.some((e) => e.key === "WATCHLIST_POOLS" && e.value.trim() !== ""),
    changes: 0,
  };
  for (const entry of entries) processMigrateEntry(acc, entry);

  let prismOut = new Map<string, string>();
  let prismPreset: Tier0Preset | null = null;
  let prismProvider: RpcProvider | null = null;
  let prismPlan: MigratePrismPlan | undefined;
  const tier0Applies = fromVersion < CURRENT_CONFIG_VERSION;
  if (tier0Applies) {
    const tier0 = buildTier0Migration(entries, acc.watchlistPresent, opts.preset);
    prismPreset = tier0.preset;
    prismProvider = tier0.provider;
    prismOut = tier0.overrides;
    prismPlan = {
      preset: tier0.preset,
      provider: tier0.provider,
      values: tier0.planValues,
      conflicts: tier0.conflicts,
      commentedDefaults: tier0.commentedDefaults,
    };
    // Tier 0 keys leave config.toml/.env and land in prism.toml only.
    for (const key of TIER0_ENV_KEYS) {
      acc.tomlOut.delete(key);
      acc.envOut.delete(key);
    }
    acc.move = acc.move.filter((move) => !TIER0_ENV_KEYS.includes(move.key));
    acc.drop = acc.drop.filter((drop) => !TIER0_ENV_KEYS.includes(drop.key));
    acc.commentedDefaults = acc.commentedDefaults.filter(
      (entryDefault) => !TIER0_ENV_KEYS.includes(entryDefault.key),
    );
    acc.move.push(...tier0.moves);
    acc.drop.push(...tier0.drops);
    acc.commentedDefaults.push(...tier0.commentedDefaults);
    acc.warnings.push(...tier0.warnings);
    if (tier0.overrides.size > 0 || tier0.moves.length > 0) acc.changes += 1;
    // Explicit profile data-dir pairing for prism-<name> profiles.
    if (opts.configDir !== undefined) {
      const base = basename(opts.configDir);
      if (base.startsWith("prism-")) {
        const envKeys = new Set(
          entries.filter((entry) => entry.source === "env").map((entry) => entry.key),
        );
        if (!envKeys.has("PRISM_DATA_DIR")) {
          acc.envOut.set("PRISM_DATA_DIR", pairedDataDirForConfigDir(opts.configDir));
          acc.move.push({
            key: "PRISM_DATA_DIR",
            from: "profile-pairing",
            to: ".env",
            via: "profile-pairing",
          });
          acc.changes += 1;
        }
        if (!envKeys.has("SQLITE_DB_PATH")) {
          acc.envOut.set("SQLITE_DB_PATH", pairedDbPathForConfigDir(opts.configDir));
          acc.move.push({
            key: "SQLITE_DB_PATH",
            from: "profile-pairing",
            to: ".env",
            via: "profile-pairing",
          });
          acc.changes += 1;
        }
      }
    }
  }

  const planned = new Map<string, string>([...acc.tomlOut, ...acc.envOut]);
  const plan: MigratePlan = {
    fromVersion,
    toVersion: CURRENT_CONFIG_VERSION,
    breaking: versionFields.breaking,
    breakingChanges: versionFields.breakingChanges,
    requiresManualAcknowledge: versionFields.requiresManualAcknowledge,
    acknowledged: versionFields.acknowledged,
    move: acc.move,
    drop: acc.drop,
    quarantine: acc.quarantine,
    warnings: [...acc.warnings, ...migratePlanWarnings(planned)],
    conflicts: prismPlan?.conflicts ?? [],
    prism: prismPlan,
  };
  return {
    plan,
    envOut: acc.envOut,
    tomlOut: acc.tomlOut,
    prismOut,
    prismPreset,
    prismProvider,
    commentedDefaults: acc.commentedDefaults,
    changes: acc.changes,
    chainBroken: versionFields.chainBroken,
  };
}

const TOML_INT_RE = /^-?(0|[1-9]\d*)$/;
const TOML_FLOAT_RE =
  /^[+-]?(0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$|^[+-]?(0|[1-9](?:_?\d)*)[eE][+-]?\d(?:_?\d)*$/;

function tomlScalar(key: string, value: string): string {
  // Pubkey lists serialize as TOML string arrays (the loader joins them
  // back with ","), never as a bare/comma string.
  if (findDbConfigSpec(key)?.kind === "pubkey-list") {
    const entries = value
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
    if (entries.length > 0) return `[${entries.map((e) => JSON.stringify(e)).join(", ")}]`;
  }
  if (value === "true" || value === "false") return value;
  if (TOML_INT_RE.test(value) && Number.isSafeInteger(Number(value))) return value;
  if (TOML_FLOAT_RE.test(value) && Number.isFinite(Number(value.replace(/_/g, "")))) return value;
  return JSON.stringify(value);
}

export function serializeMigratedEnv(
  envOut: ReadonlyMap<string, string>,
  commentedDefaults: ReadonlyArray<{ key: string; value: string }>,
): string {
  const lines: string[] = [CONFIG_VERSION_MARKER(CURRENT_CONFIG_VERSION)];
  for (const [key, value] of envOut) lines.push(`${key}=${value}`);
  if (commentedDefaults.length > 0) {
    lines.push("", "# Engine defaults (were active pins; uncomment to pin):");
    for (const d of commentedDefaults) lines.push(`# ${d.key}=${d.value}`);
  }
  return `${lines.join("\n")}\n`;
}

export function serializeMigratedToml(tomlOut: ReadonlyMap<string, string>): string {
  const lines: string[] = [CONFIG_VERSION_MARKER(CURRENT_CONFIG_VERSION)];
  for (const key of [...tomlOut.keys()].sort())
    lines.push(`${key} = ${tomlScalar(key, tomlOut.get(key)!)}`);
  if (tomlOut.size === 0) lines.push("# (no tuning keys)");
  return `${lines.join("\n")}\n`;
}

export interface MigrateOptions {
  readonly from?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly acknowledgeBreaking?: boolean | undefined;
  readonly configDir?: string | undefined;
  readonly envPath?: string | undefined;
  readonly tomlPath?: string | undefined;
  readonly prismTomlPath?: string | undefined;
  /** Legacy incumbent `config.yaml`: inventoried when no `config.toml`
   *  exists, backed up on apply, then unlinked. */
  readonly yamlPath?: string | undefined;
  readonly preset?: Tier0Preset | undefined;
  /** Refuse to apply when the effective AppConfig would differ after migration. */
  readonly verifyEquivalent?: boolean | undefined;
}

interface MigrateEquivalenceDelta {
  readonly field: string;
  readonly before: string;
  readonly after: string;
}

interface MigrateEquivalenceReport {
  readonly equivalent: boolean;
  readonly deltaCount: number;
  readonly deltas: ReadonlyArray<MigrateEquivalenceDelta>;
  readonly error: string | null;
}

export interface MigrateReport {
  readonly plan: MigratePlan;
  readonly applied: boolean;
  readonly backups: ReadonlyArray<string>;
  readonly alreadyMigrated: boolean;
  readonly equivalence?: MigrateEquivalenceReport | undefined;
}

/** Refusal carrying the documented exit code 2 (needs-ack / no-backup / broken chain). */
export class MigrateRefusedError extends Error {
  readonly exitCode = 2;
}

export function backupFile(path: string, ts: number, backups: string[]): void {
  // Same-ms double backups (e.g. migrate + rollback in one tick) must not
  // collide on the exclusive-create flag: suffix until a free name wins.
  const basePath = `${path}.bak.${ts}`;
  for (let attempt = 0; ; attempt += 1) {
    const backupPath = attempt === 0 ? basePath : `${basePath}-${attempt}`;
    try {
      writeFileSync(backupPath, readFileSync(path, "utf8"), { mode: 0o600, flag: "wx" });
      chmodSync(backupPath, 0o600);
      backups.push(backupPath);
      return;
    } catch (err) {
      if (!existsSync(backupPath) || attempt >= 100) throw err;
    }
  }
}

export function writeFile0600(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

interface MigratePaths {
  readonly configDir: string;
  readonly envPath: string;
  readonly tomlPath: string;
  readonly yamlPath: string;
  readonly prismTomlPath: string;
}

function resolveMigratePaths(opts: MigrateOptions): MigratePaths {
  const configDir = opts.configDir ?? getPrismConfigDir();
  return {
    configDir,
    envPath: opts.envPath ?? getPrismEnvPath(),
    tomlPath: opts.tomlPath ?? configTomlPath(configDir),
    yamlPath: opts.yamlPath ?? configYamlPath(configDir),
    prismTomlPath: opts.prismTomlPath ?? prismTomlPath(configDir),
  };
}

interface MigrateInventory {
  readonly entries: MigrateInventoryEntry[];
  readonly envText: string | undefined;
  readonly tomlText: string | undefined;
  readonly yamlText: string | undefined;
}

interface ConfigVersionSources {
  envText?: string;
  tomlText?: string;
}

function inventoryFromEnvText(envText: string): MigrateInventoryEntry[] {
  const entries: MigrateInventoryEntry[] = [];
  for (const [key, value] of parseDotEnvText(envText)) {
    entries.push({ key, value, source: "env" });
  }
  return entries;
}

function appendInventoryEntries(
  entries: MigrateInventoryEntry[],
  values: ReadonlyMap<string, string>,
  source: "toml" | "yaml",
): void {
  // Keep lower-precedence duplicates in the inventory: migration needs them
  // when a higher-precedence (`.env`) entry turns out to be default-equal and
  // gets dropped — silently stripping config.toml's non-default value loses
  // the operator's effective setting.
  for (const [key, value] of values) {
    entries.push({ key, value, source });
  }
}

function readActiveInventory(paths: MigratePaths): MigrateInventory {
  let envText: string | undefined;
  let tomlText: string | undefined;
  let yamlText: string | undefined;
  const entries: MigrateInventoryEntry[] = [];
  if (existsSync(paths.envPath)) {
    envText = readFileSync(paths.envPath, "utf8");
    entries.push(...inventoryFromEnvText(envText));
  }
  if (existsSync(paths.tomlPath)) {
    tomlText = readFileSync(paths.tomlPath, "utf8");
    appendInventoryEntries(entries, parseConfigTomlText(tomlText).values, "toml");
  } else if (existsSync(paths.yamlPath)) {
    // v1 box: no config.toml yet — inventory the legacy YAML tuning file.
    yamlText = readFileSync(paths.yamlPath, "utf8");
    appendInventoryEntries(entries, parseLegacyConfigYamlText(yamlText).values, "yaml");
  }
  return { entries, envText, tomlText, yamlText };
}

function readMigrateInventory(opts: MigrateOptions, paths: MigratePaths): MigrateInventory {
  if (opts.from !== undefined) {
    if (!existsSync(opts.from)) throw new Error(`--from file not found: ${opts.from}`);
    const text = readFileSync(opts.from, "utf8");
    if (opts.from.endsWith(".yaml") || opts.from.endsWith(".yml")) {
      const entries: MigrateInventoryEntry[] = [];
      appendInventoryEntries(entries, parseLegacyConfigYamlText(text).values, "yaml");
      return { entries, envText: undefined, tomlText: text, yamlText: undefined };
    }
    if (opts.from.endsWith(".toml")) {
      const entries: MigrateInventoryEntry[] = [];
      appendInventoryEntries(entries, parseConfigTomlText(text).values, "toml");
      return { entries, envText: undefined, tomlText: text, yamlText: undefined };
    }
    // NOTE: inventory uses parseDotEnvText (the config-show parser). It is
    // line-based: no multiline values, no variable interpolation, quotes
    // stripped naively — values needing those features stay hand-migrated.
    const activeTomlText = existsSync(paths.tomlPath)
      ? readFileSync(paths.tomlPath, "utf8")
      : undefined;
    const activeYamlText =
      activeTomlText === undefined && existsSync(paths.yamlPath)
        ? readFileSync(paths.yamlPath, "utf8")
        : undefined;
    return {
      entries: inventoryFromEnvText(text),
      envText: text,
      tomlText: activeTomlText,
      yamlText: activeYamlText,
    };
  }
  return readActiveInventory(paths);
}

function detectInventoryVersion(inventory: MigrateInventory): number {
  const sources: ConfigVersionSources = {};
  if (inventory.envText !== undefined) sources.envText = inventory.envText;
  const tuningText = inventory.tomlText ?? inventory.yamlText;
  if (tuningText !== undefined) sources.tomlText = tuningText;
  return detectConfigVersion(sources);
}

function assertMigrateAllowed(
  build: MigrateBuild,
  opts: MigrateOptions,
  fromVersion: number,
  dryRun: boolean,
  alreadyMigrated: boolean,
): void {
  if (dryRun || alreadyMigrated) return;
  if (build.chainBroken) {
    throw new MigrateRefusedError(
      `Refusing to migrate: no complete migration step chain from version ${fromVersion} to ${CURRENT_CONFIG_VERSION} (fail-safe; nothing written).`,
    );
  }
  if (build.plan.requiresManualAcknowledge && opts.acknowledgeBreaking !== true) {
    const changesList =
      build.plan.breakingChanges.length > 0
        ? build.plan.breakingChanges.map((c) => `  - ${c}`).join("\n")
        : "  - (see migration steps)";
    throw new MigrateRefusedError(
      [
        "Refusing to apply breaking config migration without acknowledgement.",
        `Detected config version: ${fromVersion} (target: ${CURRENT_CONFIG_VERSION})`,
        "Breaking changes:",
        changesList,
        "A human must run the exact command (agents must not pass this silently):",
        "  prism config migrate --acknowledge-breaking",
        "Preview first with: prism config migrate --dry-run",
      ].join("\n"),
    );
  }
}

interface ApplyMigrateResult {
  readonly applied: boolean;
  readonly backups: string[];
}

/** Env-only keys (secrets, URLs, credentials file) must never land in
 *  config.toml even if classification drifts. */
function moveSecretKeysToEnv(build: MigrateBuild): void {
  for (const key of build.tomlOut.keys()) {
    if (isEnvOnlyConfigTomlKey(key)) {
      build.envOut.set(key, build.tomlOut.get(key)!);
      build.tomlOut.delete(key);
    }
  }
}

function writeMigratedEnv(
  build: MigrateBuild,
  paths: MigratePaths,
  inventory: MigrateInventory,
  ts: number,
  backups: string[],
): boolean {
  const desiredEnv = serializeMigratedEnv(build.envOut, build.commentedDefaults);
  if (inventory.envText === desiredEnv) return false;
  if (existsSync(paths.envPath)) backupFile(paths.envPath, ts, backups);
  writeFile0600(paths.envPath, desiredEnv);
  return true;
}

function readIncumbent(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** Write config.toml (backing up incumbents first), then unlink legacy yaml. */
function replaceTuningFile(
  build: MigrateBuild,
  paths: MigratePaths,
  ts: number,
  backups: string[],
): boolean {
  const desiredToml = serializeMigratedToml(build.tomlOut);
  const incumbentToml = readIncumbent(paths.tomlPath);
  const incumbentYaml = readIncumbent(paths.yamlPath);
  const writeToml =
    build.tomlOut.size > 0 || incumbentToml !== undefined || incumbentYaml !== undefined;
  const replaceToml = writeToml && incumbentToml !== desiredToml;
  // Back up both incumbents (0600, same ts) before writing/unlinking either.
  if (incumbentYaml !== undefined) backupFile(paths.yamlPath, ts, backups);
  if (replaceToml && incumbentToml !== undefined) backupFile(paths.tomlPath, ts, backups);
  let applied = false;
  if (replaceToml) {
    writeFile0600(paths.tomlPath, desiredToml);
    applied = true;
  }
  if (incumbentYaml !== undefined) {
    unlinkSync(paths.yamlPath);
    applied = true;
  }
  return applied;
}

function desiredPrismToml(build: MigrateBuild): string | null {
  if (build.prismPreset === null) return null;
  return serializeTier0Toml({
    preset: build.prismPreset,
    provider: build.prismProvider ?? "keyless",
    values: build.prismOut,
  });
}

/** Write prism.toml when the v2→v3 step ran (backing up an incumbent first). */
function replacePrismFile(
  build: MigrateBuild,
  paths: MigratePaths,
  ts: number,
  backups: string[],
): boolean {
  const desired = desiredPrismToml(build);
  if (desired === null) return false;
  const incumbent = readIncumbent(paths.prismTomlPath);
  if (incumbent === desired) return false;
  if (incumbent !== undefined) backupFile(paths.prismTomlPath, ts, backups);
  writeFile0600(paths.prismTomlPath, desired);
  return true;
}

function applyMigrate(
  build: MigrateBuild,
  paths: MigratePaths,
  inventory: MigrateInventory,
): ApplyMigrateResult {
  const ts = Date.now();
  mkdirSync(dirname(paths.envPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.tomlPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.yamlPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.prismTomlPath), { recursive: true, mode: 0o700 });
  moveSecretKeysToEnv(build);
  const backups: string[] = [];
  const envApplied = writeMigratedEnv(build, paths, inventory, ts, backups);
  const tuningApplied = replaceTuningFile(build, paths, ts, backups);
  const prismApplied = replacePrismFile(build, paths, ts, backups);
  return { applied: envApplied || tuningApplied || prismApplied, backups };
}

interface PreparedMigration {
  readonly paths: MigratePaths;
  readonly inventory: MigrateInventory;
  readonly fromVersion: number;
  readonly build: MigrateBuild;
  readonly dryRun: boolean;
  readonly alreadyMigrated: boolean;
}

function prepareMigration(opts: MigrateOptions): PreparedMigration {
  const paths = resolveMigratePaths(opts);
  const inventory = readMigrateInventory(opts, paths);
  const fromVersion = detectInventoryVersion(inventory);
  const build = buildMigratePlan(inventory.entries, {
    acknowledged: opts.acknowledgeBreaking === true,
    fromVersion,
    configDir: paths.configDir,
    preset: opts.preset,
  });
  const dryRun = opts.dryRun === true;
  // An orphan legacy config.yaml beside a v2 .env marker still forces an
  // apply: the tuning file has not been converted to config.toml yet.
  const orphanYaml = existsSync(paths.yamlPath) && !existsSync(paths.tomlPath);
  const prismMissingForOutdated =
    fromVersion < CURRENT_CONFIG_VERSION && !existsSync(paths.prismTomlPath);
  const alreadyMigrated =
    !orphanYaml &&
    !prismMissingForOutdated &&
    build.changes === 0 &&
    fromVersion >= CURRENT_CONFIG_VERSION;
  return { paths, inventory, fromVersion, build, dryRun, alreadyMigrated };
}

function finishPreparedMigration(prep: PreparedMigration, opts: MigrateOptions): MigrateReport {
  assertMigrateAllowed(prep.build, opts, prep.fromVersion, prep.dryRun, prep.alreadyMigrated);
  if (prep.dryRun || prep.alreadyMigrated) {
    return {
      plan: prep.build.plan,
      applied: false,
      backups: [],
      alreadyMigrated: prep.alreadyMigrated,
    };
  }
  const { applied, backups } = applyMigrate(prep.build, prep.paths, prep.inventory);
  return {
    plan: prep.build.plan,
    applied,
    backups,
    alreadyMigrated: prep.alreadyMigrated,
  };
}

export function runMigrate(opts: MigrateOptions = {}): MigrateReport {
  return finishPreparedMigration(prepareMigration(opts), opts);
}

/**
 * Tier 1 derivation fields that activate once `prism.toml` exists. A v2 box
 * that left these keys unset runs on their static defaults; after migration
 * the loader derives new values. Migration preserves the v2 effective AppConfig
 * by materializing the pre-migration values as explicit `config.toml` pins.
 */
const TIER1_DERIVED_FIELD_ENV_KEYS: ReadonlyMap<string, string> = new Map([
  ["minEntrySizePct", "MIN_ENTRY_SIZE_PCT"],
  ["minFeeIlRatio", "MIN_FEE_IL_RATIO"],
  ["marketScanMinFeeApr", "MARKET_SCAN_MIN_FEE_APR"],
  ["marketScanMajorMinFeeApr", "MARKET_SCAN_MAJOR_MIN_FEE_APR"],
  ["marketScanRunnerMinFeeApr", "MARKET_SCAN_RUNNER_MIN_FEE_APR"],
  ["discoveryMinFeeRatio", "DISCOVERY_MIN_FEE_RATIO"],
  ["feeDecayExitPct", "FEE_DECAY_EXIT_PCT"],
  ["yieldRegressionExitPct", "YIELD_REGRESSION_EXIT_PCT"],
  ["feeDeathRatioFloor", "FEE_DEATH_RATIO_FLOOR"],
  ["minRebalanceNetBenefitPct", "MIN_REBALANCE_NET_BENEFIT_PCT"],
  ["minRebalanceNetBenefitUsd", "MIN_REBALANCE_NET_BENEFIT_USD"],
  ["expectedProfitMinNetUsd", "EXPECTED_PROFIT_MIN_NET_USD"],
  ["harvestMinNetUsd", "HARVEST_MIN_NET_USD"],
  ["minCompoundFeesUsd", "MIN_COMPOUND_FEES_USD"],
  ["gasAwareMinDaysOfFeesPaidAhead", "GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD"],
  ["marketScanMinTvlUsd", "MARKET_SCAN_MIN_TVL_USD"],
  ["launchScanMinTvlUsd", "LAUNCH_SCAN_MIN_TVL_USD"],
  ["fallenAngelMinTvlUsd", "FALLEN_ANGEL_MIN_TVL_USD"],
  ["hotWindowMinPoolTvlUsd", "HOT_WINDOW_MIN_POOL_TVL_USD"],
  ["discoveryMinTvlUsd", "DISCOVERY_MIN_TVL_USD"],
  ["marketScanTopK", "MARKET_SCAN_TOP_K"],
  ["marketScanUniversePageSize", "MARKET_SCAN_UNIVERSE_PAGE_SIZE"],
  ["scanCycleBudgetMs", "SCAN_CYCLE_BUDGET_MS"],
  ["maxPositionsPerPool", "MAX_POSITIONS_PER_POOL"],
  ["runnerSwapCostPct", "RUNNER_SWAP_COST_PCT"],
  ["capitalPrepSlippagePct", "CAPITAL_PREP_SLIPPAGE_PCT"],
  ["solBidResearchExitSwapCostPct", "SOL_BID_RESEARCH_EXIT_SWAP_COST_PCT"],
  ["solMinEntryLamports", "SOL_MIN_ENTRY_LAMPORTS"],
  ["solGasReserveLamports", "SOL_GAS_RESERVE_LAMPORTS"],
  ["stopLossPct", "STOP_LOSS_PCT"],
  ["trailingStopPct", "TRAILING_STOP_PCT"],
  ["maxPositionLossPct", "MAX_POSITION_LOSS_PCT"],
  ["rugExitLossPct", "RUG_EXIT_LOSS_PCT"],
]);

/** Non-behavioral runtime markers that are expected to differ across layouts. */
const EQUIVALENCE_IGNORED_FIELDS: ReadonlySet<string> = new Set([
  "tier0Active",
  // Derivation-branch flags: migration pins the underlying policy values
  // (TRAILING_STOP_PCT / EXIT_IMPACT_MAX_PCT) to their pre-migration effective
  // values, so these markers do not change the runtime exit policy.
  "trailingStopPctExplicit",
  "exitImpactMaxPctExplicit",
]);

const SENSITIVE_EQUIVALENCE_FIELDS: ReadonlySet<string> = new Set([
  "walletPrivateKey",
  "heliusApiKey",
  "solanaRpcUrl",
  "solanaRpcFallbackUrl",
  "solanaSendTxRpcUrl",
  "txHistoryRpcUrl",
  "txHistoryRpcFallbackUrl",
  "telegramBotToken",
  "alertDiscordWebhookUrl",
  "alertSlackWebhookUrl",
  "alertWebhookUrl",
  "alertWebhookToken",
  "copySignalsToken",
  "blizzApiKey",
  "githubToken",
  "goPlusApiKey",
  "jupiterApiKey",
  "coingeckoApiKey",
  "systemOneApiKey",
  "geminiApiKey",
  "opencodeApiKey",
  "cloudflareApiToken",
]);

// oxlint-disable-next-line complexity -- redaction plus primitive/collection display branches.
function displayConfigValue(field: string, value: ConfigSnapshotValue | undefined): string {
  if (SENSITIVE_EQUIVALENCE_FIELDS.has(field)) {
    return value === undefined || value === null || value === "" ? "<unset>" : "<redacted>";
  }
  if (value === undefined) return "<unset>";
  if (value === null) return "<null>";
  if (value instanceof Set) return JSON.stringify([...value]) ?? "<unserializable>";
  try {
    return JSON.stringify(value) ?? "<unserializable>";
  } catch {
    return "<unserializable>";
  }
}

interface SimulatedLayerTexts {
  readonly prismToml: string | null;
  readonly dotEnv: string | null;
  readonly configToml: string | null;
}

/**
 * Build the runtime-shaped env record from layer texts without touching
 * process.env, mirroring `engine/load-env.ts` precedence:
 * prism.toml > process env > .env > config.toml.
 */
// oxlint-disable-next-line complexity -- ordered layer precedence plus unset-only fills.
function envFromLayerTexts(texts: SimulatedLayerTexts, configDir: string) {
  const env = { ...PROCESS_ENV_AT_STARTUP };
  if (texts.prismToml !== null) {
    const layer = parsePrismTomlText(texts.prismToml);
    if (layer.parseError === null) applyPrismTomlLayer(layer.values, env, configDir);
  }
  if (texts.dotEnv !== null) {
    for (const [key, value] of parseDotEnvText(texts.dotEnv)) {
      if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
        env[key] = value;
      }
    }
  }
  if (texts.configToml !== null) {
    const parsed = parseConfigTomlText(texts.configToml);
    const admitted = admitConfigTomlValues(parsed.values);
    for (const [key, value] of admitted.values) {
      if (env[key] === undefined || (env[key] === "" && !INTENTIONAL_EMPTY_KEYS.has(key))) {
        env[key] = value;
      }
    }
  }
  return env;
}

function diffConfigSnapshots(before: AppConfig, after: AppConfig): MigrateEquivalenceDelta[] {
  const plan = planConfigReload(before, after);
  const changed = (plan.kind === "noop" ? [] : plan.changed).filter(
    (field) => !EQUIVALENCE_IGNORED_FIELDS.has(field),
  );
  return [...changed].sort().map((field) => ({
    field,
    before: displayConfigValue(field, configFieldSnapshotValue(before, field)),
    after: displayConfigValue(field, configFieldSnapshotValue(after, field)),
  }));
}

function layerTextsForBefore(prep: PreparedMigration): SimulatedLayerTexts {
  const prismText = existsSync(prep.paths.prismTomlPath)
    ? readFileSync(prep.paths.prismTomlPath, "utf8")
    : null;
  return {
    prismToml: prismText,
    dotEnv: prep.inventory.envText ?? null,
    configToml: prep.inventory.tomlText ?? null,
  };
}

function layerTextsForAfter(build: MigrateBuild): SimulatedLayerTexts {
  return {
    prismToml: desiredPrismToml(build),
    dotEnv: serializeMigratedEnv(build.envOut, build.commentedDefaults),
    configToml: serializeMigratedToml(build.tomlOut),
  };
}

function serializePinnedValue(value: ConfigSnapshotValue | undefined): string | null {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- closed ConfigSnapshotValue union: only numeric/boolean scalars can be pinned into config.toml.
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- closed ConfigSnapshotValue union: booleans serialize as TOML booleans.
  if (typeof value === "boolean") return String(value);
  return null;
}

/**
 * Materialize the pre-migration effective values of Tier 1 derived keys as
 * explicit `config.toml` pins, so activating `prism.toml` cannot silently
 * shift the effective AppConfig. Runs iteratively because one pin can unlock
 * another derivation (e.g. a pinned ticket floor feeds the round-trip model).
 */
// oxlint-disable-next-line complexity -- iterative before/after snapshot passes with guarded tier-1 pin writes.
async function preserveTier1DerivedValues(prep: PreparedMigration): Promise<PreparedMigration> {
  // v2→v3 is the layout-only step that activates Tier 1 derivations; older
  // breaking paths (v0/v1 yaml) keep their existing explicit-ack flow.
  if (prep.fromVersion !== 2) return prep;
  let build = prep.build;
  let before: AppConfig;
  try {
    before = await snapshotForTexts(layerTextsForBefore(prep), prep.paths.configDir);
  } catch {
    return prep;
  }
  const pinned = new Map<string, string>();
  const pinKey = (envKey: string, value: string | null): void => {
    if (value === null) return;
    if (build.tomlOut.has(envKey) || build.envOut.has(envKey) || build.prismOut.has(envKey)) {
      return;
    }
    build.tomlOut.set(envKey, value);
    pinned.set(envKey, value);
  };
  // Runtime-policy outputs that Tier 0 activates but that change behavior even
  // when the loaded values match (T1-14 volatility-scaled trailing stop, T1-13
  // measured exit-impact cap): pin their pre-migration effective values so the
  // explicit-pin branches keep the v2 policy byte-for-byte.
  pinKey(
    "TRAILING_STOP_PCT",
    serializePinnedValue(configFieldSnapshotValue(before, "trailingStopPct")),
  );
  pinKey(
    "EXIT_IMPACT_MAX_PCT",
    serializePinnedValue(configFieldSnapshotValue(before, "exitImpactMaxPct")) ?? "0.05",
  );
  for (let pass = 0; pass < 4; pass += 1) {
    let after: AppConfig;
    try {
      after = await snapshotForTexts(layerTextsForAfter(build), prep.paths.configDir);
    } catch {
      return prep;
    }
    const deltas = diffConfigSnapshots(before, after);
    if (deltas.length === 0) break;
    let added = false;
    for (const delta of deltas) {
      const envKey = TIER1_DERIVED_FIELD_ENV_KEYS.get(delta.field);
      if (envKey === undefined || TIER0_ENV_KEYS.includes(envKey)) continue;
      if (pinned.has(envKey)) continue;
      const value = serializePinnedValue(configFieldSnapshotValue(before, delta.field));
      if (value === null) continue;
      pinKey(envKey, value);
      added = true;
    }
    if (!added) break;
  }
  if (pinned.size === 0) return prep;
  const pinnedKeys = new Set(pinned.keys());
  const pinMoves: MigrateMove[] = [...pinned].map(([key]) => ({
    key,
    from: "tier1-derived",
    to: "config.toml",
    via: "tier1-preserve",
  }));
  // A pinned key is no longer a dropped default: keep the plan and the .env
  // commented-default block consistent with the explicit config.toml pin.
  const plan: MigratePlan = {
    ...build.plan,
    move: [...build.plan.move.filter((move) => !pinnedKeys.has(move.key)), ...pinMoves],
    drop: build.plan.drop.filter((drop) => !pinnedKeys.has(drop.key)),
  };
  const commentedDefaults = build.commentedDefaults.filter(
    (entryDefault) => !pinnedKeys.has(entryDefault.key),
  );
  build = { ...build, plan, commentedDefaults, changes: build.changes + pinned.size };
  return { ...prep, build };
}

async function snapshotForTexts(texts: SimulatedLayerTexts, configDir: string): Promise<AppConfig> {
  const env = envFromLayerTexts(texts, configDir);
  return Effect.runPromise(loadConfigSnapshot(env));
}

/**
 * Load the effective AppConfig before migration and after the simulated v3
 * layout (prism.toml + slimmed .env/config.toml) and return every field delta.
 */
async function computeMigrateEquivalence(
  opts: MigrateOptions,
  prepared?: PreparedMigration,
): Promise<MigrateEquivalenceReport> {
  const prep = prepared ?? prepareMigration(opts);
  if (prep.fromVersion >= CURRENT_CONFIG_VERSION) {
    return { equivalent: true, deltaCount: 0, deltas: [], error: null };
  }
  try {
    const before = await snapshotForTexts(layerTextsForBefore(prep), prep.paths.configDir);
    const after = await snapshotForTexts(layerTextsForAfter(prep.build), prep.paths.configDir);
    const deltas = diffConfigSnapshots(before, after);
    return {
      equivalent: deltas.length === 0,
      deltaCount: deltas.length,
      deltas,
      error: null,
    };
  } catch (err) {
    return {
      equivalent: false,
      deltaCount: 0,
      deltas: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Async migrate flow used by the CLI: verifies equivalence and can gate apply. */
export async function runMigrateVerified(opts: MigrateOptions = {}): Promise<MigrateReport> {
  const prepared = prepareMigration(opts);
  assertMigrateAllowed(
    prepared.build,
    opts,
    prepared.fromVersion,
    prepared.dryRun,
    prepared.alreadyMigrated,
  );
  const prep = await preserveTier1DerivedValues(prepared);
  const equivalence =
    prep.fromVersion < CURRENT_CONFIG_VERSION
      ? await computeMigrateEquivalence(opts, prep)
      : undefined;
  if (
    opts.verifyEquivalent === true &&
    !prep.dryRun &&
    equivalence !== undefined &&
    !equivalence.equivalent &&
    opts.force !== true
  ) {
    if (equivalence.error !== null) {
      throw new MigrateRefusedError(
        `Refusing to migrate: equivalence verification failed (${equivalence.error}).`,
      );
    }
    const lines = equivalence.deltas.map((d) => `  - ${d.field}: ${d.before} -> ${d.after}`);
    throw new MigrateRefusedError(
      [
        "Refusing to migrate: the effective AppConfig would change after v2→v3 migration.",
        ...lines,
        "Review the deltas with --dry-run --verify-equivalent, or pass --force to apply anyway.",
      ].join("\n"),
    );
  }
  const base = finishPreparedMigration(prep, opts);
  const report: MigrateReport = equivalence !== undefined ? { ...base, equivalence } : base;
  return report;
}

function formatMigrateJson(report: MigrateReport): string {
  const plan = {
    fromVersion: report.plan.fromVersion,
    toVersion: report.plan.toVersion,
    breaking: report.plan.breaking,
    breakingChanges: report.plan.breakingChanges,
    requiresManualAcknowledge: report.plan.requiresManualAcknowledge,
    acknowledged: report.plan.acknowledged,
    move: report.plan.move,
    drop: report.plan.drop,
    quarantine: report.plan.quarantine,
    warnings: report.plan.warnings,
    conflicts: report.plan.conflicts,
  };
  const planWithPrism =
    report.plan.prism === undefined ? plan : { ...plan, prism: report.plan.prism };
  const base = {
    plan: planWithPrism,
    applied: report.applied,
    alreadyMigrated: report.alreadyMigrated,
    backups: report.backups,
  };
  const payload =
    report.equivalence === undefined ? base : { ...base, equivalence: report.equivalence };
  return JSON.stringify(payload, null, 2);
}

function migrateMoveLines(plan: MigratePlan): string[] {
  const lines: string[] = [];
  for (const m of plan.move) {
    const renamed = m.renamedFrom ? ` (renamed from ${m.renamedFrom})` : "";
    const tomlKey = m.tomlKey ? ` [${m.tomlKey}]` : "";
    const via = m.via ? ` [via: ${m.via}]` : "";
    lines.push(`  ${m.key}: ${m.from} -> ${m.to}${tomlKey}${renamed}${via}`);
  }
  return lines;
}

function prismPlanLines(prism: MigratePrismPlan): string[] {
  const lines: string[] = [`  preset: ${prism.preset} (rpc.provider: ${prism.provider})`];
  for (const [tomlKey, value] of Object.entries(prism.values).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    lines.push(`  ${tomlKey} = ${value}`);
  }
  return lines;
}

function sectionedLines(title: string, itemLines: ReadonlyArray<string>): string[] {
  return itemLines.length > 0 ? [title, ...itemLines] : [];
}

function equivalenceLines(equivalence: MigrateEquivalenceReport): string[] {
  if (equivalence.error !== null) {
    return ["Equivalence check: FAILED", `  error: ${equivalence.error}`];
  }
  if (equivalence.equivalent) {
    return ["Equivalence check: OK — effective AppConfig is identical before and after migration."];
  }
  return [
    `Equivalence check: ${equivalence.deltaCount} effective key delta(s) detected:`,
    ...equivalence.deltas.map((d) => `  ${d.field}: ${d.before} -> ${d.after}`),
  ];
}

function formatMigrateHuman(report: MigrateReport): string {
  const { plan } = report;
  const lines: string[] = [
    `Config migration plan: v${plan.fromVersion} -> v${plan.toVersion}${plan.breaking ? " (BREAKING)" : ""}`,
  ];
  if (plan.breakingChanges.length > 0) {
    lines.push("Breaking changes:");
    for (const c of plan.breakingChanges) lines.push(`  - ${c}`);
  }
  lines.push(...sectionedLines("Move:", migrateMoveLines(plan)));
  if (plan.prism !== undefined) {
    lines.push(...sectionedLines("Tier 0 prism.toml:", prismPlanLines(plan.prism)));
  }
  lines.push(
    ...sectionedLines(
      "Conflicts (resolved in favour of explicit env value):",
      plan.conflicts.map(
        (c) => `  ${c.key}: .env=${c.envValue} vs config.toml=${c.tomlValue} -> ${c.resolved}`,
      ),
    ),
  );
  lines.push(
    ...sectionedLines(
      "Drop:",
      plan.drop.map((d) => `  ${d.key} — ${d.reason}`),
    ),
  );
  lines.push(
    ...sectionedLines(
      "Quarantine (excluded, never carried over):",
      plan.quarantine.map((q) => `  ${q.key} — ${q.reason}`),
    ),
  );
  lines.push(
    ...sectionedLines(
      "Warnings:",
      plan.warnings.map((w) => `  ${w}`),
    ),
  );
  if (report.equivalence !== undefined) {
    lines.push(...equivalenceLines(report.equivalence));
  }
  if (report.alreadyMigrated) lines.push("Already migrated — nothing to do.");
  else if (report.applied)
    lines.push(`Applied. Backups: ${report.backups.join(", ") || "(none needed)"}`);
  lines.push("Next steps: prism config show · prism doctor · restart the engine to apply.");
  return lines.join("\n");
}

export function formatMigrateReport(
  report: MigrateReport,
  opts: { readonly json?: boolean } = {},
): string {
  return opts.json === true ? formatMigrateJson(report) : formatMigrateHuman(report);
}
