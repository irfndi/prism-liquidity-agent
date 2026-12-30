/**
 * Tier 0 operator schema (`docs/config-layers.md` §2).
 *
 * One data module owns the nested `prism.toml` shape, its mapping to ENV keys,
 * the shared numeric limit registry checks, and preset expansion. Strict by
 * design: unknown keys, wrong types/nesting, unknown presets, out-of-range
 * values, secret-shaped values, and env-only/secret/path keys reject the WHOLE
 * file with one key+reason diagnostic (never a partial apply).
 */
import { isEnvOnlyConfigKey } from "./fields.js";
import { numericConfigLimitFor, numericLimitViolation } from "./limits.js";
import type { JsonValue } from "../types.js";
import {
  DEFAULT_TIER0_PRESET,
  TIER0_PRESET_NAMES,
  TIER0_PRESET_TOML,
  isTier0Preset,
  type Tier0Preset,
} from "./presets.js";
import { configValueContainsSecret } from "../config-toml.js";
import { VENUE_CONFIG_FIELDS, type VenueConfigFieldSpec } from "./sections/venue-paper-shared.js";

export const PRISM_TOML_SCHEMA_VERSION = 1;
const RPC_PROVIDER_VALUES = ["keyless", "helius", "custom"] as const;
type RpcProvider = (typeof RPC_PROVIDER_VALUES)[number];
const REBALANCE_DIRECTION_VALUES = ["both", "up", "down"] as const;

type Tier0ValueKind = "number" | "boolean" | "enum";

export interface Tier0FieldDef {
  readonly tomlKey: string;
  readonly section: string;
  readonly name: string;
  /** ENV key(s) this Tier 0 leaf maps to. Empty for metadata-only selectors. */
  readonly envKeys: ReadonlyArray<string>;
  readonly kind: Tier0ValueKind;
  readonly enumValues?: ReadonlyArray<string> | undefined;
}

/** Ordered exactly like the canonical file in docs/config-layers.md §2.3. */
export const TIER0_FIELDS: ReadonlyArray<Tier0FieldDef> = [
  {
    tomlKey: "risk.max_position_size_pct",
    section: "risk",
    name: "max_position_size_pct",
    envKeys: ["MAX_ENTRY_SIZE_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.max_open_positions",
    section: "risk",
    name: "max_open_positions",
    envKeys: ["MAX_OPEN_POSITIONS"],
    kind: "number",
  },
  {
    tomlKey: "risk.max_pool_exposure_pct",
    section: "risk",
    name: "max_pool_exposure_pct",
    envKeys: ["MAX_PER_POOL_ALLOCATION_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.max_daily_drawdown_pct",
    section: "risk",
    name: "max_daily_drawdown_pct",
    envKeys: ["MAX_DAILY_DRAWDOWN_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.max_loss_pct",
    section: "risk",
    name: "max_loss_pct",
    envKeys: ["MAX_LOSS_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.stop_loss_pct",
    section: "risk",
    name: "stop_loss_pct",
    envKeys: ["STOP_LOSS_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.min_pool_tvl_usd",
    section: "risk",
    name: "min_pool_tvl_usd",
    envKeys: ["MIN_POOL_TVL_USD"],
    kind: "number",
  },
  {
    tomlKey: "risk.capital_policy_enabled",
    section: "risk",
    name: "capital_policy_enabled",
    envKeys: ["CAPITAL_POLICY_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "risk.capital_per_position_pct",
    section: "risk",
    name: "capital_per_position_pct",
    envKeys: ["CAPITAL_PER_POSITION_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.capital_deployed_pct",
    section: "risk",
    name: "capital_deployed_pct",
    envKeys: ["CAPITAL_DEPLOYED_PCT"],
    kind: "number",
  },
  {
    tomlKey: "risk.rebalance_direction",
    section: "risk",
    name: "rebalance_direction",
    envKeys: ["REBALANCE_DIRECTION"],
    kind: "enum",
    enumValues: REBALANCE_DIRECTION_VALUES,
  },
  {
    tomlKey: "risk.position_risk_poll_ms",
    section: "risk",
    name: "position_risk_poll_ms",
    envKeys: ["POSITION_RISK_POLL_MS"],
    kind: "number",
  },
  {
    tomlKey: "trading.paper",
    section: "trading",
    name: "paper",
    envKeys: ["PAPER_TRADING"],
    kind: "boolean",
  },
  {
    tomlKey: "trading.min_ticket_usd",
    section: "trading",
    name: "min_ticket_usd",
    envKeys: ["MIN_ENTRY_SIZE_USD"],
    kind: "number",
  },
  {
    tomlKey: "lanes.market_scan",
    section: "lanes",
    name: "market_scan",
    envKeys: ["MARKET_SCAN_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "lanes.ladder",
    section: "lanes",
    name: "ladder",
    envKeys: ["LADDER_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "lanes.runner",
    section: "lanes",
    name: "runner",
    envKeys: ["MARKET_SCAN_RUNNER_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "lanes.launch",
    section: "lanes",
    name: "launch",
    envKeys: ["LAUNCH_EXECUTION_ENABLED", "LAUNCH_SCAN_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "lanes.hot_window",
    section: "lanes",
    name: "hot_window",
    envKeys: ["HOT_WINDOW_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "lanes.fallen_angel",
    section: "lanes",
    name: "fallen_angel",
    envKeys: ["FALLEN_ANGEL_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "kill_switches.pool_loss_breaker",
    section: "kill_switches",
    name: "pool_loss_breaker",
    envKeys: ["POOL_PNL_KILL_SWITCH_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "kill_switches.max_consecutive_failures",
    section: "kill_switches",
    name: "max_consecutive_failures",
    envKeys: ["MAX_CONSECUTIVE_EXECUTION_FAILURES"],
    kind: "number",
  },
  {
    tomlKey: "data.dexscreener",
    section: "data",
    name: "dexscreener",
    envKeys: ["DEXSCREENER_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "data.geckoterminal",
    section: "data",
    name: "geckoterminal",
    envKeys: ["GECKO_TERMINAL_ENABLED"],
    kind: "boolean",
  },
  {
    tomlKey: "rpc.provider",
    section: "rpc",
    name: "provider",
    envKeys: [],
    kind: "enum",
    enumValues: RPC_PROVIDER_VALUES,
  },
];

export const TIER0_SECTION_ORDER: ReadonlyArray<string> = [
  "risk",
  "trading",
  "lanes",
  "kill_switches",
  "data",
  "rpc",
];

export const TIER0_ENV_KEYS: ReadonlyArray<string> = TIER0_FIELDS.flatMap((field) => [
  ...field.envKeys,
]);

/** ENV key -> friendly toml key (lanes.launch maps both launch env keys). */
export const TIER0_ENV_TO_TOML_KEY: Readonly<Record<string, string>> = Object.fromEntries(
  TIER0_FIELDS.flatMap((field) => field.envKeys.map((envKey) => [envKey, field.tomlKey] as const)),
);

const TIER0_TOML_KEY_TO_FIELD: ReadonlyMap<string, Tier0FieldDef> = new Map(
  TIER0_FIELDS.map((field) => [field.tomlKey, field]),
);

const VENUE_CONFIG_ENV_KEYS: ReadonlySet<string> = new Set(
  VENUE_CONFIG_FIELDS.map((field) => field.envKey),
);
const VENUE_FIELDS_BY_TOML_KEY: ReadonlyMap<string, VenueConfigFieldSpec> = new Map(
  VENUE_CONFIG_FIELDS.map((field) => [field.tomlKey, field]),
);
const VENUE_TOML_KEY_BY_ENV_KEY: ReadonlyMap<string, string> = new Map(
  VENUE_CONFIG_FIELDS.map((field) => [field.envKey, field.tomlKey]),
);
const VENUE_IDS: ReadonlyArray<string> = ["raydium", "orca", "dlmm_pro"];

/** True when `key` is a canonical venue knob mapped by `prism.toml` `[venues.*]`. */
export function isVenueConfigEnvKey(key: string): boolean {
  return VENUE_CONFIG_ENV_KEYS.has(key);
}

/**
 * The code-default value of each Tier 0 ENV key in the pre-v3 loader (used by
 * `prism config migrate` to preserve behaviour when it materializes explicit
 * overrides against the chosen preset).
 */
export const TIER0_V2_CODE_DEFAULTS: ReadonlyMap<string, string> = new Map([
  ["MAX_ENTRY_SIZE_PCT", "0.05"],
  ["MAX_OPEN_POSITIONS", "3"],
  ["MAX_PER_POOL_ALLOCATION_PCT", "0.4"],
  ["MAX_DAILY_DRAWDOWN_PCT", "5"],
  ["STOP_LOSS_PCT", "0.15"],
  ["MAX_LOSS_PCT", "0.15"],
  ["MIN_POOL_TVL_USD", "50000"],
  ["CAPITAL_POLICY_ENABLED", "false"],
  ["CAPITAL_PER_POSITION_PCT", "0"],
  ["CAPITAL_DEPLOYED_PCT", "0"],
  ["REBALANCE_DIRECTION", "both"],
  ["POSITION_RISK_POLL_MS", "30000"],
  ["PAPER_TRADING", "true"],
  ["MIN_ENTRY_SIZE_USD", "0"],
  ["MARKET_SCAN_ENABLED", "false"],
  ["LADDER_ENABLED", "false"],
  ["MARKET_SCAN_RUNNER_ENABLED", "false"],
  ["LAUNCH_EXECUTION_ENABLED", "false"],
  ["LAUNCH_SCAN_ENABLED", "false"],
  ["HOT_WINDOW_ENABLED", "false"],
  ["FALLEN_ANGEL_ENABLED", "false"],
  ["POOL_PNL_KILL_SWITCH_ENABLED", "false"],
  ["MAX_CONSECUTIVE_EXECUTION_FAILURES", "3"],
  ["DEXSCREENER_ENABLED", "true"],
  ["GECKO_TERMINAL_ENABLED", "true"],
]);

export function tier0TomlKeyForEnvKey(envKey: string): string | undefined {
  return TIER0_ENV_TO_TOML_KEY[envKey] ?? VENUE_TOML_KEY_BY_ENV_KEY.get(envKey);
}

export function resolveTier0EnvKey(aliasOrEnvKey: string): string | undefined {
  if (TIER0_ENV_KEYS.includes(aliasOrEnvKey) || VENUE_CONFIG_ENV_KEYS.has(aliasOrEnvKey)) {
    return aliasOrEnvKey;
  }
  const field = TIER0_TOML_KEY_TO_FIELD.get(aliasOrEnvKey);
  if (field !== undefined) return field.envKeys[0];
  return VENUE_FIELDS_BY_TOML_KEY.get(aliasOrEnvKey)?.envKey;
}

type PlainMapping = { readonly [key: string]: JsonValue };

function isPlainMapping(value: JsonValue | undefined): value is PlainMapping {
  return Object.prototype.toString.call(value) === "[object Object]";
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- parser boundary: Bun.TOML.parse output is untrusted-shaped and tag-validated here.
function isUntrustedPlainMapping(value: unknown): value is PlainMapping {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function isStringValue(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isNumberValue(value: JsonValue | undefined): value is number {
  return Object.prototype.toString.call(value) === "[object Number]";
}

function isBooleanValue(value: JsonValue | undefined): value is boolean {
  return Object.prototype.toString.call(value) === "[object Boolean]";
}

function formatBooleanEnv(value: boolean): string {
  return value ? "true" : "false";
}

interface Tier0ParseSuccess {
  readonly ok: true;
  readonly preset: Tier0Preset;
  readonly provider: RpcProvider;
  /** Explicit values written in the file, keyed by ENV key. */
  readonly explicit: ReadonlyMap<string, string>;
  /** Preset-expanded values (all mapped Tier 0 ENV keys). */
  readonly presetValues: ReadonlyMap<string, string>;
  /** Effective map: preset expansion overridden by explicit file keys. */
  readonly values: ReadonlyMap<string, string>;
  /** ENV key -> friendly toml key for provenance/display. */
  readonly tomlKeys: ReadonlyMap<string, string>;
}

interface Tier0ParseFailure {
  readonly ok: false;
  readonly key: string;
  readonly reason: string;
  readonly message: string;
}

export type Tier0ParseResult = Tier0ParseSuccess | Tier0ParseFailure;

function failure(key: string, reason: string): Tier0ParseFailure {
  return { ok: false, key, reason, message: `prism.toml rejected: ${key}: ${reason}` };
}

function isForbiddenKeyName(name: string): string | null {
  const upper = name.toUpperCase();
  if (
    isEnvOnlyConfigKey(upper) ||
    upper === "SQLITE_DB_PATH" ||
    upper === "PRISM_CONFIG_DIR" ||
    upper === "PRISM_DATA_DIR" ||
    upper.endsWith("_PATH")
  ) {
    return "secret/env-only/path keys are forbidden in prism.toml (keep secrets in .env)";
  }
  // Secret/env-only suffix classification is centralized in fields.ts
  // (`isEnvOnlyConfigKey` above); do not duplicate the credential-suffix
  // regex here, or an allowlisted non-credential key such as
  // MAX_POSITIONS_PER_TOKEN would be rejected by a second, divergent screen.
  // Embedded credential shapes are still forbidden even when they are not a
  // name suffix.
  if (/api[-_]?key/i.test(name)) {
    return "secret/env-only keys are forbidden in prism.toml (keep secrets in .env)";
  }
  return null;
}

function editDistance(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prev = Array.from({ length: cols }, (_, j) => j);
  for (let i = 1; i < rows; i++) {
    const cur = [i];
    for (let j = 1; j < cols; j++) {
      cur.push(
        Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)),
      );
    }
    prev = cur;
  }
  return prev[b.length]!;
}

function nearestTier0TomlKey(candidates: ReadonlyArray<string>, key: string): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const distance = editDistance(key, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best !== undefined && bestDistance <= 4 ? best : undefined;
}

function unknownKeyReason(tomlKey: string, name: string, section?: string): string {
  const forbidden = isForbiddenKeyName(name);
  if (forbidden !== null) return forbidden;
  const candidates =
    section !== undefined
      ? TIER0_FIELDS.filter((field) => field.section === section).map((field) => field.tomlKey)
      : [...TIER0_SECTION_ORDER, "venues", "schema_version", "preset"];
  const suggestion = nearestTier0TomlKey(candidates, tomlKey);
  return suggestion === undefined
    ? "unknown key (not part of the Tier 0 schema)"
    : `unknown key (did you mean ${suggestion}?)`;
}

// oxlint-disable-next-line complexity -- one branch per Tier 0 scalar kind (enum/boolean/number + limits).
function validateFieldValue(
  field: Tier0FieldDef,
  value: JsonValue,
):
  | { readonly ok: true; readonly envValue: string | null; readonly provider?: RpcProvider }
  | Tier0ParseFailure {
  if (field.kind === "enum") {
    if (!isStringValue(value)) {
      return failure(
        field.tomlKey,
        `expected a string (one of ${field.enumValues?.join("|") ?? ""})`,
      );
    }
    if (configValueContainsSecret(value)) {
      return failure(field.tomlKey, "secret-shaped values are forbidden in prism.toml");
    }
    if (!(field.enumValues ?? []).includes(value)) {
      return failure(
        field.tomlKey,
        `invalid value "${value}" (expected one of ${field.enumValues?.join("|") ?? ""})`,
      );
    }
    if (field.envKeys.length === 0) {
      const provider = RPC_PROVIDER_VALUES.find((candidate) => candidate === value);
      if (provider === undefined) {
        return failure(
          field.tomlKey,
          `invalid value "${value}" (expected one of ${field.enumValues?.join("|") ?? ""})`,
        );
      }
      return { ok: true, envValue: null, provider };
    }
    return { ok: true, envValue: value };
  }
  if (field.kind === "boolean") {
    if (!isBooleanValue(value)) return failure(field.tomlKey, "expected a boolean (true/false)");
    return { ok: true, envValue: formatBooleanEnv(value) };
  }
  if (!isNumberValue(value) || !Number.isFinite(value)) {
    return failure(field.tomlKey, "expected a finite number");
  }
  const limitKey = field.envKeys[0];
  if (limitKey !== undefined) {
    if (numericConfigLimitFor(limitKey) === undefined) {
      return failure(field.tomlKey, "has no shared limit registry entry");
    }
    const violation = numericLimitViolation(limitKey, value);
    if (violation !== null) return failure(field.tomlKey, violation);
  }
  return { ok: true, envValue: String(value) };
}

// oxlint-disable-next-line complexity -- one branch per venue scalar kind (boolean/number/pubkey-list).
function validateVenueFieldValue(
  field: VenueConfigFieldSpec,
  value: JsonValue,
): { readonly ok: true; readonly envValue: string } | Tier0ParseFailure {
  if (field.kind === "boolean") {
    if (!isBooleanValue(value)) return failure(field.tomlKey, "expected a boolean (true/false)");
    return { ok: true, envValue: formatBooleanEnv(value) };
  }
  if (field.kind === "number") {
    if (!isNumberValue(value) || !Number.isFinite(value)) {
      return failure(field.tomlKey, "expected a finite number");
    }
    if (field.integer === true && !Number.isInteger(value)) {
      return failure(field.tomlKey, "must be an integer");
    }
    if (field.min !== undefined && value < field.min) {
      return failure(field.tomlKey, `must be >= ${field.min}`);
    }
    if (field.max !== undefined && value > field.max) {
      return failure(field.tomlKey, `must be <= ${field.max}`);
    }
    return { ok: true, envValue: String(value) };
  }
  if (isStringValue(value)) {
    if (configValueContainsSecret(value)) {
      return failure(field.tomlKey, "secret-shaped values are forbidden in prism.toml");
    }
    return { ok: true, envValue: value };
  }
  if (!Array.isArray(value)) {
    return failure(field.tomlKey, "expected a list of strings or a comma-separated string");
  }
  const entries: string[] = [];
  for (const item of value) {
    if (!isStringValue(item)) return failure(field.tomlKey, "expected a list of strings");
    if (configValueContainsSecret(item)) {
      return failure(field.tomlKey, "secret-shaped values are forbidden in prism.toml");
    }
    const trimmed = item.trim();
    if (trimmed !== "") entries.push(trimmed);
  }
  return { ok: true, envValue: entries.join(",") };
}

function unknownVenueLeafReason(venue: string, leaf: string): string {
  const forbidden = isForbiddenKeyName(leaf);
  if (forbidden !== null) return forbidden;
  const tomlKey = `venues.${venue}.${leaf}`;
  const candidates = VENUE_CONFIG_FIELDS.filter((field) => field.venue === venue).map(
    (field) => field.tomlKey,
  );
  const suggestion = nearestTier0TomlKey(candidates, tomlKey);
  return suggestion === undefined
    ? "unknown key (not part of the venue config schema)"
    : `unknown key (did you mean ${suggestion}?)`;
}

function parseVenueTables(
  venues: PlainMapping,
  explicit: Map<string, string>,
): { readonly ok: true } | Tier0ParseFailure {
  for (const [venueName, venueValue] of Object.entries(venues)) {
    if (!VENUE_IDS.includes(venueName)) {
      const suggestion = nearestTier0TomlKey(VENUE_IDS, venueName);
      return failure(
        `venues.${venueName}`,
        suggestion === undefined
          ? `unknown venue (expected ${VENUE_IDS.join("|")})`
          : `unknown venue (did you mean ${suggestion}?)`,
      );
    }
    if (!isPlainMapping(venueValue)) {
      return failure(`venues.${venueName}`, "expected a table");
    }
    for (const [leafName, leafValue] of Object.entries(venueValue)) {
      const tomlKey = `venues.${venueName}.${leafName}`;
      const field = VENUE_FIELDS_BY_TOML_KEY.get(tomlKey);
      if (field === undefined) {
        return failure(tomlKey, unknownVenueLeafReason(venueName, leafName));
      }
      if (isStringValue(leafValue) && configValueContainsSecret(leafValue)) {
        return failure(tomlKey, "secret-shaped values are forbidden in prism.toml");
      }
      const validated = validateVenueFieldValue(field, leafValue);
      if (!validated.ok) return validated;
      explicit.set(field.envKey, validated.envValue);
    }
  }
  return { ok: true };
}

// oxlint-disable-next-line complexity -- preset extraction validates each field kind against trusted snippets.
function parsePresetBundle(preset: Tier0Preset): ReadonlyMap<string, string> {
  const parsed: unknown = Bun.TOML.parse(TIER0_PRESET_TOML[preset]);
  if (!isUntrustedPlainMapping(parsed)) {
    throw new Error(`preset ${preset} is not a TOML table`);
  }
  const env = new Map<string, string>();
  for (const field of TIER0_FIELDS) {
    if (field.envKeys.length === 0) continue;
    const section = parsed[field.section];
    const value = isPlainMapping(section) ? section[field.name] : undefined;
    if (field.kind === "boolean") {
      if (!isBooleanValue(value)) throw new Error(`preset ${preset} missing ${field.tomlKey}`);
      for (const envKey of field.envKeys) env.set(envKey, formatBooleanEnv(value));
    } else if (field.kind === "number") {
      if (!isNumberValue(value) || !Number.isFinite(value)) {
        throw new Error(`preset ${preset} missing ${field.tomlKey}`);
      }
      for (const envKey of field.envKeys) env.set(envKey, String(value));
    } else {
      if (!isStringValue(value) || !(field.enumValues ?? []).includes(value)) {
        throw new Error(`preset ${preset} invalid ${field.tomlKey}`);
      }
      for (const envKey of field.envKeys) env.set(envKey, value);
    }
  }
  const venues = parsed.venues;
  if (isPlainMapping(venues)) {
    for (const [venueName, venueValue] of Object.entries(venues)) {
      if (!isPlainMapping(venueValue)) {
        throw new Error(`preset ${preset} venues.${venueName} must be a table`);
      }
      for (const [leafName, leafValue] of Object.entries(venueValue)) {
        const field = VENUE_FIELDS_BY_TOML_KEY.get(`venues.${venueName}.${leafName}`);
        if (field === undefined) {
          throw new Error(`preset ${preset} unknown key venues.${venueName}.${leafName}`);
        }
        const validated = validateVenueFieldValue(field, leafValue);
        if (!validated.ok) {
          throw new Error(`preset ${preset} invalid ${field.tomlKey}: ${validated.reason}`);
        }
        env.set(field.envKey, validated.envValue);
      }
    }
  }
  return env;
}

const presetBundleCache = new Map<Tier0Preset, ReadonlyMap<string, string>>();

/** Expand a named preset into a plain ENV-key -> value map (Tier 0 keys only). */
export function expandTier0Preset(preset: Tier0Preset): ReadonlyMap<string, string> {
  const cached = presetBundleCache.get(preset);
  if (cached !== undefined) return cached;
  const bundle = parsePresetBundle(preset);
  presetBundleCache.set(preset, bundle);
  return bundle;
}

function presetProviderFor(preset: Tier0Preset): RpcProvider {
  const parsed: unknown = Bun.TOML.parse(TIER0_PRESET_TOML[preset]);
  const rpc =
    isUntrustedPlainMapping(parsed) && isPlainMapping(parsed.rpc) ? parsed.rpc.provider : undefined;
  if (!isStringValue(rpc)) return "keyless";
  return RPC_PROVIDER_VALUES.find((candidate) => candidate === rpc) ?? "keyless";
}

// oxlint-disable-next-line complexity -- strict schema walks every top-level key/section/leaf once.
function parseTier0Document(
  parsed: JsonValue,
  opts: { readonly requireSchemaVersion: boolean },
): Tier0ParseResult {
  if (!isPlainMapping(parsed)) return failure("prism.toml", "root must be a TOML table");

  let schemaVersion: number | undefined;
  let presetName: Tier0Preset = DEFAULT_TIER0_PRESET;
  let explicitProvider: RpcProvider | undefined;
  const explicit = new Map<string, string>();

  for (const [key, value] of Object.entries(parsed)) {
    if (key === "schema_version") {
      if (!isNumberValue(value) || !Number.isFinite(value) || !Number.isInteger(value)) {
        return failure("schema_version", "must be the integer 1");
      }
      schemaVersion = value;
      continue;
    }
    if (key === "preset") {
      if (!isStringValue(value)) return failure("preset", "must be a string");
      if (!isTier0Preset(value)) {
        return failure(
          "preset",
          `unknown preset "${value}" (expected ${TIER0_PRESET_NAMES.join("|")})`,
        );
      }
      presetName = value;
      continue;
    }
    if (key === "venues") {
      if (!isPlainMapping(value)) return failure("venues", "expected a table");
      const venuesParsed = parseVenueTables(value, explicit);
      if (!venuesParsed.ok) return venuesParsed;
      continue;
    }
    if (!TIER0_SECTION_ORDER.includes(key)) {
      return failure(key, unknownKeyReason(key, key));
    }
    if (!isPlainMapping(value)) {
      return failure(key, "expected a table");
    }
    for (const [leafName, leafValue] of Object.entries(value)) {
      const tomlKey = `${key}.${leafName}`;
      const field = TIER0_TOML_KEY_TO_FIELD.get(tomlKey);
      if (field === undefined) {
        return failure(tomlKey, unknownKeyReason(tomlKey, leafName, key));
      }
      if (isStringValue(leafValue) && configValueContainsSecret(leafValue)) {
        return failure(tomlKey, "secret-shaped values are forbidden in prism.toml");
      }
      const validated = validateFieldValue(field, leafValue);
      if (!validated.ok) return validated;
      if (field.kind === "enum" && field.envKeys.length === 0) {
        if (validated.provider !== undefined) explicitProvider = validated.provider;
        continue;
      }
      if (validated.envValue !== null) {
        for (const envKey of field.envKeys) explicit.set(envKey, validated.envValue);
      }
    }
  }

  if (opts.requireSchemaVersion && schemaVersion === undefined) {
    return failure("schema_version", "is required and must be 1");
  }
  if (schemaVersion !== undefined && schemaVersion !== PRISM_TOML_SCHEMA_VERSION) {
    return failure(
      "schema_version",
      `unsupported schema_version ${schemaVersion} (this Prism supports ${PRISM_TOML_SCHEMA_VERSION})`,
    );
  }

  const presetBase = expandTier0Preset(presetName);
  // T1-11: when the operator picks the loss envelope, the preset's default
  // `stop_loss_pct` must not pin the soft stop back to 0.15 — the envelope
  // derives it (unless the file explicitly pins risk.stop_loss_pct). Drop it
  // from the preset layer too (not just the effective values), so `config
  // show` resolves the same value the engine runs and does not report a
  // lower-layer stop as shadowed by the discarded preset default.
  const dropPresetStop = explicit.has("MAX_LOSS_PCT") && !explicit.has("STOP_LOSS_PCT");
  const presetValues = dropPresetStop
    ? new Map([...presetBase].filter(([envKey]) => envKey !== "STOP_LOSS_PCT"))
    : presetBase;
  const values = new Map<string, string>(presetValues);
  for (const [envKey, value] of explicit) values.set(envKey, value);
  const provider = explicitProvider ?? presetProviderFor(presetName);

  if (presetName === "research" && values.get("PAPER_TRADING") === "false") {
    return failure(
      "trading.paper",
      "research preset is paper-only (trading.paper = false is refused)",
    );
  }

  const tomlKeys = new Map<string, string>();
  for (const field of TIER0_FIELDS) {
    for (const envKey of field.envKeys) tomlKeys.set(envKey, field.tomlKey);
  }
  for (const field of VENUE_CONFIG_FIELDS) tomlKeys.set(field.envKey, field.tomlKey);

  return {
    ok: true,
    preset: presetName,
    provider,
    explicit,
    presetValues,
    values,
    tomlKeys,
  };
}

/** Parse + strictly validate `prism.toml` text with preset expansion. */
export function parseTier0TomlText(text: string): Tier0ParseResult {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (err) {
    return failure(
      "prism.toml",
      `parse failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isUntrustedPlainMapping(parsed)) return failure("prism.toml", "root must be a TOML table");
  return parseTier0Document(parsed, { requireSchemaVersion: true });
}

/** Convert a validated ENV-key map into TOML-friendly typed values for serialization. */
// oxlint-disable-next-line complexity -- one branch per scalar kind plus boolean literal spellings.
export function tier0FieldScalar(
  field: Tier0FieldDef,
  values: ReadonlyMap<string, string>,
  provider: RpcProvider,
):
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string }
  | null {
  if (field.kind === "enum") {
    if (field.envKeys.length === 0) return { kind: "string", value: provider };
    const raw = values.get(field.envKeys[0] ?? "")?.trim();
    if (raw === undefined || !(field.enumValues ?? []).includes(raw)) return null;
    return { kind: "string", value: raw };
  }
  const raw = values.get(field.envKeys[0] ?? "");
  if (raw === undefined) return null;
  if (field.kind === "boolean") {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized === "true" ||
      normalized === "yes" ||
      normalized === "on" ||
      normalized === "1"
    ) {
      return { kind: "boolean", value: true };
    }
    if (
      normalized === "false" ||
      normalized === "no" ||
      normalized === "off" ||
      normalized === "0"
    ) {
      return { kind: "boolean", value: false };
    }
    return null;
  }
  const number = Number(raw.trim());
  if (!Number.isFinite(number)) return null;
  return { kind: "number", value: number };
}

/** Typed TOML scalar for one venue field from the effective ENV-key map. */
// oxlint-disable-next-line complexity -- one branch per venue scalar kind (boolean/number/pubkey-list).
export function venueConfigFieldScalar(
  field: VenueConfigFieldSpec,
  values: ReadonlyMap<string, string>,
):
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "array"; readonly value: ReadonlyArray<string> }
  | null {
  const raw = values.get(field.envKey);
  if (raw === undefined) return null;
  if (field.kind === "boolean") {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized === "true" ||
      normalized === "yes" ||
      normalized === "on" ||
      normalized === "1"
    ) {
      return { kind: "boolean", value: true };
    }
    if (
      normalized === "false" ||
      normalized === "no" ||
      normalized === "off" ||
      normalized === "0"
    ) {
      return { kind: "boolean", value: false };
    }
    return null;
  }
  if (field.kind === "number") {
    const number = Number(raw.trim());
    if (!Number.isFinite(number)) return null;
    return { kind: "number", value: number };
  }
  const entries = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return { kind: "array", value: entries };
}

export type { RpcProvider, Tier0Preset };
