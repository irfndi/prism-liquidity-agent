/**
 * Config-layer document normalization: the TOML + `.env` parse and
 * normalization that happens before TypeScript zod/AppConfig validation.
 *
 * The Blood `config-layers` kernel is the primary path when its binary is
 * available; the TS implementation below is both the fallback on outage and
 * the parity oracle (`scripts/blood/oracle-config-layers.ts` imports it, so
 * the fixture cannot drift from the real TS loader functions). The emitted
 * document is byte-identical between the two paths on every fixture.
 *
 * Boundaries: typed AppConfig validation, defaults, derived policy, the
 * prism.toml/preset/DB precedence layers and the full runtime redaction path
 * stay TS.
 */
import {
  admitConfigTomlValues,
  parseConfigTomlTextTs,
  parseDotEnvTextTs,
  redactConfigValue,
  resolveConfigKeySource,
} from "./config-toml.js";
import {
  runConfigLayersKernelCases,
  type ConfigLayersDocument,
  type ConfigLayersEnvPair,
  type ConfigLayersKernelDeps,
} from "./blood-config-layers-kernel.js";

export type { ConfigLayersDocument, ConfigLayersEnvPair };

export interface ConfigLayersCaseInput {
  readonly name: string;
  readonly config_toml: string | null;
  readonly dotenv: string | null;
  readonly env: ReadonlyArray<ConfigLayersEnvPair>;
}

type ConfigLayersDocumentSource = "blood" | "ts";

interface ConfigLayersDocumentResult {
  readonly document: ConfigLayersDocument;
  readonly source: ConfigLayersDocumentSource;
}

const PARSE_FAILED = "config.toml parse failed";

function byKey(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedRecord(entries: ReadonlyArray<readonly [string, string]>) {
  return Object.fromEntries([...entries].sort(([a], [b]) => byKey(a, b)));
}

function sortedArrays(entries: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) {
  return Object.fromEntries(
    [...entries].sort(([a], [b]) => byKey(a, b)).map(([key, value]) => [key, [...value]]),
  );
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
  const parsed = parseConfigTomlTextTs(configToml);
  if (parsed.parseError !== null) {
    parseError = true;
    warnings.push(PARSE_FAILED);
  } else {
    for (const warning of parsed.warnings) warnings.push(warning);
  }
  for (const [key, value] of parsed.values) values.set(key, value);
  const admit = admitConfigTomlValues(parsed.values);
  for (const warning of admit.warnings) warnings.push(warning);
  admitted = new Map(admit.values);
  return { values, admitted, warnings, parseError };
}

/**
 * Pure TS normalization — the fallback and parity oracle. Uses the real
 * `engine/config-toml.ts` parser/admission/precedence/redaction functions.
 */
export function normalizeConfigLayersDocumentTs(c: ConfigLayersCaseInput): ConfigLayersDocument {
  const toml = readTomlParts(c.config_toml);
  const warnings = toml.warnings;

  const dotenv = c.dotenv !== null ? parseDotEnvTextTs(c.dotenv) : new Map<string, string>();
  const rawEnv: Record<string, string> = {};
  for (const { key, value } of c.env) rawEnv[key] = value;

  const effective = new Map<string, string>();
  const sources = new Map<string, string>();
  const shadowedEntries: Array<readonly [string, ReadonlyArray<string>]> = [];
  const keys = new Set<string>([...Object.keys(rawEnv), ...dotenv.keys(), ...toml.admitted.keys()]);
  for (const key of [...keys].sort()) {
    const resolved = resolveConfigKeySource(key, {
      rawEnv,
      dotEnv: dotenv,
      toml: toml.admitted,
    });
    if (resolved.source === null || resolved.value === null) continue;
    effective.set(key, redactConfigValue(key, resolved.value));
    sources.set(key, resolved.source);
    if (resolved.shadowed.length > 0) shadowedEntries.push([key, resolved.shadowed]);
  }

  warnings.sort(byKey);

  return {
    name: c.name,
    toml: sortedRecord([...toml.values.entries()]),
    admitted: sortedRecord([...toml.admitted.entries()]),
    dotenv: sortedRecord([...dotenv.entries()]),
    effective: sortedRecord([...effective.entries()]),
    sources: sortedRecord([...sources.entries()]),
    shadowed: sortedArrays(shadowedEntries),
    warnings,
    toml_parse_error: toml.parseError,
  };
}

/**
 * Normalize one config-layer document: Blood kernel primary, TS fallback on
 * outage. The source is returned alongside the document so tests/diagnostics
 * can assert the primary path actually ran.
 */
function normalizeConfigLayersDocumentWithSource(
  c: ConfigLayersCaseInput,
  deps: ConfigLayersKernelDeps = {},
): ConfigLayersDocumentResult {
  const docs = runConfigLayersKernelCases(
    [
      {
        name: c.name,
        configToml: c.config_toml,
        dotenv: c.dotenv,
        env: c.env,
      },
    ],
    deps,
  );
  const doc = docs?.[0];
  if (doc !== undefined) return { document: doc, source: "blood" };
  return { document: normalizeConfigLayersDocumentTs(c), source: "ts" };
}

export function normalizeConfigLayersDocument(
  c: ConfigLayersCaseInput,
  deps: ConfigLayersKernelDeps = {},
): ConfigLayersDocument {
  return normalizeConfigLayersDocumentWithSource(c, deps).document;
}
