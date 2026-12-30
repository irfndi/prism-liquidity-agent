/**
 * `prism.toml` — Tier 0 operator file loader, injector, and canonical
 * serializer (`docs/config-layers.md` §6).
 *
 * Strict by design: any parse/schema/range/secret rejection applies NONE of
 * the file (one warning naming key+reason); lower layers still load. A SIGHUP
 * reload treats the rejection as a resolution failure and keeps the
 * last-known-good snapshot.
 */
// prism.toml serializer/merge boundary: parsed TOML documents are arbitrary
// nested tables re-emitted deterministically; every value is tag-validated
// before emission, so open table bindings are the serialization step itself.
// oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-unknown-parameters, typescript/no-base-to-string -- parsed TOML document serializer boundary (see above).
import { join } from "node:path";
import { parseDotEnvText, readConfigFile } from "../config-toml.js";
import { getPrismConfigDir } from "../paths.js";
import { VENUE_CONFIG_FIELDS } from "./sections/venue-paper-shared.js";
import {
  PRISM_TOML_SCHEMA_VERSION,
  TIER0_FIELDS,
  TIER0_SECTION_ORDER,
  isVenueConfigEnvKey,
  parseTier0TomlText,
  tier0FieldScalar,
  venueConfigFieldScalar,
  type RpcProvider,
  type Tier0FieldDef,
  type Tier0Preset,
} from "./tier0.js";

const PRISM_TOML_FILENAME = "prism.toml";

/**
 * Loader-internal marker set in the effective env whenever a valid Tier 0
 * `prism.toml` layer is applied. Tier 1 derivations gated on Tier 0 presence
 * read it; profiles with no `prism.toml` never carry it and stay byte-identical.
 */
export const TIER0_ACTIVE_ENV = "PRISM_TIER0_ACTIVE";

export function prismTomlPath(configDir: string = getPrismConfigDir()): string {
  return join(configDir, PRISM_TOML_FILENAME);
}

export interface PrismTomlLayer {
  readonly present: boolean;
  /** Effective mapped Tier 0 ENV values (explicit overrides preset expansion). */
  readonly values: ReadonlyMap<string, string>;
  /** Explicit values written in prism.toml, keyed by ENV key. */
  readonly explicit: ReadonlyMap<string, string>;
  /** Preset-expanded values (complete mapped Tier 0 map). */
  readonly preset: ReadonlyMap<string, string>;
  /** ENV key -> friendly toml alias for provenance/display. */
  readonly tomlKeys: ReadonlyMap<string, string>;
  readonly presetName: Tier0Preset | null;
  readonly provider: RpcProvider | null;
  /** Non-fatal diagnostics (e.g. rpc.provider credential missing). */
  readonly warnings: ReadonlyArray<string>;
  /** Non-null when the file itself was rejected/unreadable (one warning). */
  readonly parseError: string | null;
  readonly warning: string | null;
}

const EMPTY_MAP: ReadonlyMap<string, string> = new Map();

/**
 * Config dir that produced a parsed values map, so `applyPrismTomlLayer` can
 * honor flat-env precedence for `[venues.*]` keys against the sibling `.env`
 * even when the caller only forwards the values map.
 */
const VALUES_CONFIG_DIR: WeakMap<ReadonlyMap<string, string>, string> = new WeakMap();

function hasNonEmptyEnvValue(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

function dotEnvValuesForConfigDir(configDir: string): ReadonlyMap<string, string> {
  const read = readConfigFile(join(configDir, ".env"));
  if (read.kind !== "text") return EMPTY_MAP;
  return parseDotEnvText(read.text);
}

function filterVenueExplicit(
  explicit: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>>,
  dotEnv: ReadonlyMap<string, string>,
): ReadonlyMap<string, string> {
  let changed = false;
  const filtered = new Map<string, string>();
  for (const [key, value] of explicit) {
    if (
      isVenueConfigEnvKey(key) &&
      (hasNonEmptyEnvValue(env[key]) || hasNonEmptyEnvValue(dotEnv.get(key)))
    ) {
      changed = true;
      continue;
    }
    filtered.set(key, value);
  }
  return changed ? filtered : explicit;
}

function absentLayer(): PrismTomlLayer {
  return {
    present: false,
    values: EMPTY_MAP,
    explicit: EMPTY_MAP,
    preset: EMPTY_MAP,
    tomlKeys: EMPTY_MAP,
    presetName: null,
    provider: null,
    warnings: [],
    parseError: null,
    warning: null,
  };
}

function rejectedLayer(message: string): PrismTomlLayer {
  return {
    present: true,
    values: EMPTY_MAP,
    explicit: EMPTY_MAP,
    preset: EMPTY_MAP,
    tomlKeys: EMPTY_MAP,
    presetName: null,
    provider: null,
    warnings: [],
    parseError: message,
    warning: message,
  };
}

export function prismProviderWarnings(
  provider: RpcProvider,
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  if (provider === "helius" && (env.HELIUS_API_KEY ?? "").trim() === "") {
    return ['rpc.provider = "helius" requires HELIUS_API_KEY in .env or process env'];
  }
  if (provider === "custom" && (env.SOLANA_RPC_URL ?? "").trim() === "") {
    return ['rpc.provider = "custom" requires SOLANA_RPC_URL in .env or process env'];
  }
  return [];
}

/** Parse + validate prism.toml text; any failure yields one key+reason warning. */
export function parsePrismTomlText(text: string): PrismTomlLayer {
  const result = parseTier0TomlText(text);
  if (!result.ok) return rejectedLayer(result.message);
  return {
    present: true,
    values: result.values,
    explicit: result.explicit,
    preset: result.presetValues,
    tomlKeys: result.tomlKeys,
    presetName: result.preset,
    provider: result.provider,
    warnings: [],
    parseError: null,
    warning: null,
  };
}

/** Load `<configDir>/prism.toml` if present; absent is a silent no-op layer. */
export function loadPrismTomlLayer(
  configDir: string = getPrismConfigDir(),
  env: Readonly<Record<string, string | undefined>> = process.env,
): PrismTomlLayer {
  const read = readConfigFile(prismTomlPath(configDir));
  if (read.kind === "absent") return absentLayer();
  if (read.kind === "unreadable") {
    return rejectedLayer(`prism.toml unreadable: ${read.message}`);
  }
  const layer = parsePrismTomlText(read.text);
  VALUES_CONFIG_DIR.set(layer.values, configDir);
  if (layer.parseError !== null || layer.provider === null) return layer;
  const dotEnv = dotEnvValuesForConfigDir(configDir);
  const explicit = filterVenueExplicit(layer.explicit, env, dotEnv);
  const filteredLayer = explicit === layer.explicit ? layer : { ...layer, explicit };
  const warnings = prismProviderWarnings(layer.provider, env);
  return warnings.length === 0 ? filteredLayer : { ...filteredLayer, warnings };
}

/**
 * Inject mapped values into the environment. Tier 0 keys OVERWRITE process env
 * (`prism.toml > process env > .env > config.toml > DB > default`), while
 * structured `[venues.*]` keys are env-first (`process env / .env > prism.toml
 * > default`) so existing flat `RAYDIUM_PAPER_*` / `ORCA_PAPER_*` /
 * `DLMM_PRO_PAPER_*` pins keep winning over the structured table.
 */
export function applyPrismTomlLayer(
  values: ReadonlyMap<string, string>,
  env: Record<string, string | undefined> = process.env,
  configDir: string = VALUES_CONFIG_DIR.get(values) ?? getPrismConfigDir(),
): string[] {
  if (values.size > 0) env[TIER0_ACTIVE_ENV] = "1";
  const hasVenueKeys = [...values.keys()].some((key) => isVenueConfigEnvKey(key));
  const dotEnv = hasVenueKeys ? dotEnvValuesForConfigDir(configDir) : EMPTY_MAP;
  const applied: string[] = [];
  for (const [key, value] of values) {
    if (
      isVenueConfigEnvKey(key) &&
      (hasNonEmptyEnvValue(env[key]) || hasNonEmptyEnvValue(dotEnv.get(key)))
    ) {
      continue;
    }
    env[key] = value;
    applied.push(key);
  }
  return applied.sort();
}

export interface Tier0DocumentInput {
  readonly preset: Tier0Preset;
  readonly provider?: RpcProvider | undefined;
  readonly values: ReadonlyMap<string, string>;
}

function tier0ScalarFor(
  field: Tier0FieldDef,
  input: Tier0DocumentInput,
): number | boolean | string | null {
  const scalar = tier0FieldScalar(field, input.values, input.provider ?? "keyless");
  return scalar === null ? null : scalar.value;
}

type TomlScalar = string | number | boolean;
type TomlValue = TomlScalar | ReadonlyArray<TomlValue> | TomlTable;
type TomlTable = { [key: string]: TomlValue };

// oxlint-disable-next-line complexity -- one branch per Tier 0 section plus nested venue tables.
function buildKnownTier0Table(input: Tier0DocumentInput): TomlTable {
  const root: TomlTable = {
    schema_version: PRISM_TOML_SCHEMA_VERSION,
    preset: input.preset,
  };
  for (const section of TIER0_SECTION_ORDER) {
    const table: TomlTable = {};
    for (const field of TIER0_FIELDS) {
      if (field.section !== section) continue;
      const scalar = tier0ScalarFor(field, input);
      if (scalar !== null) table[field.name] = scalar;
    }
    if (Object.keys(table).length > 0) root[section] = table;
  }
  const venuesTable: TomlTable = {};
  for (const field of VENUE_CONFIG_FIELDS) {
    const scalar = venueConfigFieldScalar(field, input.values);
    if (scalar === null) continue;
    const [, venueName, leafName] = field.tomlKey.split(".");
    if (venueName === undefined || leafName === undefined) continue;
    const existing = venuesTable[venueName];
    const venueTable: TomlTable = isPlainMapping(existing) ? { ...existing } : {};
    venueTable[leafName] = scalar.kind === "array" ? [...scalar.value] : scalar.value;
    venuesTable[venueName] = venueTable;
  }
  if (Object.keys(venuesTable).length > 0) root.venues = venuesTable;
  return root;
}

function isPlainMapping(value: unknown): value is TomlTable {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function isTomlValue(value: unknown): value is TomlValue {
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object String]" || tag === "[object Number]" || tag === "[object Boolean]") {
    if (tag === "[object Number]" && !Number.isFinite(Number(value))) return false;
    return true;
  }
  if (Array.isArray(value)) return value.every(isTomlValue);
  if (tag === "[object Object]") {
    // SAFETY: the tag check above establishes a plain mapping; children recurse through the same guard.
    return Object.values(value as TomlTable).every(isTomlValue);
  }
  return false;
}

function mergeUnknownTable(known: TomlTable, existing: TomlTable): TomlTable {
  const merged: TomlTable = { ...known };
  const unknownKeys: string[] = [];
  for (const [key, value] of Object.entries(existing)) {
    const knownValue = merged[key];
    if (knownValue === undefined) {
      unknownKeys.push(key);
      continue;
    }
    if (isPlainMapping(knownValue) && isPlainMapping(value)) {
      merged[key] = mergeUnknownTable(knownValue, value);
    }
  }
  for (const key of unknownKeys.sort()) {
    const candidate = existing[key];
    if (isTomlValue(candidate)) merged[key] = candidate;
  }
  return merged;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- parsed TOML boundary: Bun.TOML output is validated by isPlainMapping/isTomlValue before merge.
function mergeUnknownIntoKnown(known: TomlTable, existing: unknown): TomlTable {
  if (!isPlainMapping(existing)) return known;
  return mergeUnknownTable(known, existing);
}

function formatKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function formatTomlValue(value: TomlValue): string {
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object String]") return JSON.stringify(value);
  if (tag === "[object Number]" || tag === "[object Boolean]") return String(value);
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(", ")}]`;
  return "{}";
}

function emitTable(path: string[], table: TomlTable, lines: string[]): void {
  const scalars: Array<readonly [string, TomlValue]> = [];
  const tables: Array<readonly [string, TomlTable]> = [];
  for (const [key, value] of Object.entries(table)) {
    if (isPlainMapping(value) && !Array.isArray(value)) tables.push([key, value]);
    else scalars.push([key, value]);
  }
  if (path.length > 0) {
    if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
    lines.push(`[${path.map(formatKey).join(".")}]`);
  }
  for (const [key, value] of scalars) {
    lines.push(`${formatKey(key)} = ${formatTomlValue(value)}`);
  }
  for (const [key, value] of tables) {
    emitTable([...path, key], value, lines);
  }
}

function serializeTomlTable(table: TomlTable): string {
  const lines: string[] = [];
  const topScalars: Array<readonly [string, TomlValue]> = [];
  const topTables: Array<readonly [string, TomlTable]> = [];
  for (const [key, value] of Object.entries(table)) {
    if (isPlainMapping(value) && !Array.isArray(value)) topTables.push([key, value]);
    else topScalars.push([key, value]);
  }
  for (const [key, value] of topScalars) {
    lines.push(`${formatKey(key)} = ${formatTomlValue(value)}`);
  }
  for (const [key, value] of topTables) {
    emitTable([key], value, lines);
  }
  return `${lines.join("\n")}\n`;
}

const PRISM_TOML_HEADER = "# prism.toml — the operator file. Keep secrets in .env.";

/** Deterministic canonical Tier 0 serializer (docs/config-layers.md §2.3). */
export function serializeTier0Toml(input: Tier0DocumentInput): string {
  const body = serializeTomlTable(buildKnownTier0Table(input));
  return `${PRISM_TOML_HEADER}\n${body}`;
}

/**
 * Merge managed Tier 0 values into an existing parsed prism.toml table,
 * preserving unknown user keys/sections, then serialize deterministically.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- parsed TOML boundary: Bun.TOML output is validated by isPlainMapping/isTomlValue before merge.
export function serializeMergedTier0Toml(existing: unknown, input: Tier0DocumentInput): string {
  const known = buildKnownTier0Table(input);
  const merged = mergeUnknownIntoKnown(known, existing);
  const body = serializeTomlTable(merged);
  return `${PRISM_TOML_HEADER}\n${body}`;
}

export { PRISM_TOML_SCHEMA_VERSION };
export type { RpcProvider, Tier0Preset };
