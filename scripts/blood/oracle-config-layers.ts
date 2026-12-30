// TS oracle for the config-layers parity family
// (`native/blood/config_layers.blood`).
//
// The prototype models the loader's layer normalization only: flatten
// `config.toml` to ENV-style leaves, parse `.env`, admit the TOML leaves, merge
// env > .env > config.toml, and redact the effective display value. It runs
// the repository's real `engine/config-toml.ts` functions so the expected
// document cannot drift from the TS loader.
//
// Typed AppConfig folding, defaults, derived policy, DB sidecar and
// prism.toml layers stay outside this prototype (they still live in TS).

import { z } from "zod";
import {
  admitConfigTomlValues,
  parseConfigTomlText,
  parseDotEnvText,
  redactConfigValue,
  resolveConfigKeySource,
} from "../../engine/config-toml.js";

const stringMapSchema = z.record(z.string(), z.string());
const shadowedMapSchema = z.record(z.string(), z.array(z.string()));

export type ConfigLayersStringMap = z.infer<typeof stringMapSchema>;
export type ConfigLayersShadowedMap = z.infer<typeof shadowedMapSchema>;

export interface ConfigLayersEnvPair {
  readonly key: string;
  readonly value: string;
}

export interface ConfigLayersCase {
  readonly name: string;
  readonly config_toml: string | null;
  readonly dotenv: string | null;
  readonly env: ReadonlyArray<ConfigLayersEnvPair>;
}

export interface ConfigLayersDoc {
  readonly name: string;
  readonly toml: ConfigLayersStringMap;
  readonly admitted: ConfigLayersStringMap;
  readonly dotenv: ConfigLayersStringMap;
  readonly effective: ConfigLayersStringMap;
  readonly sources: ConfigLayersStringMap;
  readonly shadowed: ConfigLayersShadowedMap;
  readonly warnings: ReadonlyArray<string>;
  readonly toml_parse_error: boolean;
}

const PARSE_FAILED = "config.toml parse failed";

function byKey([a]: readonly [string, string], [b]: readonly [string, string]): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedRecord(entries: ReadonlyArray<readonly [string, string]>): ConfigLayersStringMap {
  const out: ConfigLayersStringMap = {};
  for (const [key, value] of [...entries].sort(byKey)) {
    out[key] = value;
  }
  return out;
}

function sortedArrays(
  entries: ReadonlyArray<readonly [string, ReadonlyArray<string>]>,
): ConfigLayersShadowedMap {
  const out: ConfigLayersShadowedMap = {};
  for (const [key, value] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[key] = [...value];
  }
  return out;
}

interface TomlParts {
  readonly values: Map<string, string>;
  readonly admitted: Map<string, string>;
  readonly warnings: string[];
  readonly parseError: boolean;
}

function readTomlParts(configToml: string | null): TomlParts {
  const values = new Map<string, string>();
  const warnings: string[] = [];
  let admitted = new Map<string, string>();
  let parseError = false;
  if (configToml === null) return { values, admitted, warnings, parseError };
  const parsed = parseConfigTomlText(configToml);
  if (parsed.parseError !== null) {
    parseError = true;
    warnings.push(PARSE_FAILED);
  } else {
    for (const w of parsed.warnings) warnings.push(w);
  }
  for (const [k, v] of parsed.values) values.set(k, v);
  const admit = admitConfigTomlValues(parsed.values);
  for (const w of admit.warnings) warnings.push(w);
  admitted = new Map(admit.values);
  return { values, admitted, warnings, parseError };
}

export function normalizeConfigLayers(c: ConfigLayersCase): ConfigLayersDoc {
  const toml = readTomlParts(c.config_toml);
  const tomlValues = toml.values;
  const admitted = toml.admitted;
  const warnings = toml.warnings;
  const tomlParseError = toml.parseError;

  const dotenv = c.dotenv !== null ? parseDotEnvText(c.dotenv) : new Map<string, string>();
  const rawEnv: Record<string, string> = {};
  for (const { key, value } of c.env) rawEnv[key] = value;

  const effective = new Map<string, string>();
  const sources = new Map<string, string>();
  const shadowedEntries: Array<readonly [string, ReadonlyArray<string>]> = [];
  const keys = new Set<string>([...Object.keys(rawEnv), ...dotenv.keys(), ...admitted.keys()]);
  for (const key of [...keys].sort()) {
    const resolved = resolveConfigKeySource(key, {
      rawEnv,
      dotEnv: dotenv,
      toml: admitted,
    });
    if (resolved.source === null || resolved.value === null) continue;
    effective.set(key, redactConfigValue(key, resolved.value));
    sources.set(key, resolved.source);
    if (resolved.shadowed.length > 0) shadowedEntries.push([key, resolved.shadowed]);
  }

  warnings.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    name: c.name,
    toml: sortedRecord([...tomlValues.entries()]),
    admitted: sortedRecord([...admitted.entries()]),
    dotenv: sortedRecord([...dotenv.entries()]),
    effective: sortedRecord([...effective.entries()]),
    sources: sortedRecord([...sources.entries()]),
    shadowed: sortedArrays(shadowedEntries),
    warnings,
    toml_parse_error: tomlParseError,
  };
}

function sortedMapEntries(map: Readonly<ConfigLayersStringMap>): Array<[string, string]> {
  return Object.keys(map)
    .sort()
    .map((key): [string, string] => [key, map[key] ?? ""]);
}

/** Canonical JSON of one normalized document, independent of key insertion order. */
export function canonicalDocument(doc: ConfigLayersDoc): string {
  const shadowed = Object.keys(doc.shadowed)
    .sort()
    .map((key): [string, string[]] => [key, [...(doc.shadowed[key] ?? [])]]);
  return JSON.stringify({
    name: doc.name,
    toml: sortedMapEntries(doc.toml),
    admitted: sortedMapEntries(doc.admitted),
    dotenv: sortedMapEntries(doc.dotenv),
    effective: sortedMapEntries(doc.effective),
    sources: sortedMapEntries(doc.sources),
    shadowed,
    warnings: [...doc.warnings],
    toml_parse_error: doc.toml_parse_error,
  });
}
