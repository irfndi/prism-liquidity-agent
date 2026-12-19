import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { Effect, Layer } from "effect";
import { PublicKey } from "@solana/web3.js";
import {
  configTomlPath,
  configValueContainsSecret,
  configYamlPath,
  isSecretConfigKey,
  isUrlConfigKey,
  loadConfigTomlValues,
  parseConfigTomlText,
  parseLegacyConfigYamlText,
  parseDotEnvText,
  PROCESS_ENV_AT_STARTUP,
  redactConfigValue,
  resolveConfigKeySource,
  isEnvOnlyConfigTomlKey,
  type ConfigLayerMaps,
} from "../engine/config-toml.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { getPrismConfigDir, getPrismDbPath, getPrismEnvPath } from "../engine/paths.js";
import {
  DB_CONFIG_KEYS,
  DB_CONFIG_PREFIX,
  dbConfigKey,
  findDbConfigSpec,
  parseDbConfigValue,
  type DbConfigSpec,
} from "../engine/db-config.js";
import { diagnoseEntryCapConflicts, formatEntryCapConflict } from "../engine/config-conflicts.js";
import {
  parseConfigBoolean,
  KNOWN_CONFIG_KEYS,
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
  CAPITAL_TIER_VALUES,
  CAPITAL_TIER_SIZING_KEYS,
  capitalTierSizingValue,
  resolveCapitalTier,
  type CapitalTier,
  type ConfigMigrationStep,
} from "../engine/config-service.js";
import { suggestConfigKey } from "../engine/config/fields.js";

/**
 * `prism config` — inspect and edit layered config.
 *
 * Precedence is env > .env > config.toml > DB > defaults. `.env` holds
 * secrets/RPC only; non-secret tuning lives in config.toml; DB-settable
 * toggles can also be written with `prism config set`.
 *
 * Only keys in the `DB_CONFIG_KEYS` allowlist are DB-settable — secrets,
 * wallet keys, RPC URLs and paths are never stored there.
 */

const FALLEN_ANGEL_PREREQ_MESSAGE =
  "FALLEN_ANGEL_ENABLED has no effect until ENABLE_POOL_DISCOVERY=true (paper) or AUTONOMOUS_TOKEN_MODE!=off";

function buildLayer(): Layer.Layer<DbService, never, never> {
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

function unknownKey(envKey: string): void {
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

function configMeta() {
  return {
    configDir: getPrismConfigDir(),
    envPath: getPrismEnvPath(),
    configTomlPath: configTomlPath(getPrismConfigDir()),
    dbPath: getPrismDbPath(),
    precedence: ["env", ".env", "config.toml", "db", "default"],
  };
}

function loadFileLayerMaps() {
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

function buildLayerMaps() {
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

function layerMapsOf(built: {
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

function provenanceLayers(provenance: ShowProvenance): string[] {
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

function buildShowRows(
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

function layerBoolean(key: string, layers: ConfigLayerMaps, fallback: boolean): boolean {
  const raw = resolveConfigKeySource(key, layers).value;
  if (raw === null) return fallback;
  return parseConfigBoolean(raw) ?? fallback;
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
    maxEntrySizeUsd: layerNumber("MAX_ENTRY_SIZE_USD", layers, 500),
    maxEntrySizePct: layerNumber("MAX_ENTRY_SIZE_PCT", layers, 0),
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

interface ShowMeta {
  readonly configDir: string;
  readonly envPath: string;
  readonly configTomlPath: string;
  readonly dbPath: string;
  readonly precedence: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

function printShowJson(rows: ReadonlyArray<ShowRow>, meta: ShowMeta): void {
  const entries = rows.map((r) => {
    const entry = {
      value: r.display,
      source: r.source,
      shadowed: r.shadowed,
      known: r.known,
      default: r.defaultValue ?? null,
    };
    const withProvenance =
      r.provenance !== undefined ? Object.assign(entry, { provenance: r.provenance }) : entry;
    const pair: readonly [string, typeof withProvenance] = [r.key, withProvenance];
    return pair;
  });
  console.log(JSON.stringify({ _meta: meta, ...Object.fromEntries(entries) }, null, 2));
}

function showRowSuffix(row: ShowRow): string {
  const shadow = row.shadowed.length > 0 ? ` [shadows: ${row.shadowed.join(", ")}]` : "";
  const dflt = row.defaultValue !== undefined ? `  (default: ${row.defaultValue})` : "";
  const unknown = row.known ? "" : "  — not read by engine";
  const layers =
    row.provenance !== undefined
      ? `  [set in: ${provenanceLayers(row.provenance).join(", ") || "default"}]`
      : "";
  return `${dflt}${shadow}${layers}${unknown}`;
}

function printShowHuman(
  rows: ReadonlyArray<ShowRow>,
  meta: ShowMeta,
  warnings: ReadonlyArray<string>,
): void {
  // Raw layer values are shown (not ConfigLive-typed mappings) with their
  // source, shadowed layers, and engine default where known.
  console.log(`Config dir:  ${meta.configDir}`);
  console.log(`.env:        ${meta.envPath}`);
  console.log(`config.toml: ${meta.configTomlPath}`);
  console.log(`DB:          ${meta.dbPath}`);
  console.log("Precedence:  env > .env > config.toml > DB > defaults");
  for (const warning of warnings) console.log(`⚠️  ${warning}`);
  if (rows.length === 0) {
    console.log("No config keys set in any layer (env/.env/config.toml/DB all empty).");
    return;
  }
  for (const r of rows) {
    const sourceLabel = r.source ?? "default";
    const shown = r.display ?? r.defaultValue ?? "<default>";
    console.log(`${r.key} = ${shown}  (from ${sourceLabel})${showRowSuffix(r)}`);
  }
}

const showCommand = new Command("show")
  .description("Show effective config across env/.env/config.toml/DB layers (secrets redacted)")
  .option("--json", "JSON output")
  .option("--sources", "include per-layer provenance (env/.env/config.toml/DB/default)")
  .option("--key <KEY>", "only this key")
  .action((opts: { json?: boolean; sources?: boolean; key?: string }) => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
        const rows = buildShowRows(built, opts.key, opts.sources === true);
        const warnings = [
          fallenAngelShowWarning(layerMapsOf(built)),
          entryCapShowWarning(layerMapsOf(built)),
        ].filter((warning): warning is string => warning !== null);
        const meta: ShowMeta = {
          ...configMeta(),
          warnings,
        };
        if (opts.json === true) printShowJson(rows, meta);
        else printShowHuman(rows, meta, warnings);
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to show config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

// ── Profile install ─────────────────────────────────────────────────────────

function bundledProfileDirs(opts: ProfileInstallOptions): string[] {
  const installDir =
    opts.installDir ??
    process.env.PRISM_INSTALL_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "..");
  return [join(opts.cwd ?? process.cwd(), "profiles"), join(installDir, "profiles")];
}

export interface ProfileInstallOptions {
  readonly dryRun?: boolean;
  readonly diff?: boolean;
  readonly force?: boolean;
  readonly configDir?: string;
  readonly envPath?: string;
  readonly cwd?: string;
  readonly installDir?: string;
}

export const YAML_PROFILE_REFUSAL =
  "config v2 uses TOML profiles; run prism config migrate --acknowledge-breaking to convert, or pass a .toml profile";

function isLegacyYamlProfilePath(arg: string): boolean {
  return arg.endsWith(".yaml") || arg.endsWith(".yml");
}

/** Resolve a profile arg: explicit path, else ./profiles/<name>, else <installDir>/profiles/<name>. */
export function resolveProfilePath(
  arg: string,
  opts: ProfileInstallOptions = {},
): string | undefined {
  if (isLegacyYamlProfilePath(arg)) return undefined;
  const variants = arg.endsWith(".toml") ? [arg] : [arg, `${arg}.toml`];
  const candidates: string[] = [];
  for (const v of variants) candidates.push(v);
  if (!arg.includes("/") && !arg.includes("\\")) {
    for (const dir of bundledProfileDirs(opts)) {
      for (const v of variants) candidates.push(join(dir, basename(v)));
    }
  }
  return candidates.find((c) => existsSync(c));
}

export function listBundledProfiles(opts: ProfileInstallOptions = {}): string[] {
  const names = new Set<string>();
  for (const dir of bundledProfileDirs(opts)) {
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".toml")) names.add(entry);
    }
  }
  return [...names].sort();
}

/** DRAFT profiles (first lines announce themselves) require --force to install. */
export function isDraftProfile(text: string): boolean {
  const head = text.split("\n").slice(0, 10).join("\n");
  return /DRAFT|NOT installed/i.test(head);
}

/** Validate profile values against the DB registry where a spec exists, plus pubkeys. */
export function validateProfileValues(values: ReadonlyMap<string, string>): string[] {
  const errors: string[] = [];
  for (const [key, value] of values) {
    const spec = findDbConfigSpec(key);
    if (spec) {
      const kind: string = spec.kind;
      if (kind === "boolean") {
        if (parseConfigBoolean(value) === undefined && parseDbConfigValue(spec, value) === null) {
          errors.push(`${key}: "${value}" is not a boolean (true/false/yes/no/on/off/1/0)`);
        }
      } else if (parseDbConfigValue(spec, value) === null) {
        errors.push(
          `${key}: "${value}" failed ${kind} validation (see prism config show for the key's kind/default)`,
        );
      }
    }
    if (key === "WATCHLIST_POOLS") {
      for (const entry of value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        try {
          new PublicKey(entry);
        } catch {
          errors.push(`WATCHLIST_POOLS entry is not a valid Solana public key: ${entry}`);
        }
      }
    }
  }
  return errors;
}

export function diffProfileValues(
  incumbent: ReadonlyMap<string, string>,
  incoming: ReadonlyMap<string, string>,
): string[] {
  const lines: string[] = [];
  for (const key of [...incoming.keys()].sort()) {
    const next = incoming.get(key)!;
    const current = incumbent.get(key);
    if (current === undefined) lines.push(`+ ${key}=${redactConfigValue(key, next)}`);
    else if (current !== next)
      lines.push(`~ ${key}: ${redactConfigValue(key, current)} -> ${redactConfigValue(key, next)}`);
  }
  return lines;
}

export interface ProfileInstallResult {
  readonly ok: boolean;
  readonly messages: ReadonlyArray<string>;
  readonly destPath: string | undefined;
  readonly backupPath: string | undefined;
  readonly resolvedPath: string | undefined;
  readonly dryRun: boolean;
}

type ProfileLoadResult =
  | {
      readonly ok: true;
      readonly resolved: string;
      readonly text: string;
      readonly values: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly error: string };

function unknownProfileKeyDetail(keys: ReadonlyArray<string>): string {
  return keys
    .map((k) => {
      const s = nearestKnownKey(k);
      return s ? `${k} (did you mean ${s}?)` : k;
    })
    .join(", ");
}

function profileKeyRefusal(values: ReadonlyMap<string, string>): string | undefined {
  const secretKeys = [...values.entries()]
    .filter(
      ([key, value]) =>
        isSecretConfigKey(key) || isUrlConfigKey(key) || configValueContainsSecret(value),
    )
    .map(([key]) => key);
  if (secretKeys.length > 0) {
    return `Refusing profile with secret-looking keys (keep secrets in .env only): ${secretKeys.join(", ")}`;
  }
  const unknownKeys = [...values.keys()].filter((k) => !isKnownConfigKey(k));
  if (unknownKeys.length > 0) {
    return `Refusing profile with unknown config keys (not read by engine): ${unknownProfileKeyDetail(unknownKeys)}`;
  }
  return undefined;
}

function loadAndValidateProfile(
  arg: string,
  opts: ProfileInstallOptions,
  messages: string[],
): ProfileLoadResult {
  if (isLegacyYamlProfilePath(arg)) {
    return { ok: false, error: YAML_PROFILE_REFUSAL };
  }
  const resolved = resolveProfilePath(arg, opts);
  if (!resolved) {
    const available = listBundledProfiles(opts);
    return {
      ok: false,
      error: `Profile not found: ${arg}\nAvailable bundled profiles: ${available.length > 0 ? available.join(", ") : "(none found)"}\nPass a path or a bare bundled profile name.`,
    };
  }
  const text = readFileSync(resolved, "utf8");
  const parsed = parseConfigTomlText(text);
  for (const w of parsed.warnings) messages.push(`[config-toml] ${w}`);
  const keyRefusal = profileKeyRefusal(parsed.values);
  if (keyRefusal !== undefined) {
    return { ok: false, error: keyRefusal };
  }
  const valueErrors = validateProfileValues(parsed.values);
  if (valueErrors.length > 0) {
    return { ok: false, error: `Profile values failed validation: ${valueErrors.join("; ")}` };
  }
  if (parsed.values.size === 0) {
    return { ok: false, error: "Profile contributed no config keys." };
  }
  if (isDraftProfile(text) && opts.force !== true) {
    return {
      ok: false,
      error:
        "Profile is marked DRAFT / NOT installed — refusing without --force. Pass --force to install it anyway.",
    };
  }
  return { ok: true, resolved, text, values: parsed.values };
}

function profilePaperGuardError(
  resolved: string,
  dotEnv: ReadonlyMap<string, string>,
  incumbent: ReadonlyMap<string, string>,
): string | undefined {
  // A paper-* profile must never silently land on a live box.
  if (!basename(resolved).startsWith("paper-")) return undefined;
  const effectivePaperRaw =
    process.env.PAPER_TRADING ?? dotEnv.get("PAPER_TRADING") ?? incumbent.get("PAPER_TRADING");
  if (parseConfigBoolean(effectivePaperRaw ?? "") === false) {
    return `Refusing to install paper profile ${basename(resolved)} while PAPER_TRADING=false (live). Switch to paper first or install a live profile.`;
  }
  return undefined;
}

function profileShadowLines(
  values: ReadonlyMap<string, string>,
  dotEnv: ReadonlyMap<string, string>,
  messages: string[],
): void {
  // Shadow report (higher layers win over config.toml) — before any write.
  const envShadowed = [...values.keys()]
    .filter((k) => PROCESS_ENV_AT_STARTUP[k] !== undefined || process.env[k] !== undefined)
    .sort();
  const dotEnvShadowed = [...values.keys()].filter((k) => dotEnv.has(k)).sort();
  if (envShadowed.length > 0) messages.push(`shadowed by env: ${envShadowed.join(", ")}`);
  if (dotEnvShadowed.length > 0) messages.push(`shadowed by .env: ${dotEnvShadowed.join(", ")}`);
}

function writeProfileFile(dest: string, text: string, messages: string[]): string | undefined {
  let backupPath: string | undefined;
  if (existsSync(dest)) {
    backupPath = `${dest}.bak.${Date.now()}`;
    writeFileSync(backupPath, readFileSync(dest, "utf8"), { mode: 0o600, flag: "wx" });
    chmodSync(backupPath, 0o600);
    messages.push(`Backup of incumbent profile: ${backupPath}`);
  }
  writeFileSync(dest, text, { mode: 0o600 });
  chmodSync(dest, 0o600);
  return backupPath;
}

function profileFailResult(
  messages: string[],
  opts: ProfileInstallOptions,
  error: string,
  resolvedPath?: string,
  destPath?: string,
): ProfileInstallResult {
  messages.push(error);
  return {
    ok: false,
    messages,
    dryRun: opts.dryRun === true || opts.diff === true,
    backupPath: undefined,
    resolvedPath,
    destPath,
  };
}

interface ProfileLayers {
  readonly dest: string;
  readonly dotEnv: Map<string, string>;
  readonly incumbent: ReadonlyMap<string, string>;
}

function loadProfileLayers(configDir: string, envPath: string): ProfileLayers {
  const dotEnv = existsSync(envPath)
    ? parseDotEnvText(readFileSync(envPath, "utf8"))
    : new Map<string, string>();
  return {
    dest: configTomlPath(configDir),
    dotEnv,
    incumbent: loadConfigTomlValues(configDir).values,
  };
}

function reportProfileDiff(
  resolved: string,
  dest: string,
  incumbent: ReadonlyMap<string, string>,
  values: ReadonlyMap<string, string>,
  messages: string[],
): void {
  messages.push(`Profile diff (${resolved} -> ${dest}):`);
  const diff = diffProfileValues(incumbent, values);
  if (diff.length === 0) messages.push("  (no changes vs incumbent config.toml)");
  for (const line of diff) messages.push(`  ${line}`);
}

export function runProfileInstall(
  arg: string,
  opts: ProfileInstallOptions = {},
): ProfileInstallResult {
  const messages: string[] = [];
  const load = loadAndValidateProfile(arg, opts, messages);
  if (!load.ok) return profileFailResult(messages, opts, load.error);
  const { resolved, text, values } = load;

  const configDir = opts.configDir ?? getPrismConfigDir();
  const envPath = opts.envPath ?? getPrismEnvPath();
  const { dest, dotEnv, incumbent } = loadProfileLayers(configDir, envPath);

  const paperError = profilePaperGuardError(resolved, dotEnv, incumbent);
  if (paperError) return profileFailResult(messages, opts, paperError, resolved, dest);

  profileShadowLines(values, dotEnv, messages);
  const dryRun = opts.dryRun === true || opts.diff === true;
  if (opts.diff === true) reportProfileDiff(resolved, dest, incumbent, values, messages);
  if (dryRun) {
    messages.push(
      `Dry run — would install ${resolved} -> ${dest} (${values.size} keys). No files written.`,
    );
    return {
      ok: true,
      messages,
      destPath: dest,
      resolvedPath: resolved,
      dryRun: true,
      backupPath: undefined,
    };
  }

  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const backupPath = writeProfileFile(dest, text, messages);
  messages.push(`Installed profile ${resolved} -> ${dest} (${values.size} keys).`);
  messages.push("Restart the engine to apply (config loads at startup). Secrets stay in .env.");
  return { ok: true, messages, destPath: dest, resolvedPath: resolved, dryRun: false, backupPath };
}

const profileCommand = new Command("profile")
  .description(
    "Install a TOML profile as <config-dir>/config.toml (non-secret strategy config; secrets stay in .env)",
  )
  .argument("<path>", "path to a TOML profile file, or a bare bundled profile name")
  .option("--dry-run", "Report shadow/diff and stop — write nothing")
  .option("--diff", "Print the key diff vs incumbent config.toml (implies --dry-run)")
  .option("--force", "Install a DRAFT-marked profile anyway")
  .addHelpText(
    "after",
    `
Format rules:
  Flat ENV-style keys only (SCAN_INTERVAL_MS = 60000). Nested sections are
  organizational. No secrets (API/WALLET keys) — those stay in .env.
  Unknown keys are refused with a nearest-match suggestion.
  Bare names resolve to ./profiles/<name> then <install-dir>/profiles/<name>.
  DRAFT / "NOT installed" profiles require --force.
  paper-* profiles refuse to install while PAPER_TRADING=false.
Opt-in lanes FALLEN_ANGEL / HOT_WINDOW / LAUNCH / RUNNER are profile-selected
only — enable via this profile or their MARKET_SCAN_*/LAUNCH_* flags.`,
  )
  .action((path: string, opts: { dryRun?: boolean; diff?: boolean; force?: boolean }) => {
    const result = runProfileInstall(path, {
      dryRun: opts.dryRun === true,
      diff: opts.diff === true,
      force: opts.force === true,
    });
    for (const line of result.messages) {
      if (
        line.startsWith("Refusing") ||
        line.startsWith("Profile values") ||
        line.startsWith("Profile not found") ||
        line.startsWith("Profile contributed") ||
        line.startsWith("Profile is marked") ||
        line.startsWith("config v2 uses TOML profiles")
      )
        console.error(line);
      else console.log(line);
    }
    if (!result.ok) process.exitCode = 1;
  });

const listCommand = new Command("list")
  .description("List DB-backed config overrides and which env vars shadow them")
  .action(() => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
        const layers = layerMapsOf(built);
        const rows = [...built.db.entries()].map(([key, value]) => ({ key, value }));
        if (rows.length === 0) {
          console.log("No DB-backed config overrides set.");
          console.log("Known keys (higher layers win when set):");
          for (const spec of DB_CONFIG_KEYS) {
            const resolved = resolveConfigKeySource(spec.envKey, layers);
            console.log(
              `  ${spec.envKey}${resolved.source !== null && resolved.source !== "db" ? `  (shadowed by ${resolved.source})` : ""}`,
            );
          }
          return;
        }
        console.log(
          "DB-backed config overrides (precedence: env > .env > config.toml > DB > defaults):",
        );
        for (const { key, value } of rows) {
          const resolved = resolveConfigKeySource(key, layers);
          console.log(
            `  ${key} = ${value}${resolved.source !== null && resolved.source !== "db" ? `  (SHADOWED by ${resolved.source})` : ""}`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to list config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

const getCommand = new Command("get")
  .description(
    "Show the effective value for any config key across env/.env/config.toml/DB layers (read-only; set stays allowlisted)",
  )
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .action((key: string) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
      console.error(`Invalid config key (ENV-style expected): ${key}`);
      process.exitCode = 1;
      return;
    }
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
        const resolved = resolveConfigKeySource(key, layerMapsOf(built));
        const dflt = configDefaultFor(key);
        if (resolved.source === null) {
          const knownNote = isKnownConfigKey(key) ? "" : "  (not read by engine)";
          console.log(`${key}=${dflt ?? "<default>"}  (from default)${knownNote}`);
        } else {
          console.log(
            `${key}=${redactConfigValue(key, resolved.value ?? "")}  (from ${resolved.source})`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to read config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

/** Clamp report for `config set`: null when the parsed value equals the raw number. */
export function clampMessage(
  spec: Pick<DbConfigSpec, "envKey" | "kind" | "min" | "max">,
  raw: string,
  parsed: string | number | boolean | ReadonlyArray<string>,
): string | null {
  if (spec.kind !== "number") return null;
  if (Object.prototype.toString.call(parsed) !== "[object Number]") return null;
  // SAFETY: The Object.prototype.toString tag check above establishes parsed is a number here.
  const parsedNum = parsed as number;
  const rawNum = Number(raw.trim());
  if (!Number.isFinite(rawNum) || rawNum === parsedNum) return null;
  if (spec.max !== undefined && rawNum > spec.max)
    return `Clamped ${spec.envKey} from ${raw.trim()} to max ${spec.max}.`;
  if (spec.min !== undefined && rawNum < spec.min)
    return `Clamped ${spec.envKey} from ${raw.trim()} to min ${spec.min}.`;
  return `Clamped ${spec.envKey} from ${raw.trim()} to ${parsedNum}.`;
}

const setCommand = new Command("set")
  .description("Set a DB-backed config override (env still wins if the env var is set)")
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .argument(
    "<VALUE>",
    "value to persist (boolean: true/false/yes/no/on/off/1/0/y/n; number: numeric; enum: one of the allowed values; string: raw text; pubkey-list: comma-separated public keys)",
  )
  .action((key: string, value: string) => {
    const spec = findDbConfigSpec(key);
    if (!spec) {
      unknownKey(key);
      return;
    }
    const kind: string = spec.kind;
    // Validate + clamp BEFORE writing so a malformed value is never persisted.
    // Boolean specs also accept the unified spellings (yes/no/on/off/y/n).
    const parsed =
      kind === "boolean"
        ? (parseConfigBoolean(value.trim()) ?? parseDbConfigValue(spec, value))
        : parseDbConfigValue(spec, value);
    if (parsed === null) {
      const expected =
        spec.kind === "boolean"
          ? "a boolean (true/false/yes/no/on/off/1/0/y/n)"
          : spec.kind === "enum"
            ? `one of: ${(spec.values ?? []).join(", ")}`
            : spec.kind === "number"
              ? "a finite number"
              : `a valid ${kind} value`;
      console.error(`Invalid value for ${key}: "${value}" (expected ${expected})`);
      process.exitCode = 1;
      return;
    }
    const stored = Array.isArray(parsed) ? parsed.join(",") : String(parsed);
    const clamp = clampMessage(spec, value, parsed);
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.setMetadata(dbConfigKey(key), stored);
        console.log(`Set ${key}=${stored} in DB.`);
        if (clamp) console.log(clamp);
        console.log("Note: the running engine loads config at startup — restart it to apply.");
        const { dotEnv, toml } = loadFileLayerMaps();
        const resolved = resolveConfigKeySource(key, {
          rawEnv: PROCESS_ENV_AT_STARTUP,
          dotEnv,
          toml,
          db: new Map([[key, stored]]),
        });
        if (resolved.source !== null && resolved.source !== "db") {
          console.warn(
            `Shadowed by ${resolved.source} (${layerFileFor(resolved.source)}) — the DB value applies only when that layer is unset.`,
          );
        }
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to set config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

const unsetCommand = new Command("unset")
  .description("Remove a DB-backed config override (defaults / env take over)")
  .argument("<KEY>", "env-style key, e.g. MIN_POOL_TVL_USD")
  .action((key: string) => {
    const spec = findDbConfigSpec(key);
    if (!spec) {
      unknownKey(key);
      return;
    }
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.deleteMetadata(dbConfigKey(key));
        console.log(`Unset ${key}.`);
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to unset config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });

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
}

export interface MigrateBuild {
  readonly plan: MigratePlan;
  readonly envOut: Map<string, string>;
  readonly tomlOut: Map<string, string>;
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
  readonly commentedDefaults: Array<{ key: string; value: string }>;
  readonly move: MigrateMove[];
  readonly drop: Array<{ key: string; reason: string }>;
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

export function buildMigratePlan(
  entries: ReadonlyArray<MigrateInventoryEntry>,
  opts: {
    readonly acknowledged?: boolean;
    readonly fromVersion?: number;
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
  };
  return {
    plan,
    envOut: acc.envOut,
    tomlOut: acc.tomlOut,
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
  /** Legacy incumbent `config.yaml`: inventoried when no `config.toml`
   *  exists, backed up on apply, then unlinked. */
  readonly yamlPath?: string | undefined;
}

export interface MigrateReport {
  readonly plan: MigratePlan;
  readonly applied: boolean;
  readonly backups: ReadonlyArray<string>;
  readonly alreadyMigrated: boolean;
}

/** Refusal carrying the documented exit code 2 (needs-ack / no-backup / broken chain). */
export class MigrateRefusedError extends Error {
  readonly exitCode = 2;
}

function backupFile(path: string, ts: number, backups: string[]): void {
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

function writeFile0600(path: string, content: string): void {
  writeFileSync(path, content, { mode: 0o600 });
  chmodSync(path, 0o600);
}

interface MigratePaths {
  readonly configDir: string;
  readonly envPath: string;
  readonly tomlPath: string;
  readonly yamlPath: string;
}

function resolveMigratePaths(opts: MigrateOptions): MigratePaths {
  const configDir = opts.configDir ?? getPrismConfigDir();
  return {
    configDir,
    envPath: opts.envPath ?? getPrismEnvPath(),
    tomlPath: opts.tomlPath ?? configTomlPath(configDir),
    yamlPath: opts.yamlPath ?? configYamlPath(configDir),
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

/** Secrets must never land in config.toml even if classification drifts. */
function moveSecretKeysToEnv(build: MigrateBuild): void {
  for (const key of build.tomlOut.keys()) {
    if (isSecretConfigKey(key)) {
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

function applyMigrate(
  build: MigrateBuild,
  paths: MigratePaths,
  inventory: MigrateInventory,
): ApplyMigrateResult {
  const ts = Date.now();
  mkdirSync(dirname(paths.envPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.tomlPath), { recursive: true, mode: 0o700 });
  mkdirSync(dirname(paths.yamlPath), { recursive: true, mode: 0o700 });
  moveSecretKeysToEnv(build);
  const backups: string[] = [];
  const envApplied = writeMigratedEnv(build, paths, inventory, ts, backups);
  const tuningApplied = replaceTuningFile(build, paths, ts, backups);
  return { applied: envApplied || tuningApplied, backups };
}

export function runMigrate(opts: MigrateOptions = {}): MigrateReport {
  const paths = resolveMigratePaths(opts);
  const inventory = readMigrateInventory(opts, paths);
  const fromVersion = detectInventoryVersion(inventory);
  const build = buildMigratePlan(inventory.entries, {
    acknowledged: opts.acknowledgeBreaking === true,
    fromVersion,
  });
  const dryRun = opts.dryRun === true;
  // An orphan legacy config.yaml beside a v2 .env marker still forces an
  // apply: the tuning file has not been converted to config.toml yet.
  const orphanYaml = existsSync(paths.yamlPath) && !existsSync(paths.tomlPath);
  const alreadyMigrated =
    !orphanYaml && build.changes === 0 && fromVersion >= CURRENT_CONFIG_VERSION;
  assertMigrateAllowed(build, opts, fromVersion, dryRun, alreadyMigrated);
  if (dryRun || alreadyMigrated) {
    return { plan: build.plan, applied: false, backups: [], alreadyMigrated };
  }
  const { applied, backups } = applyMigrate(build, paths, inventory);
  return { plan: build.plan, applied, backups, alreadyMigrated };
}

function formatMigrateJson(report: MigrateReport): string {
  return JSON.stringify(
    {
      plan: {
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
      },
      applied: report.applied,
      alreadyMigrated: report.alreadyMigrated,
      backups: report.backups,
    },
    null,
    2,
  );
}

function migrateMoveLines(plan: MigratePlan): string[] {
  const lines: string[] = [];
  for (const m of plan.move) {
    const renamed = m.renamedFrom ? ` (renamed from ${m.renamedFrom})` : "";
    const via = m.via ? ` [via: ${m.via}]` : "";
    lines.push(`  ${m.key}: ${m.from} -> ${m.to}${renamed}${via}`);
  }
  return lines;
}

function sectionedLines(title: string, itemLines: ReadonlyArray<string>): string[] {
  return itemLines.length > 0 ? [title, ...itemLines] : [];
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

// ── Rollback ────────────────────────────────────────────────────────────────

export interface ConfigBackupGroup {
  readonly timestamp: string;
  readonly envBackup?: string;
  readonly tomlBackup?: string;
  readonly yamlBackup?: string;
}

export function listConfigBackups(
  opts: {
    readonly configDir?: string | undefined;
    readonly envPath?: string | undefined;
    readonly tomlPath?: string | undefined;
    readonly yamlPath?: string | undefined;
  } = {},
): ConfigBackupGroup[] {
  const configDir = opts.configDir ?? getPrismConfigDir();
  const envPath = opts.envPath ?? getPrismEnvPath();
  const tomlPath = opts.tomlPath ?? configTomlPath(configDir);
  const yamlPath = opts.yamlPath ?? configYamlPath(configDir);
  const groups = new Map<
    string,
    { envBackup?: string; tomlBackup?: string; yamlBackup?: string }
  >();
  const scan = (filePath: string, kind: "envBackup" | "tomlBackup" | "yamlBackup"): void => {
    const dir = dirname(filePath);
    if (!existsSync(dir)) return;
    const prefix = `${basename(filePath)}.bak.`;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(prefix)) continue;
      const ts = entry.slice(prefix.length);
      const group = groups.get(ts) ?? {};
      group[kind] = join(dir, entry);
      groups.set(ts, group);
    }
  };
  scan(envPath, "envBackup");
  scan(tomlPath, "tomlBackup");
  scan(yamlPath, "yamlBackup");
  return [...groups.entries()]
    .map(([timestamp, g]) => ({ timestamp, ...g }))
    .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

export interface RollbackReport {
  readonly dryRun: boolean;
  readonly timestamp: string;
  readonly restored: ReadonlyArray<{ from: string; to: string }>;
  readonly safetyBackups: ReadonlyArray<string>;
  readonly version: number | undefined;
}

/** Complete = env backup + exactly one tuning-format backup (toml XOR yaml). */
function isCompleteBackupGroup(group: ConfigBackupGroup): boolean {
  if (group.envBackup === undefined) return false;
  const hasToml = group.tomlBackup !== undefined;
  const hasYaml = group.yamlBackup !== undefined;
  return hasToml !== hasYaml;
}

function chooseBackupGroup(
  groups: ReadonlyArray<ConfigBackupGroup>,
  timestamp: string | undefined,
): ConfigBackupGroup {
  if (timestamp !== undefined) {
    const found = groups.find((g) => g.timestamp === timestamp);
    if (found) return found;
    throw new MigrateRefusedError(
      `No backup set with timestamp "${timestamp}". Available: ${groups.map((g) => g.timestamp).join(", ")}`,
    );
  }
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i]!;
    if (isCompleteBackupGroup(group)) return group;
  }
  return groups[groups.length - 1]!;
}

function backupGroupVersion(chosen: ConfigBackupGroup): number | undefined {
  if (chosen.envBackup !== undefined) {
    return detectConfigVersion({ envText: readFileSync(chosen.envBackup, "utf8") });
  }
  const tuningBackup = chosen.tomlBackup ?? chosen.yamlBackup;
  if (tuningBackup !== undefined) {
    return detectConfigVersion({ tomlText: readFileSync(tuningBackup, "utf8") });
  }
  return undefined;
}

function backupGroupRestores(
  chosen: ConfigBackupGroup,
  envPath: string,
  tomlPath: string,
  yamlPath: string,
): Array<{ from: string; to: string }> {
  const restored: Array<{ from: string; to: string }> = [];
  if (chosen.envBackup) restored.push({ from: chosen.envBackup, to: envPath });
  if (chosen.tomlBackup) restored.push({ from: chosen.tomlBackup, to: tomlPath });
  if (chosen.yamlBackup) restored.push({ from: chosen.yamlBackup, to: yamlPath });
  return restored;
}

/**
 * Cross-format restore displacement: bringing back one tuning format
 * safety-backs-up and removes the other format's live file, so the
 * rolled-back box does not resurrect the format the backup predates.
 */
function displacedLiveFiles(
  chosen: ConfigBackupGroup,
  tomlPath: string,
  yamlPath: string,
): string[] {
  const displaced: string[] = [];
  if (chosen.yamlBackup !== undefined && chosen.tomlBackup === undefined && existsSync(tomlPath)) {
    displaced.push(tomlPath);
  }
  if (chosen.tomlBackup !== undefined && chosen.yamlBackup === undefined && existsSync(yamlPath)) {
    displaced.push(yamlPath);
  }
  return displaced;
}

function restoreBackupGroup(
  chosen: ConfigBackupGroup,
  envPath: string,
  tomlPath: string,
  yamlPath: string,
  dryRun: boolean,
): RollbackReport {
  const restored = backupGroupRestores(chosen, envPath, tomlPath, yamlPath);
  if (dryRun) {
    return {
      dryRun,
      timestamp: chosen.timestamp,
      restored,
      safetyBackups: [],
      version: backupGroupVersion(chosen),
    };
  }
  const displaced = displacedLiveFiles(chosen, tomlPath, yamlPath);
  const safetyBackups: string[] = [];
  const ts = Date.now();
  for (const r of restored) {
    if (existsSync(r.to)) backupFile(r.to, ts, safetyBackups);
  }
  for (const live of displaced) backupFile(live, ts, safetyBackups);
  for (const r of restored) {
    writeFile0600(r.to, readFileSync(r.from, "utf8"));
  }
  for (const live of displaced) unlinkSync(live);
  return {
    dryRun,
    timestamp: chosen.timestamp,
    restored,
    safetyBackups,
    version: backupGroupVersion(chosen),
  };
}

export function runRollback(
  opts: {
    readonly timestamp?: string | undefined;
    readonly dryRun?: boolean | undefined;
    readonly configDir?: string | undefined;
    readonly envPath?: string | undefined;
    readonly tomlPath?: string | undefined;
    readonly yamlPath?: string | undefined;
  } = {},
): RollbackReport {
  const configDir = opts.configDir ?? getPrismConfigDir();
  const envPath = opts.envPath ?? getPrismEnvPath();
  const tomlPath = opts.tomlPath ?? configTomlPath(configDir);
  const yamlPath = opts.yamlPath ?? configYamlPath(configDir);
  const groups = listConfigBackups({ configDir, envPath, tomlPath, yamlPath });
  if (groups.length === 0) {
    throw new MigrateRefusedError(
      "No config backups found to roll back to (looked for <file>.bak.<timestamp> next to .env/config.toml/config.yaml). Nothing to restore.",
    );
  }
  const chosen = chooseBackupGroup(groups, opts.timestamp);
  return restoreBackupGroup(chosen, envPath, tomlPath, yamlPath, opts.dryRun === true);
}

interface MigrateActionOpts {
  dryRun?: boolean;
  from?: string;
  json?: boolean;
  force?: boolean;
  acknowledgeBreaking?: boolean;
  rollback?: boolean | string;
}

function printRollbackReport(report: RollbackReport, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (report.dryRun) {
    console.log(
      `Dry-run rollback: would restore backup set ${report.timestamp}:\n${report.restored.map((r) => `  ${r.from} -> ${r.to}`).join("\n")}`,
    );
  } else {
    console.log(
      `Rolled back to backup set ${report.timestamp} (config version ${report.version ?? "unknown"}). Safety backups: ${report.safetyBackups.join(", ") || "(none)"}`,
    );
    for (const r of report.restored) console.log(`  ${r.from} -> ${r.to}`);
  }
}

function handleMigrateAction(opts: MigrateActionOpts): void {
  try {
    if (opts.rollback !== undefined) {
      const report = runRollback({
        timestamp: opts.rollback === true || opts.rollback === false ? undefined : opts.rollback,
        dryRun: opts.dryRun === true,
      });
      printRollbackReport(report, opts.json === true);
      return;
    }
    const report = runMigrate({
      from: opts.from,
      dryRun: opts.dryRun === true,
      force: opts.force === true,
      acknowledgeBreaking: opts.acknowledgeBreaking === true,
    });
    console.log(formatMigrateReport(report, { json: opts.json === true }));
    if (report.alreadyMigrated) console.log("Already migrated.");
  } catch (err) {
    if (err instanceof MigrateRefusedError) {
      console.error(err.message);
      process.exitCode = 2;
      return;
    }
    console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

const migrateCommand = new Command("migrate")
  .description(
    "Migrate legacy .env-pin config to the layered system (.env secrets + config.toml tuning)",
  )
  .option(
    "--dry-run",
    "Print the plan only — write nothing (always allowed, even for breaking paths)",
  )
  .option(
    "--from <path>",
    "Inventory this .env/.toml/.yaml file instead of the active config files",
  )
  .option("--json", "Machine-readable plan JSON (secret values never included)")
  .option("--force", "Apply despite plan warnings")
  .option(
    "--acknowledge-breaking",
    "Human acknowledgement for a breaking migration path (flag-only; agents must not pass silently)",
  )
  .option(
    "--rollback [<timestamp>]",
    "Restore timestamped config backups (latest complete pair by default)",
  )
  .addHelpText(
    "after",
    `
Old -> new:
  active strategy pins in .env      -> engine defaults (commented block) or config.toml tuning
  secrets mixed with tuning in .env -> secrets/RPC stay .env (0600), tuning -> config.toml
  legacy config.yaml (v1)           -> backed up, converted to config.toml, then unlinked
  unknown/typo keys                 -> quarantined (listed, never carried over)
Agents: always --dry-run first and read the plan JSON.
Exit codes: 0 ok/no-op · 2 refused (needs --acknowledge-breaking, broken chain, or no backup) · 1 other errors.
Breaking paths require a human to run: prism config migrate --acknowledge-breaking`,
  )
  .action((opts: MigrateActionOpts) => handleMigrateAction(opts));

export const configCommand = new Command("config")
  .description(
    "Inspect or edit config (precedence: env > .env > config.toml > DB > defaults; secrets stay in .env)",
  )
  .addHelpText(
    "after",
    `
Opt-in lanes FALLEN_ANGEL / HOT_WINDOW / LAUNCH / RUNNER are profile-selected
only — enable via a profile or MARKET_SCAN_*/LAUNCH_* flags, never by default.`,
  )
  .addCommand(showCommand)
  .addCommand(profileCommand)
  .addCommand(listCommand)
  .addCommand(getCommand)
  .addCommand(setCommand)
  .addCommand(unsetCommand)
  .addCommand(migrateCommand);
