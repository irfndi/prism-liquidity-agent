/**
 * Config layer helpers: key registry lookups, layer loading, show-row
 * provenance, and display-only config-conflict warnings.
 */
import { existsSync, readFileSync } from "node:fs";
import { Effect, Layer } from "effect";
import {
  configTomlPath,
  configValueContainsSecret,
  isEnvOnlyConfigTomlKey,
  loadConfigTomlValues,
  parseDotEnvText,
  PROCESS_ENV_AT_STARTUP,
  redactConfigValue,
  resolveConfigKeySource,
  type ConfigLayerMaps,
} from "../../engine/config-toml.js";
import { DbLive } from "../../engine/db-service.js";
import { DbService } from "../../engine/services.js";
import { getPrismConfigDir, getPrismDbPath, getPrismEnvPath } from "../../engine/paths.js";
import {
  DB_CONFIG_KEYS,
  DB_CONFIG_PREFIX,
  dbConfigKey,
  findDbConfigSpec,
} from "../../engine/db-config.js";
import {
  diagnoseEntryCapConflicts,
  formatEntryCapConflict,
} from "../../engine/config-conflicts.js";
import {
  parseConfigBoolean,
  KNOWN_CONFIG_KEYS,
  configDefaultFor,
  INTENTIONAL_EMPTY_KEYS,
  CAPITAL_TIER_VALUES,
  CAPITAL_TIER_SIZING_KEYS,
  capitalTierSizingValue,
  resolveCapitalTier,
  type CapitalTier,
} from "../../engine/config-service.js";
import { suggestConfigKey } from "../../engine/config/fields.js";
import { inspectConfigVersion } from "../../engine/config/version-status.js";

export const FALLEN_ANGEL_PREREQ_MESSAGE =
  "FALLEN_ANGEL_ENABLED has no effect until ENABLE_POOL_DISCOVERY=true (paper) or AUTONOMOUS_TOKEN_MODE!=off";

export function buildLayer(): Layer.Layer<DbService, never, never> {
  return DbLive(process.env.SQLITE_DB_PATH ?? getPrismDbPath());
}

function knownKeySet(): ReadonlySet<string> {
  return new Set<string>([...KNOWN_CONFIG_KEYS, ...DB_CONFIG_KEYS.map((s) => s.envKey)]);
}

export function isKnownConfigKey(key: string): boolean {
  return knownKeySet().has(key) || findDbConfigSpec(key) !== undefined;
}

/** Nearest known key by edit distance (typo suggestion), or undefined when too far. */
export function nearestKnownKey(
  key: string,
  candidates: ReadonlyArray<string> = [...knownKeySet()],
): string | undefined {
  return suggestConfigKey(key, candidates);
}

export function unknownKey(envKey: string): void {
  if (isKnownConfigKey(envKey)) {
    console.error(
      `${envKey} is a known config key but is not DB-settable — set it in config.toml or .env.`,
    );
    console.error(`DB-settable keys: ${DB_CONFIG_KEYS.map((s) => s.envKey).join(", ")}`);
  } else {
    const suggestion = nearestKnownKey(envKey);
    console.error(
      `Unknown config key: ${envKey}${suggestion ? ` — did you mean ${suggestion}?` : ""} (not read by engine)`,
    );
    console.error("Run 'prism config show' to see known keys across all layers.");
  }
  process.exitCode = 1;
}

/** Human-readable layer source with the actual file path where there is one. */
export function layerFileFor(source: string): string {
  switch (source) {
    case "env":
      return "process environment";
    case ".env":
      return getPrismEnvPath();
    case "config.toml":
      return configTomlPath(getPrismConfigDir());
    case "db":
      return getPrismDbPath();
    default:
      return source;
  }
}

export function configMeta() {
  const version = inspectConfigVersion();
  return {
    configDir: getPrismConfigDir(),
    envPath: getPrismEnvPath(),
    configTomlPath: configTomlPath(getPrismConfigDir()),
    dbPath: getPrismDbPath(),
    precedence: ["env", ".env", "config.toml", "db", "default"],
    configVersion: {
      detected: version.detectedVersion,
      expected: version.currentVersion,
      state: version.state,
      migrationRequired: version.migrationRequired,
      legacyYaml: version.legacyYamlPresent,
      warning: version.warning,
      commands: version.commands,
    },
  };
}

export function loadFileLayerMaps() {
  const envPath = getPrismEnvPath();
  const dotEnv = existsSync(envPath)
    ? parseDotEnvText(readFileSync(envPath, "utf8"))
    : new Map<string, string>();
  const tomlLayer = loadConfigTomlValues(getPrismConfigDir());
  // Mirror the runtime TOML layer: env-only keys and credential-bearing
  // values are refused by the engine, so they must not appear as the
  // effective value in `config show/get`.
  const toml = new Map<string, string>();
  const tomlWarnings = [...tomlLayer.warnings];
  for (const [key, value] of tomlLayer.values) {
    if (isEnvOnlyConfigTomlKey(key) || configValueContainsSecret(value)) {
      tomlWarnings.push(`${key} is refused by the engine at runtime — not an effective value`);
      continue;
    }
    toml.set(key, value);
  }
  return { dotEnv, toml, tomlWarnings };
}

export function buildLayerMaps() {
  return Effect.gen(function* () {
    const db = yield* DbService;
    const { dotEnv, toml, tomlWarnings } = loadFileLayerMaps();
    // One batch query for every DB-settable override (`WHERE key LIKE 'config.%'`)
    // instead of 136 sequential point lookups on every show/get/list.
    const rows = yield* db
      .getMetadataByPrefix(DB_CONFIG_PREFIX)
      .pipe(Effect.catch(() => Effect.succeed(new Map<string, string>())));
    const dbMap = new Map<string, string>();
    for (const spec of DB_CONFIG_KEYS) {
      const value = rows.get(dbConfigKey(spec.envKey));
      if (value !== undefined) dbMap.set(spec.envKey, value);
    }
    return { dotEnv, toml, db: dbMap, tomlWarnings };
  });
}

export function layerMapsOf(built: {
  dotEnv: ReadonlyMap<string, string>;
  toml: ReadonlyMap<string, string>;
  db: ReadonlyMap<string, string>;
}): ConfigLayerMaps {
  return { rawEnv: PROCESS_ENV_AT_STARTUP, dotEnv: built.dotEnv, toml: built.toml, db: built.db };
}

export interface ShowRow {
  readonly key: string;
  readonly source: string | null;
  readonly shadowed: ReadonlyArray<string>;
  readonly display: string | null;
  readonly known: boolean;
  readonly defaultValue: string | undefined;
  /** Per-layer provenance (redacted) when `--sources`/JSON asks for it. */
  readonly provenance?: ShowProvenance | undefined;
}

export interface ShowProvenance {
  readonly env: string | null;
  readonly dotEnv: string | null;
  readonly toml: string | null;
  readonly db: string | null;
  readonly tier: string | null;
  readonly resolved: string;
  readonly default: string | null;
}

const PROVENANCE_LAYER_NAMES = ["env", ".env", "config.toml", "db"] as const;

function layerValueOrNull(
  key: string,
  raw: string | undefined,
  isIntentionalEmpty: boolean,
): string | null {
  if (raw === undefined) return null;
  if (raw === "" && !isIntentionalEmpty) return null;
  return redactConfigValue(key, raw);
}

function parseCapitalTier(raw: string): CapitalTier {
  return CAPITAL_TIER_VALUES.find((value) => value === raw) ?? "manual";
}

/**
 * Empty string means "unset" for every key except the intentional-empty
 * allowlist (matching the runtime loaders). Without this `config show` reports
 * an empty env value while the engine actually uses the next layer (or the
 * tier), so the command would lie about the running config.
 */
function normalizedLayerValue(key: string, value: string | null): string | null {
  if (value === null) return null;
  if (value === "" && !INTENTIONAL_EMPTY_KEYS.has(key)) return null;
  return value;
}

function effectiveCapitalTier(layers: ConfigLayerMaps): Exclude<CapitalTier, "auto"> {
  const raw =
    normalizedLayerValue("CAPITAL_TIER", resolveConfigKeySource("CAPITAL_TIER", layers).value) ??
    "manual";
  const tier = parseCapitalTier(raw);
  const paperTrading = (() => {
    const value = normalizedLayerValue(
      "PAPER_TRADING",
      resolveConfigKeySource("PAPER_TRADING", layers).value,
    );
    return value === null ? true : (parseConfigBoolean(value) ?? true);
  })();
  const paperPortfolioUsd = (() => {
    const value = normalizedLayerValue(
      "PAPER_PORTFOLIO_USD",
      resolveConfigKeySource("PAPER_PORTFOLIO_USD", layers).value,
    );
    // Number("") is 0, which would select `micro`; the runtime loader treats
    // empty as unset and falls back to the documented $10,000 default.
    if (value === null || value.trim() === "") return 10_000;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : 10_000;
  })();
  return resolveCapitalTier(tier, paperTrading, paperPortfolioUsd);
}

function tierValueFor(
  key: string,
  resolvedValue: string | null,
  tier: Exclude<CapitalTier, "auto">,
): string | null {
  if (normalizedLayerValue(key, resolvedValue) !== null) return null;
  return capitalTierSizingValue(key, tier);
}

function provenanceFor(
  key: string,
  layers: ConfigLayerMaps,
  tier: Exclude<CapitalTier, "auto">,
): ShowProvenance {
  const isIntentionalEmpty = INTENTIONAL_EMPTY_KEYS.has(key);
  const resolved = resolveConfigKeySource(key, layers);
  const effectiveValue = normalizedLayerValue(key, resolved.value);
  const tierValue = tierValueFor(key, resolved.value, tier);
  return {
    env: layerValueOrNull(key, layers.rawEnv?.[key], isIntentionalEmpty),
    dotEnv: layerValueOrNull(key, layers.dotEnv?.get(key), isIntentionalEmpty),
    toml: layerValueOrNull(key, layers.toml?.get(key), isIntentionalEmpty),
    db: layerValueOrNull(key, layers.db?.get(key), isIntentionalEmpty),
    tier: tierValue === null ? null : redactConfigValue(key, tierValue),
    resolved:
      effectiveValue !== null
        ? (resolved.source ?? "default")
        : tierValue === null
          ? "default"
          : "tier",
    default: configDefaultFor(key) ?? null,
  };
}

export function provenanceLayers(provenance: ShowProvenance): string[] {
  const values = [provenance.env, provenance.dotEnv, provenance.toml, provenance.db];
  const layers: string[] = PROVENANCE_LAYER_NAMES.filter((_, index) => values[index] !== null);
  if (provenance.tier !== null) layers.push("tier");
  return layers;
}

function showRowFor(
  key: string,
  layers: ConfigLayerMaps,
  tier: Exclude<CapitalTier, "auto">,
  includeProvenance = false,
): ShowRow {
  const resolved = resolveConfigKeySource(key, layers);
  const effectiveValue = normalizedLayerValue(key, resolved.value);
  const tierValue = tierValueFor(key, resolved.value, tier);
  const row: ShowRow = {
    key,
    source:
      effectiveValue !== null ? (resolved.source ?? null) : tierValue !== null ? "tier" : null,
    shadowed: resolved.shadowed,
    display:
      effectiveValue !== null
        ? redactConfigValue(key, effectiveValue)
        : tierValue !== null
          ? redactConfigValue(key, tierValue)
          : null,
    known: isKnownConfigKey(key),
    defaultValue: configDefaultFor(key),
  };
  return includeProvenance ? { ...row, provenance: provenanceFor(key, layers, tier) } : row;
}

export function buildShowRows(
  built: {
    dotEnv: ReadonlyMap<string, string>;
    toml: ReadonlyMap<string, string>;
    db: ReadonlyMap<string, string>;
  },
  onlyKey?: string,
  includeProvenance = false,
): ShowRow[] {
  const layers = layerMapsOf(built);
  const tier = effectiveCapitalTier(layers);
  if (onlyKey) return [showRowFor(onlyKey, layers, tier, includeProvenance)];
  // Universe: every key set in any layer, seeded from the known registry
  // (KNOWN_CONFIG_KEYS ∩ layers, not just DB specs) plus unknown layer keys
  // (marked "not read by engine" so typos are visible instead of silent).
  const universe = new Set<string>([
    ...built.dotEnv.keys(),
    ...built.toml.keys(),
    ...built.db.keys(),
  ]);
  for (const key of KNOWN_CONFIG_KEYS) {
    if (PROCESS_ENV_AT_STARTUP[key] !== undefined) universe.add(key);
  }
  // Tier-derived sizing is part of the running config even when no layer
  // supplies it; include it so the full output matches `--key MAX_ENTRY_SIZE_USD`
  // (explicit layer values still win in showRowFor).
  if (tier !== "manual") {
    for (const key of CAPITAL_TIER_SIZING_KEYS) universe.add(key);
  }
  return [...universe].sort().map((key) => showRowFor(key, layers, tier, includeProvenance));
}

function layerNumber(key: string, layers: ConfigLayerMaps, fallback: number): number {
  const raw = resolveConfigKeySource(key, layers).value;
  if (raw === null) return fallback;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Numeric layer value normalized with the runtime `validatedNumber` bounds. */
function layerNumberClamped(
  key: string,
  layers: ConfigLayerMaps,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = resolveConfigKeySource(key, layers).value;
  if (raw === null) return fallback;
  const trimmed = raw.trim();
  if (trimmed === "") return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  if (parsed < min) return min;
  if (parsed > max) return max;
  return parsed;
}

function layerBoolean(key: string, layers: ConfigLayerMaps, fallback: boolean): boolean {
  const raw = resolveConfigKeySource(key, layers).value;
  if (raw === null) return fallback;
  return parseConfigBoolean(raw) ?? fallback;
}

/** The configured CAPITAL_TIER, defaulting to `manual` (no preset applied). */
function capitalTierFromLayers(layers: ConfigLayerMaps): CapitalTier {
  const raw = resolveConfigKeySource("CAPITAL_TIER", layers).value?.trim();
  const known = CAPITAL_TIER_VALUES.find((value) => value === raw);
  return known ?? "manual";
}

/**
 * The dollar ceiling the runtime will actually use: an explicit
 * MAX_ENTRY_SIZE_USD when the operator set one, otherwise the CAPITAL_TIER
 * preset's value (the tier overrides the loader default), otherwise the loader
 * default. Without the tier step this warning compares against a maximum the
 * engine will never apply and can report a conflict that does not exist.
 */
function effectiveMaxEntrySizeUsd(layers: ConfigLayerMaps): number {
  const explicit = resolveConfigKeySource("MAX_ENTRY_SIZE_USD", layers).value;
  if (explicit !== null) {
    const parsed = Number(explicit.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  const tier = resolveCapitalTier(
    capitalTierFromLayers(layers),
    layerBoolean("PAPER_TRADING", layers, true),
    layerNumber("PAPER_PORTFOLIO_USD", layers, 10_000),
  );
  const tierValue = capitalTierSizingValue("MAX_ENTRY_SIZE_USD", tier);
  if (tierValue !== null) {
    const parsed = Number(tierValue);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 10_000;
}

/** Entry-size config-conflict warning over raw layer values (display only). */
export function entryCapShowWarning(layers: ConfigLayerMaps): string | null {
  const minEntrySizeUsd = layerNumber("MIN_ENTRY_SIZE_USD", layers, 0);
  const minEntrySizePct = layerNumber("MIN_ENTRY_SIZE_PCT", layers, 0);
  const paperTrading = layerBoolean("PAPER_TRADING", layers, true);
  const paperPortfolioUsd = layerNumber("PAPER_PORTFOLIO_USD", layers, 10_000);
  const conflicts = diagnoseEntryCapConflicts({
    entrySizeFloorUsd: layerNumber("ENTRY_SIZE_FLOOR_USD", layers, 10),
    minEntrySizeUsd,
    minEntrySizePct,
    maxOpenPositions: layerNumber("MAX_OPEN_POSITIONS", layers, 3),
    maxEntrySizeUsd: effectiveMaxEntrySizeUsd(layers),
    maxEntrySizePct: layerNumber("MAX_ENTRY_SIZE_PCT", layers, 0.05),
    maxPerPoolAllocationPct: layerNumber("MAX_PER_POOL_ALLOCATION_PCT", layers, 0.4),
    equityUsd: paperTrading ? paperPortfolioUsd : undefined,
    hotWindowEnabled: layerBoolean("HOT_WINDOW_ENABLED", layers, false),
    hotWindowEntrySizeUsd: layerNumber("HOT_WINDOW_ENTRY_SIZE_USD", layers, 30),
    hotWindowMinSharePct: layerNumber("HOT_WINDOW_MIN_SHARE_PCT", layers, 0.005),
    hotWindowMaxSharePct: layerNumber("HOT_WINDOW_MAX_SHARE_PCT", layers, 0.05),
    hotWindowMinPoolTvlUsd: layerNumber("HOT_WINDOW_MIN_POOL_TVL_USD", layers, 500),
    hotWindowMaxPoolTvlUsd: layerNumber("HOT_WINDOW_MAX_POOL_TVL_USD", layers, 25_000),
    launchScanEnabled: layerBoolean("LAUNCH_SCAN_ENABLED", layers, false),
    launchExecutionEnabled: layerBoolean("LAUNCH_EXECUTION_ENABLED", layers, false),
    launchPositionMaxSizeUsd: layerNumber("LAUNCH_POSITION_MAX_SIZE_USD", layers, 100),
    mintAuthorityRunnerEnabled: layerBoolean(
      "MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER",
      layers,
      false,
    ),
    mintAuthorityRunnerMaxSizeUsd: layerNumber(
      "MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD",
      layers,
      25,
    ),
    // Runtime bounds mirror engine/config/sections/strategy.ts:
    // validatedNumber("MIN_RANGE_HALF_WIDTH_PCT", 0, 5, 50).
    minRangeHalfWidthPct: layerNumberClamped("MIN_RANGE_HALF_WIDTH_PCT", layers, 5, 0, 50),
  });
  if (conflicts.length === 0) return null;
  return conflicts.map(formatEntryCapConflict).join(" | ");
}

/** Fallen-angel prerequisite warning over raw layer values (display only). */
export function fallenAngelShowWarning(layers: ConfigLayerMaps): string | null {
  const fallen = resolveConfigKeySource("FALLEN_ANGEL_ENABLED", layers);
  if (fallen.value === null || parseConfigBoolean(fallen.value) !== true) return null;
  const discovery = resolveConfigKeySource("ENABLE_POOL_DISCOVERY", layers);
  const paper = resolveConfigKeySource("PAPER_TRADING", layers);
  const autonomous = resolveConfigKeySource("AUTONOMOUS_TOKEN_MODE", layers);
  const discoveryOn =
    discovery.value !== null &&
    parseConfigBoolean(discovery.value) === true &&
    (paper.value === null || parseConfigBoolean(paper.value) !== false);
  const autonomousOn = autonomous.value !== null && autonomous.value.trim().toLowerCase() !== "off";
  return discoveryOn || autonomousOn ? null : FALLEN_ANGEL_PREREQ_MESSAGE;
}
