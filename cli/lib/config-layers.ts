/**
 * Config layer helpers: key registry lookups, layer loading, show-row
 * provenance, and display-only config-conflict warnings.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  admitConfigTomlValues,
  configTomlPath,
  configValueContainsSecret,
  isEnvOnlyConfigTomlKey,
  loadConfigTomlValues,
  readConfigFile,
  PROCESS_ENV_AT_STARTUP,
  redactConfigValue,
  resolveConfigKeySource,
  type ConfigLayerMaps,
} from "../../engine/config-toml.js";
import { normalizeConfigLayersDocument } from "../../engine/config-document.js";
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
import {
  loadPrismTomlLayer,
  prismTomlPath,
  type RpcProvider,
  type Tier0Preset,
} from "../../engine/config/prism-toml.js";
import { resolveTier0EnvKey, tier0TomlKeyForEnvKey } from "../../engine/config/tier0.js";
import {
  CYCLE_KNOB_DEFINITIONS,
  DEFAULT_SCAN_INTERVAL_MS,
  cycleKnobForCyclesKey,
  resolveCycleKnobResolution,
} from "../../engine/config/cycle-units.js";
import { inspectConfigVersion } from "../../engine/config/version-status.js";
import {
  deriveLaneMinTvlUsd,
  deriveLossStops,
  deriveMarketScanTopK,
  deriveMinEntrySizePct,
  derivePositionSizeEstimateUsd,
  deriveReceiptSwapCostPct,
  deriveRoundTripThresholds,
  deriveScanCycleBudgetMs,
  deriveUniversePageSize,
  deriveLadderSlots,
  LADDER_SLOTS_FORMULA,
  LADDER_SLOTS_RULE,
  LANE_TVL_FLOOR_FORMULA,
  LANE_TVL_FLOOR_RULE,
  LOSS_ENVELOPE_FORMULA,
  LOSS_ENVELOPE_RULE,
  MIN_TICKET_PCT_FORMULA,
  MIN_TICKET_PCT_RULE,
  RECEIPT_SWAP_COST_FORMULA,
  RECEIPT_SWAP_COST_SAMPLE_LIMIT,
  ROUND_TRIP_THRESHOLDS_FORMULA,
  ROUND_TRIP_THRESHOLDS_RULE,
  SCAN_TOPOLOGY_FORMULA,
  SCAN_TOPOLOGY_RULE,
  SOL_RESERVES_FORMULA,
  SOL_RESERVES_RULE,
  TIER1_SWAP_COST_BOUNDS,
  TIER1_SWAP_COST_KEYS,
  type LossStopDerivation,
} from "../../engine/config/derived-policy.js";
import {
  DEFAULT_SOL_COST_SAMPLE_LIMIT,
  readSettledSwapShortfallSamplesSync,
  readSolCostSamplesSync,
} from "../../engine/config/derived-samples.js";
import { deriveSolReserves } from "../../engine/derived-money-path.js";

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
    case "toml":
    case "preset":
      return prismTomlPath(getPrismConfigDir());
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
  const configDir = getPrismConfigDir();
  const prismLayer = loadPrismTomlLayer(configDir);
  return {
    configDir,
    prismTomlPath: prismTomlPath(configDir),
    prismTomlPresent: prismLayer.present,
    preset: prismLayer.presetName,
    envPath: getPrismEnvPath(),
    configTomlPath: configTomlPath(configDir),
    dbPath: getPrismDbPath(),
    precedence: ["prism.toml", "env", ".env", "config.toml", "db", "derived", "default"],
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

export interface LoadedFileLayerMaps {
  readonly dotEnv: ReadonlyMap<string, string>;
  readonly toml: ReadonlyMap<string, string>;
  readonly prismToml: ReadonlyMap<string, string>;
  readonly preset: ReadonlyMap<string, string>;
  readonly presetName: Tier0Preset | null;
  readonly prismProvider: RpcProvider | null;
  readonly prismTomlPresent: boolean;
  readonly tomlWarnings: ReadonlyArray<string>;
  readonly prismWarnings: ReadonlyArray<string>;
}

function loadParsedFileLayers(configDir: string, envPath: string) {
  const envRead = readConfigFile(envPath);
  const tomlRead = readConfigFile(configTomlPath(configDir));
  const document = normalizeConfigLayersDocument({
    name: "file-layer-maps",
    config_toml: tomlRead.kind === "text" ? tomlRead.text : null,
    dotenv: envRead.kind === "text" ? envRead.text : null,
    env: [],
  });
  const dotEnv = new Map<string, string>(Object.entries(document.dotenv));
  const parsedToml = new Map<string, string>(Object.entries(document.toml));
  const admissionWarnings = new Set(admitConfigTomlValues(parsedToml).warnings);
  const tomlLayer =
    tomlRead.kind === "text" && !document.toml_parse_error
      ? {
          values: parsedToml,
          warnings: document.warnings.filter((warning) => !admissionWarnings.has(warning)),
          parseError: null,
        }
      : loadConfigTomlValues(configDir);
  return { dotEnv, tomlLayer };
}

export function loadFileLayerMaps(): LoadedFileLayerMaps {
  const { dotEnv, tomlLayer } = loadParsedFileLayers(getPrismConfigDir(), getPrismEnvPath());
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
  const prismLayer = loadPrismTomlLayer(getPrismConfigDir());
  const prismWarnings: string[] = [];
  if (prismLayer.parseError !== null) prismWarnings.push(prismLayer.parseError);
  for (const warning of prismLayer.warnings) prismWarnings.push(warning);
  return {
    dotEnv,
    toml,
    prismToml: prismLayer.parseError === null ? prismLayer.explicit : new Map(),
    preset: prismLayer.parseError === null ? prismLayer.preset : new Map(),
    presetName: prismLayer.presetName,
    prismProvider: prismLayer.provider,
    prismTomlPresent: prismLayer.present,
    tomlWarnings,
    prismWarnings,
  };
}

export function buildLayerMaps() {
  return Effect.gen(function* () {
    const db = yield* DbService;
    const files = loadFileLayerMaps();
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
    return { ...files, db: dbMap };
  });
}

export function layerMapsOf(built: {
  dotEnv: ReadonlyMap<string, string>;
  toml: ReadonlyMap<string, string>;
  db: ReadonlyMap<string, string>;
  prismToml?: ReadonlyMap<string, string> | undefined;
  preset?: ReadonlyMap<string, string> | undefined;
}): ConfigLayerMaps {
  return {
    rawEnv: PROCESS_ENV_AT_STARTUP,
    dotEnv: built.dotEnv,
    toml: built.toml,
    db: built.db,
    prismToml: built.prismToml,
    preset: built.preset,
  };
}

export interface DerivationProvenance {
  readonly rule: string;
  readonly formula: string;
  readonly inputs: Readonly<Record<string, number | boolean | string>>;
  readonly fallback: boolean;
}

export interface ShowRow {
  readonly key: string;
  readonly source: string | null;
  readonly shadowed: ReadonlyArray<string>;
  readonly display: string | null;
  readonly known: boolean;
  readonly defaultValue: string | undefined;
  /** Friendly Tier 0 toml alias when this key is mapped by prism.toml. */
  readonly tomlKey?: string | null | undefined;
  /** Active preset name when the effective source is preset expansion. */
  readonly presetName?: string | null | undefined;
  /** Per-layer provenance (redacted) when `--sources`/JSON asks for it. */
  readonly provenance?: ShowProvenance | undefined;
}

export interface ShowProvenance {
  readonly env: string | null;
  readonly dotEnv: string | null;
  readonly toml: string | null;
  readonly db: string | null;
  /** Explicit Tier 0 prism.toml value (layer label `toml`). */
  readonly prismToml: string | null;
  /** Preset-expanded Tier 0 value (layer label `preset`). */
  readonly preset: string | null;
  readonly presetName: string | null;
  /** Active config pack identity (foundation label; null until packs land). */
  readonly pack: string | null;
  /** Tier 1 derivation inputs (foundation label; null until PR 4 lands). */
  readonly derived: DerivationProvenance | null;
  readonly tomlKey: string | null;
  readonly tier: string | null;
  readonly resolved: string;
  readonly default: string | null;
}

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

function rawLayerNumber(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function clampNumber(value: number, min: number, max?: number): number {
  const floored = Math.max(min, value);
  return max === undefined ? floored : Math.min(max, floored);
}

interface DerivedCycleValue {
  readonly display: string;
  readonly derivation: DerivationProvenance;
}

/**
 * Derived effective-cycle value + provenance for a legacy cycle-count key
 * (`docs/config-layers.md` §2.2 / §7). Explicit legacy values always win and
 * return null here so the operator's source is reported instead.
 */
async function derivedCycleFor(
  key: string,
  layers: ConfigLayerMaps,
): Promise<DerivedCycleValue | null> {
  const definition = cycleKnobForCyclesKey(key);
  if (definition === undefined) return null;
  const explicitLegacy = normalizedLayerValue(key, resolveConfigKeySource(key, layers).value);
  if (explicitLegacy !== null) return null;
  const scanParsed = rawLayerNumber(resolveConfigKeySource("SCAN_INTERVAL_MS", layers).value);
  const scanIntervalMs =
    scanParsed === null ? DEFAULT_SCAN_INTERVAL_MS : clampNumber(scanParsed, 10_000, 3_600_000);
  const msParsed = rawLayerNumber(resolveConfigKeySource(definition.msKey, layers).value);
  const msProvided = msParsed !== null;
  const msValue = msProvided
    ? clampNumber(msParsed, definition.minMs, definition.maxMs)
    : definition.defaultMs;
  const resolved = await resolveCycleKnobResolution({
    definition,
    msValue,
    msProvided,
    legacyCyclesValue: definition.legacyFallback,
    legacyProvided: false,
    scanIntervalMs,
  });
  return {
    display: String(resolved.effectiveCycles),
    derivation: {
      rule: "cycle-window",
      formula: "durationMs == 0 ? 0 : max(2, ceil(durationMs / effectiveCycleMs))",
      inputs: {
        durationMs: resolved.durationMs,
        effectiveCycleMs: scanIntervalMs,
        scanIntervalMs,
        durationSource: resolved.durationSource,
      },
      fallback: resolved.durationSource === "default",
    },
  };
}

/**
 * Tier 1 T1-7: `MAX_POSITIONS_PER_POOL` derives from `lanes.ladder` when no
 * layer pinned it. Explicit values return null so their source is reported.
 */
function derivedLadderSlotsFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  if (key !== "MAX_POSITIONS_PER_POOL") return null;
  const explicit = normalizedLayerValue(key, resolveConfigKeySource(key, layers).value);
  if (explicit !== null) return null;
  if (!layerBoolean("LADDER_ENABLED", layers, false)) return null;
  const value = deriveLadderSlots(true);
  return {
    display: String(value),
    derivation: {
      rule: LADDER_SLOTS_RULE,
      formula: LADDER_SLOTS_FORMULA,
      inputs: { lanesLadder: true, operatorValue: 1 },
      fallback: false,
    },
  };
}

/**
 * Tier 1 T1-2: `MIN_ENTRY_SIZE_PCT` derives 0.001 when Tier 0 (`prism.toml`)
 * is active and no layer pinned the key. Explicit values return null.
 */
function derivedMinTicketPctFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  if (key !== "MIN_ENTRY_SIZE_PCT") return null;
  const explicit = normalizedLayerValue(key, resolveConfigKeySource(key, layers).value);
  if (explicit !== null) return null;
  const tier0Active = (layers.prismToml?.size ?? 0) > 0 || (layers.preset?.size ?? 0) > 0;
  if (!tier0Active) return null;
  return {
    display: String(deriveMinEntrySizePct(true)),
    derivation: {
      rule: MIN_TICKET_PCT_RULE,
      formula: MIN_TICKET_PCT_FORMULA,
      inputs: { tier0Active: true },
      fallback: false,
    },
  };
}

const T1_6_THRESHOLD_FALLBACKS: ReadonlyMap<string, number> = new Map([
  ["MIN_FEE_IL_RATIO", 1.2],
  ["MARKET_SCAN_MIN_FEE_APR", 100],
  ["MARKET_SCAN_MAJOR_MIN_FEE_APR", 200],
  ["MARKET_SCAN_RUNNER_MIN_FEE_APR", 500],
  ["DISCOVERY_MIN_FEE_RATIO", 1.5],
  ["FEE_DECAY_EXIT_PCT", 0.25],
  ["YIELD_REGRESSION_EXIT_PCT", 0.5],
  ["FEE_DEATH_RATIO_FLOOR", 0.05],
  ["MIN_REBALANCE_NET_BENEFIT_PCT", 0],
  ["MIN_REBALANCE_NET_BENEFIT_USD", 10],
  ["EXPECTED_PROFIT_MIN_NET_USD", 0],
  ["HARVEST_MIN_NET_USD", 0.02],
  ["MIN_COMPOUND_FEES_USD", 0.05],
  ["GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD", 3],
  ["PAPER_PORTFOLIO_USD", 10_000],
  ["CAPITAL_PER_POSITION_PCT", 0],
  ["MAX_ENTRY_SIZE_PCT", 0.05],
  ["MIN_ENTRY_SIZE_USD", 0],
  ["RUNNER_SWAP_COST_PCT", 0.005],
  ["HARVEST_TX_COST_USD_EST", 0.001],
  ["FEE_CAPTURE_HARVEST_COST_USD", 0.01],
]);

const T1_6_KEYS: ReadonlySet<string> = new Set([
  "MIN_FEE_IL_RATIO",
  "MARKET_SCAN_MIN_FEE_APR",
  "MARKET_SCAN_MAJOR_MIN_FEE_APR",
  "MARKET_SCAN_RUNNER_MIN_FEE_APR",
  "DISCOVERY_MIN_FEE_RATIO",
  "FEE_DECAY_EXIT_PCT",
  "YIELD_REGRESSION_EXIT_PCT",
  "FEE_DEATH_RATIO_FLOOR",
  "MIN_REBALANCE_NET_BENEFIT_PCT",
  "MIN_REBALANCE_NET_BENEFIT_USD",
  "EXPECTED_PROFIT_MIN_NET_USD",
  "HARVEST_MIN_NET_USD",
  "MIN_COMPOUND_FEES_USD",
  "GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD",
]);

/**
 * Tier 1 T1-6: round-trip-cost thresholds derive when Tier 0 is active and no
 * layer pinned the key. Explicit values return null.
 */
// oxlint-disable-next-line complexity -- one branch per derived threshold lookup.
function derivedRoundTripThresholdFor(
  key: string,
  layers: ConfigLayerMaps,
): DerivedCycleValue | null {
  if (!T1_6_KEYS.has(key)) return null;
  const explicit = normalizedLayerValue(key, resolveConfigKeySource(key, layers).value);
  if (explicit !== null) return null;
  const tier0Active = (layers.prismToml?.size ?? 0) > 0 || (layers.preset?.size ?? 0) > 0;
  if (!tier0Active) return null;
  const num = (envKey: string): number => {
    const parsed = rawLayerNumber(resolveConfigKeySource(envKey, layers).value);
    return parsed ?? T1_6_THRESHOLD_FALLBACKS.get(envKey) ?? 0;
  };
  const derived = deriveRoundTripThresholds(
    {
      minFeeIlRatio: num("MIN_FEE_IL_RATIO"),
      marketScanMinFeeApr: num("MARKET_SCAN_MIN_FEE_APR"),
      marketScanMajorMinFeeApr: num("MARKET_SCAN_MAJOR_MIN_FEE_APR"),
      marketScanRunnerMinFeeApr: num("MARKET_SCAN_RUNNER_MIN_FEE_APR"),
      discoveryMinFeeRatio: num("DISCOVERY_MIN_FEE_RATIO"),
      feeDecayExitPct: num("FEE_DECAY_EXIT_PCT"),
      yieldRegressionExitPct: num("YIELD_REGRESSION_EXIT_PCT"),
      feeDeathRatioFloor: num("FEE_DEATH_RATIO_FLOOR"),
      minRebalanceNetBenefitPct: num("MIN_REBALANCE_NET_BENEFIT_PCT"),
      minRebalanceNetBenefitUsd: num("MIN_REBALANCE_NET_BENEFIT_USD"),
      expectedProfitMinNetUsd: num("EXPECTED_PROFIT_MIN_NET_USD"),
      harvestMinNetUsd: num("HARVEST_MIN_NET_USD"),
      minCompoundFeesUsd: num("MIN_COMPOUND_FEES_USD"),
      gasAwareMinDaysOfFeesPaidAhead: num("GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD"),
    },
    {
      positionSizeUsd: derivePositionSizeEstimateUsd({
        paperPortfolioUsd: num("PAPER_PORTFOLIO_USD"),
        capitalPerPositionPct: num("CAPITAL_PER_POSITION_PCT"),
        maxEntrySizePct: num("MAX_ENTRY_SIZE_PCT"),
        minEntrySizeUsd: num("MIN_ENTRY_SIZE_USD"),
      }),
      swapCostPct: num("RUNNER_SWAP_COST_PCT"),
      txCostUsd: num("HARVEST_TX_COST_USD_EST"),
      harvestCostUsd: num("FEE_CAPTURE_HARVEST_COST_USD"),
    },
  );
  const values: ReadonlyMap<string, number> = new Map([
    ["MIN_FEE_IL_RATIO", derived.minFeeIlRatio],
    ["MARKET_SCAN_MIN_FEE_APR", derived.marketScanMinFeeApr],
    ["MARKET_SCAN_MAJOR_MIN_FEE_APR", derived.marketScanMajorMinFeeApr],
    ["MARKET_SCAN_RUNNER_MIN_FEE_APR", derived.marketScanRunnerMinFeeApr],
    ["DISCOVERY_MIN_FEE_RATIO", derived.discoveryMinFeeRatio],
    ["FEE_DECAY_EXIT_PCT", derived.feeDecayExitPct],
    ["YIELD_REGRESSION_EXIT_PCT", derived.yieldRegressionExitPct],
    ["FEE_DEATH_RATIO_FLOOR", derived.feeDeathRatioFloor],
    ["MIN_REBALANCE_NET_BENEFIT_PCT", derived.minRebalanceNetBenefitPct],
    ["MIN_REBALANCE_NET_BENEFIT_USD", derived.minRebalanceNetBenefitUsd],
    ["EXPECTED_PROFIT_MIN_NET_USD", derived.expectedProfitMinNetUsd],
    ["HARVEST_MIN_NET_USD", derived.harvestMinNetUsd],
    ["MIN_COMPOUND_FEES_USD", derived.minCompoundFeesUsd],
    ["GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD", derived.gasAwareMinDaysOfFeesPaidAhead],
  ]);

  return {
    display: String(values.get(key)),
    derivation: {
      rule: ROUND_TRIP_THRESHOLDS_RULE,
      formula: ROUND_TRIP_THRESHOLDS_FORMULA,
      inputs: {
        roundTripCostUsd: derived.roundTripCostUsd,
        roundTripCostPct: derived.roundTripCostPct,
        positionSizeUsd: derived.positionSizeUsd,
        horizonDays: derived.horizonDays,
        overheadMultiple: derived.overheadMultiple,
      },
      fallback: false,
    },
  };
}

const T1_8_LANE_FLOORS: ReadonlyMap<string, number> = new Map([
  ["MARKET_SCAN_MIN_TVL_USD", 50_000],
  ["LAUNCH_SCAN_MIN_TVL_USD", 5_000],
  ["FALLEN_ANGEL_MIN_TVL_USD", 50_000],
  ["HOT_WINDOW_MIN_POOL_TVL_USD", 500],
  ["DISCOVERY_MIN_TVL_USD", 1_000_000],
]);

const T1_9_KEYS: ReadonlySet<string> = new Set([
  "MARKET_SCAN_TOP_K",
  "MARKET_SCAN_UNIVERSE_PAGE_SIZE",
  "SCAN_CYCLE_BUDGET_MS",
]);

/** Tier 1 T1-8: lane TVL floors inherit the Tier 0 `risk.min_pool_tvl_usd`. */
function derivedLaneTvlFloorFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  const laneMin = T1_8_LANE_FLOORS.get(key);
  if (laneMin === undefined) return null;
  if (normalizedLayerValue(key, resolveConfigKeySource(key, layers).value) !== null) return null;
  const tier0Active = (layers.prismToml?.size ?? 0) > 0 || (layers.preset?.size ?? 0) > 0;
  if (!tier0Active) return null;
  const minPoolTvl =
    rawLayerNumber(resolveConfigKeySource("MIN_POOL_TVL_USD", layers).value) ?? 50_000;
  const value = deriveLaneMinTvlUsd(minPoolTvl, laneMin);
  return {
    display: String(value),
    derivation: {
      rule: LANE_TVL_FLOOR_RULE,
      formula: LANE_TVL_FLOOR_FORMULA,
      inputs: { minPoolTvlUsd: minPoolTvl, laneAbsoluteMinimum: laneMin },
      fallback: false,
    },
  };
}

// oxlint-disable-next-line complexity -- one branch per scan-topology key plus explicit-pin guard.
function derivedScanTopologyFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  if (!T1_9_KEYS.has(key)) return null;
  if (normalizedLayerValue(key, resolveConfigKeySource(key, layers).value) !== null) return null;
  const tier0Active = (layers.prismToml?.size ?? 0) > 0 || (layers.preset?.size ?? 0) > 0;
  if (!tier0Active) return null;
  const num = (envKey: string, fallback: number): number =>
    rawLayerNumber(resolveConfigKeySource(envKey, layers).value) ?? fallback;
  const maxOpenPositions = num("MAX_OPEN_POSITIONS", 3);
  const explicitTopK = rawLayerNumber(resolveConfigKeySource("MARKET_SCAN_TOP_K", layers).value);
  const topK = explicitTopK ?? deriveMarketScanTopK(maxOpenPositions);
  let value: number;
  if (key === "MARKET_SCAN_TOP_K") {
    value = topK;
  } else if (key === "MARKET_SCAN_UNIVERSE_PAGE_SIZE") {
    const sortRaw = resolveConfigKeySource("MARKET_SCAN_UNIVERSE_SORT", layers).value;
    value = deriveUniversePageSize({
      topK,
      pages: num("MARKET_SCAN_UNIVERSE_PAGES", 3),
      axes: sortRaw === "fee" ? 1 : 2,
      createdAxis: num("MARKET_SCAN_UNIVERSE_CREATED_AXIS", 1) !== 0,
    });
  } else {
    value = deriveScanCycleBudgetMs({ scanIntervalMs: num("SCAN_INTERVAL_MS", 60_000) });
  }
  return {
    display: String(value),
    derivation: {
      rule: SCAN_TOPOLOGY_RULE,
      formula: SCAN_TOPOLOGY_FORMULA,
      inputs: { maxOpenPositions, marketScanTopK: topK },
      fallback: false,
    },
  };
}

const LOSS_STOP_KEYS: ReadonlySet<string> = new Set([
  "STOP_LOSS_PCT",
  "TRAILING_STOP_PCT",
  "MAX_POSITION_LOSS_PCT",
  "RUG_EXIT_LOSS_PCT",
]);

function derivedLossStopValue(key: string, derived: LossStopDerivation): number | null {
  switch (key) {
    case "STOP_LOSS_PCT":
      return derived.stopLossPct;
    case "TRAILING_STOP_PCT":
      return derived.trailingStopPct;
    case "MAX_POSITION_LOSS_PCT":
      return derived.maxPositionLossPct;
    case "RUG_EXIT_LOSS_PCT":
      return derived.rugExitLossPct;
    default:
      return null;
  }
}

/**
 * Tier 1 T1-11: the four loss-stop keys derive from the operator envelope
 * `MAX_LOSS_PCT` when Tier 0 sets it and no layer pinned the key itself.
 * Explicit values return null so their source is reported.
 */
function derivedLossStopsFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  if (!LOSS_STOP_KEYS.has(key)) return null;
  if (normalizedLayerValue(key, resolveConfigKeySource(key, layers).value) !== null) return null;
  const maxLossPct = rawLayerNumber(resolveConfigKeySource("MAX_LOSS_PCT", layers).value);
  if (maxLossPct === null) return null;
  const derived = deriveLossStops(maxLossPct);
  const value = derivedLossStopValue(key, derived);
  if (value === null) return null;
  return {
    display: String(value),
    derivation: {
      rule: LOSS_ENVELOPE_RULE,
      formula: LOSS_ENVELOPE_FORMULA,
      inputs: { maxLossPct, derivedValue: value },
      fallback: false,
    },
  };
}

function tier0LayerActive(layers: ConfigLayerMaps): boolean {
  return (layers.prismToml?.size ?? 0) > 0 || (layers.preset?.size ?? 0) > 0;
}

/** Read-only DB path for the measured Tier 1 sample readers (config show is
 *  display-only and never writes; a missing/unreadable DB yields no samples). */
function resolvedDbPathForLayers(layers: ConfigLayerMaps): string {
  const raw = resolveConfigKeySource("SQLITE_DB_PATH", layers).value;
  return raw !== null && raw.trim() !== "" ? raw.trim() : getPrismDbPath();
}

/**
 * Tier 1 T1-12: elastic swap-cost assumptions derive from the rolling median
 * confirmed swap shortfall in recent settled receipts when Tier 0 is active
 * and no layer pinned the key. Explicit values return null so their source is
 * reported instead.
 */
const TIER1_SWAP_COST_BOUNDS_BY_KEY = new Map<
  string,
  (typeof TIER1_SWAP_COST_BOUNDS)[keyof typeof TIER1_SWAP_COST_BOUNDS]
>(TIER1_SWAP_COST_KEYS.map((key) => [key, TIER1_SWAP_COST_BOUNDS[key]]));

function derivedReceiptSwapCostFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  const bounds = TIER1_SWAP_COST_BOUNDS_BY_KEY.get(key);
  if (bounds === undefined) return null;
  if (!tier0LayerActive(layers)) return null;
  if (normalizedLayerValue(key, resolveConfigKeySource(key, layers).value) !== null) return null;
  const samples = readSettledSwapShortfallSamplesSync(
    resolvedDbPathForLayers(layers),
    RECEIPT_SWAP_COST_SAMPLE_LIMIT,
  );
  const derived = deriveReceiptSwapCostPct({
    shortfallPctSamples: samples.shortfallPctSamples,
    ...bounds,
  });
  return {
    display: String(derived.value),
    derivation: {
      rule: derived.rule,
      formula: RECEIPT_SWAP_COST_FORMULA,
      inputs: {
        sampleCount: derived.sampleCount,
        medianShortfallPct: derived.medianShortfallPct ?? "unknown",
        minPct: derived.minPct,
        maxPct: derived.maxPct,
        binding: derived.binding,
        detail: derived.detail,
      },
      fallback: derived.binding !== "derived",
    },
  };
}

const SOL_RESERVE_KEYS: ReadonlySet<string> = new Set([
  "SOL_MIN_ENTRY_LAMPORTS",
  "SOL_GAS_RESERVE_LAMPORTS",
]);

/**
 * Tier 1 T1-16: the SOL lamport reserves derive from measured entry overheads
 * and prep-tx fees when Tier 0 is active and no layer pinned the key. The
 * static literal stays the fallback; explicit values return null.
 */
function derivedSolReservesFor(key: string, layers: ConfigLayerMaps): DerivedCycleValue | null {
  if (!SOL_RESERVE_KEYS.has(key)) return null;
  if (!tier0LayerActive(layers)) return null;
  if (normalizedLayerValue(key, resolveConfigKeySource(key, layers).value) !== null) return null;
  const samples = readSolCostSamplesSync(
    resolvedDbPathForLayers(layers),
    DEFAULT_SOL_COST_SAMPLE_LIMIT,
  );
  const configuredMinEntryLamports =
    rawLayerNumber(resolveConfigKeySource("SOL_MIN_ENTRY_LAMPORTS", layers).value) ?? 180_000_000;
  const configuredGasReserveLamports =
    rawLayerNumber(resolveConfigKeySource("SOL_GAS_RESERVE_LAMPORTS", layers).value) ?? 20_000_000;
  const reserves = deriveSolReserves({
    entryOverheadLamportsSamples: samples.entryOverheadsLamports,
    prepTxFeeLamportsSamples: samples.prepTxFeeLamports,
    configuredMinEntryLamports,
    configuredGasReserveLamports,
    unpricedEntryOverheadCount: samples.unpricedEntryOverheads,
    unpricedPrepFeeCount: samples.unpricedPrepFees,
  });
  const derived = key === "SOL_MIN_ENTRY_LAMPORTS" ? reserves.minEntry : reserves.gasReserve;
  return {
    display: String(derived.value),
    derivation: {
      rule: SOL_RESERVES_RULE,
      formula: SOL_RESERVES_FORMULA,
      inputs: {
        entrySampleCount: samples.entryOverheadsLamports.length,
        prepFeeSampleCount: samples.prepTxFeeLamports.length,
        value: derived.value,
        binding: derived.binding,
        detail: derived.detail,
      },
      fallback: derived.binding !== "derived",
    },
  };
}

async function derivedValueFor(
  key: string,
  layers: ConfigLayerMaps,
): Promise<DerivedCycleValue | null> {
  return (
    (await derivedCycleFor(key, layers)) ??
    derivedLadderSlotsFor(key, layers) ??
    derivedMinTicketPctFor(key, layers) ??
    derivedLossStopsFor(key, layers) ??
    derivedRoundTripThresholdFor(key, layers) ??
    derivedLaneTvlFloorFor(key, layers) ??
    derivedScanTopologyFor(key, layers) ??
    derivedReceiptSwapCostFor(key, layers) ??
    derivedSolReservesFor(key, layers)
  );
}

// oxlint-disable-next-line complexity -- one branch per provenance layer + resolved/default/derived/tier fallback.
async function provenanceFor(
  key: string,
  layers: ConfigLayerMaps,
  tier: Exclude<CapitalTier, "auto">,
  presetName: string | null,
): Promise<ShowProvenance> {
  const isIntentionalEmpty = INTENTIONAL_EMPTY_KEYS.has(key);
  const resolved = resolveConfigKeySource(key, layers);
  const effectiveValue = normalizedLayerValue(key, resolved.value);
  const tierValue = tierValueFor(key, resolved.value, tier);
  const derived = await derivedValueFor(key, layers);
  return {
    env: layerValueOrNull(key, layers.rawEnv?.[key], isIntentionalEmpty),
    dotEnv: layerValueOrNull(key, layers.dotEnv?.get(key), isIntentionalEmpty),
    toml: layerValueOrNull(key, layers.toml?.get(key), isIntentionalEmpty),
    db: layerValueOrNull(key, layers.db?.get(key), isIntentionalEmpty),
    prismToml: layerValueOrNull(key, layers.prismToml?.get(key), isIntentionalEmpty),
    preset: layerValueOrNull(key, layers.preset?.get(key), isIntentionalEmpty),
    presetName,
    pack: null,
    derived: derived?.derivation ?? null,
    tomlKey: tier0TomlKeyForEnvKey(key) ?? null,
    tier: tierValue === null ? null : redactConfigValue(key, tierValue),
    resolved:
      effectiveValue !== null
        ? (resolved.source ?? "default")
        : derived !== null
          ? "derived"
          : tierValue === null
            ? "default"
            : "tier",
    default: configDefaultFor(key) ?? null,
  };
}

export function provenanceLayers(provenance: ShowProvenance): string[] {
  const layers: string[] = [];
  if (provenance.prismToml !== null) layers.push("prism.toml");
  if (provenance.preset !== null) layers.push("preset");
  if (provenance.pack !== null) layers.push("pack");
  if (provenance.derived !== null) layers.push("derived");
  const standard: ReadonlyArray<readonly [string, string | null]> = [
    ["env", provenance.env],
    [".env", provenance.dotEnv],
    ["config.toml", provenance.toml],
    ["db", provenance.db],
  ];
  for (const [name, value] of standard) {
    if (value !== null) layers.push(name);
  }
  if (provenance.tier !== null) layers.push("tier");
  return layers;
}

function showRowResolution(
  key: string,
  resolvedSource: string | null,
  effectiveValue: string | null,
  derived: DerivedCycleValue | null,
  tierValue: string | null,
) {
  if (effectiveValue !== null) {
    return {
      source: resolvedSource,
      display: redactConfigValue(key, effectiveValue),
    };
  }
  if (derived !== null) return { source: "derived", display: derived.display };
  if (tierValue !== null) return { source: "tier", display: redactConfigValue(key, tierValue) };
  return { source: null, display: null };
}

async function showRowFor(
  key: string,
  layers: ConfigLayerMaps,
  tier: Exclude<CapitalTier, "auto">,
  presetName: string | null,
  includeProvenance = false,
): Promise<ShowRow> {
  const resolved = resolveConfigKeySource(key, layers);
  const effectiveValue = normalizedLayerValue(key, resolved.value);
  const tierValue = tierValueFor(key, resolved.value, tier);
  const derived = await derivedValueFor(key, layers);
  const { source, display } = showRowResolution(
    key,
    resolved.source ?? null,
    effectiveValue,
    derived,
    tierValue,
  );
  const tomlKey = tier0TomlKeyForEnvKey(key) ?? null;
  const row: ShowRow = {
    key,
    source,
    shadowed: resolved.shadowed,
    display,
    known: isKnownConfigKey(key),
    defaultValue: configDefaultFor(key),
    tomlKey,
    presetName: source === "preset" ? presetName : null,
  };
  return includeProvenance
    ? { ...row, provenance: await provenanceFor(key, layers, tier, presetName) }
    : row;
}

export interface ShowBuiltLayers {
  readonly dotEnv: ReadonlyMap<string, string>;
  readonly toml: ReadonlyMap<string, string>;
  readonly db: ReadonlyMap<string, string>;
  readonly prismToml?: ReadonlyMap<string, string> | undefined;
  readonly preset?: ReadonlyMap<string, string> | undefined;
  readonly presetName?: string | null | undefined;
}

// oxlint-disable-next-line complexity -- key-alias resolution + layer universe assembly.
export async function buildShowRows(
  built: ShowBuiltLayers,
  onlyKey?: string,
  includeProvenance = false,
): Promise<ShowRow[]> {
  const layers = layerMapsOf(built);
  const tier = effectiveCapitalTier(layers);
  const presetName = built.presetName ?? null;
  if (onlyKey) {
    // `--key` accepts either the ENV key or the friendly Tier 0 toml alias.
    const resolvedKey = resolveTier0EnvKey(onlyKey) ?? onlyKey;
    return [await showRowFor(resolvedKey, layers, tier, presetName, includeProvenance)];
  }
  // Universe: every key set in any layer, seeded from the known registry
  // (KNOWN_CONFIG_KEYS ∩ layers, not just DB specs) plus unknown layer keys
  // (marked "not read by engine" so typos are visible instead of silent).
  const universe = new Set<string>([
    ...built.dotEnv.keys(),
    ...built.toml.keys(),
    ...built.db.keys(),
    ...(built.prismToml?.keys() ?? []),
    ...(built.preset?.keys() ?? []),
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
  // Derived cycle windows are part of the running effective config even when
  // no layer sets the deprecated *_CYCLES key; show them with `derived`
  // provenance (explicit legacy/current values still win in showRowFor).
  for (const definition of CYCLE_KNOB_DEFINITIONS) universe.add(definition.cyclesKey);
  // T1-7 ladder topology is part of the effective config when lanes.ladder is on.
  if (layerBoolean("LADDER_ENABLED", layers, false)) universe.add("MAX_POSITIONS_PER_POOL");
  // T1-2 min-ticket percentage floor is derived when Tier 0 is active.
  if ((built.prismToml?.size ?? 0) > 0 || (built.preset?.size ?? 0) > 0) {
    universe.add("MIN_ENTRY_SIZE_PCT");
    for (const key of TIER1_SWAP_COST_KEYS) universe.add(key);
    universe.add("SOL_MIN_ENTRY_LAMPORTS");
    universe.add("SOL_GAS_RESERVE_LAMPORTS");
  }
  // T1-11 loss stops derive from the operator envelope MAX_LOSS_PCT.
  if (rawLayerNumber(resolveConfigKeySource("MAX_LOSS_PCT", layers).value) !== null) {
    for (const key of LOSS_STOP_KEYS) universe.add(key);
  }
  const keys = [...universe].sort();
  const rows: ShowRow[] = [];
  for (const key of keys) {
    rows.push(await showRowFor(key, layers, tier, presetName, includeProvenance));
  }
  return rows;
}

/**
 * Warnings for Tier 0 keys set in a lower layer (env/.env/config.toml/db) but
 * shadowed by prism.toml (explicit or preset expansion).
 */
// oxlint-disable-next-line complexity -- one check per lower layer (env/.env/config.toml/db).
export function prismShadowWarnings(layers: ConfigLayerMaps): string[] {
  const keys = new Set<string>([
    ...(layers.prismToml?.keys() ?? []),
    ...(layers.preset?.keys() ?? []),
  ]);
  const warnings: string[] = [];
  for (const key of [...keys].sort()) {
    const resolved = resolveConfigKeySource(key, layers);
    if (resolved.source !== "toml" && resolved.source !== "preset") continue;
    const lower: string[] = [];
    const raw = layers.rawEnv?.[key];
    if (raw !== undefined && (raw !== "" || INTENTIONAL_EMPTY_KEYS.has(key))) lower.push("env");
    if (layers.dotEnv?.has(key)) lower.push(".env");
    if (layers.toml?.has(key)) lower.push("config.toml");
    if (layers.db?.has(key)) lower.push("db");
    if (lower.length === 0) continue;
    const alias = tier0TomlKeyForEnvKey(key);
    warnings.push(
      `${key} is set in ${lower.join(", ")} but shadowed by prism.toml${alias ? ` (${alias})` : ""}`,
    );
  }
  return warnings;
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
