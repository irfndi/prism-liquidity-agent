/**
 * Synchronous client for the Blood `config-layers` kernel family
 * (`native/blood/config_layers.blood`): the TOML + `.env` parse and layer
 * normalization document that runs before the TypeScript zod/AppConfig
 * validation.
 *
 * The config loader is synchronous (it runs at process boot before any
 * Effect layer), so this invokes the `prism-blood-kernels` binary directly
 * through the shared frame runner instead of the async persistent worker.
 * Binary resolution follows `bloodBinaryPath`: `PRISM_BLOOD_BIN`, bundled
 * lib, PATH, then the local parity build. Every failure (missing binary,
 * timeout, malformed output, count/name mismatch) returns null so the caller
 * falls back to the TypeScript implementation and the parity oracle.
 *
 * Secret custody: the Blood binary is pre-alpha and must never receive a
 * wallet key, API key or credential-bearing URL. Secret-named `.env`
 * assignments and credential values are removed TS-side before the payload is
 * written; secret TOML leaves are value-redacted (the key line stays so the
 * kernel reproduces the loader's env-only admission warnings). The kernel
 * client merges the TS-parsed authoritative values back into the returned
 * document, so its output remains byte-identical to the TS oracle. When a
 * payload cannot be proven lossless after redaction the whole batch returns
 * null and the caller takes the TS path — a leak is never traded for parity.
 *
 * Typed AppConfig validation, defaults, the prism.toml/preset/DB precedence
 * layers, derived policy and the full runtime redaction path stay TS.
 */
import { z } from "zod";
import { bloodFrameText } from "./blood-binary.js";
import { bloodBinaryPath } from "./blood-binary-path.js";
import { isSecretConfigKey } from "./config/fields.js";
import {
  configSecretValueWarning,
  configValueContainsSecret,
  partitionDotEnvText,
  redactConfigValue,
  redactSecretTomlLeaves,
  resolveConfigKeySource,
} from "./config-toml-core.js";

const CONFIG_LAYERS_FAMILY = "config-layers";

const stringMapSchema = z.record(z.string(), z.string());
const shadowedMapSchema = z.record(z.string(), z.array(z.string()));

const documentSchema = z.object({
  name: z.string(),
  toml: stringMapSchema,
  admitted: stringMapSchema,
  dotenv: stringMapSchema,
  effective: stringMapSchema,
  sources: stringMapSchema,
  shadowed: shadowedMapSchema,
  warnings: z.array(z.string()),
  toml_parse_error: z.boolean(),
});

const outputSchema = z.object({ cases: z.array(documentSchema) });

export type ConfigLayersDocument = z.infer<typeof documentSchema>;

export interface ConfigLayersEnvPair {
  readonly key: string;
  readonly value: string;
}

export interface ConfigLayersKernelCase {
  readonly name: string;
  readonly configToml: string | null;
  readonly dotenv: string | null;
  readonly env: ReadonlyArray<ConfigLayersEnvPair>;
}

export interface ConfigLayersKernelDeps {
  /** Explicit binary path; `null` forces the TS fallback (tests/outage). */
  readonly binary?: string | null | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /**
   * Distinguishes a custody refusal (`unsanitizable`) from a missing binary
   * (`unavailable`) or a failed/malformed kernel run (`kernel_error`) without
   * changing the null-return contract callers already handle.
   */
  readonly onFallback?:
    | ((reason: "unavailable" | "unsanitizable" | "kernel_error") => void)
    | undefined;
}

interface PreparedCase {
  readonly payload: ConfigLayersKernelCase;
  readonly rawEnv: Readonly<Record<string, string>>;
  readonly retainedDotEnv: ReadonlyMap<string, string>;
  readonly retainedEnv: ReadonlyMap<string, string>;
  readonly retainedToml: ReadonlyMap<string, string>;
  readonly removedToml: ReadonlyMap<string, string>;
}

/**
 * Split one case into the secret-free payload the kernel may see plus the
 * authoritative TS-side values merged back afterwards. Returns null when a
 * value cannot be removed/redacted without changing non-secret semantics.
 */
function prepareCase(input: ConfigLayersKernelCase): PreparedCase | null {
  const rawEnv: Record<string, string> = {};
  const retainedEnv = new Map<string, string>();
  const env: ConfigLayersEnvPair[] = [];
  for (const pair of input.env) {
    rawEnv[pair.key] = pair.value;
    if (isSecretConfigKey(pair.key) || configValueContainsSecret(pair.value)) {
      retainedEnv.set(pair.key, pair.value);
    } else {
      env.push(pair);
    }
  }

  let configToml = input.configToml;
  let retainedToml: ReadonlyMap<string, string> = new Map();
  let removedToml: ReadonlyMap<string, string> = new Map();
  if (configToml !== null) {
    const safe = redactSecretTomlLeaves(configToml);
    if (safe === null) return null;
    configToml = safe.text;
    retainedToml = safe.retained;
    removedToml = safe.removed;
  }

  let dotenv = input.dotenv;
  let retainedDotEnv: ReadonlyMap<string, string> = new Map();
  if (dotenv !== null) {
    const safe = partitionDotEnvText(dotenv);
    if (safe === null) return null;
    dotenv = safe.text;
    retainedDotEnv = safe.retained;
  }

  return {
    payload: { name: input.name, configToml, dotenv, env },
    rawEnv,
    retainedDotEnv,
    retainedEnv,
    retainedToml,
    removedToml,
  };
}

function casePayload(c: ConfigLayersKernelCase) {
  return {
    name: c.name,
    config_toml: c.configToml,
    dotenv: c.dotenv,
    env: c.env.map((pair) => ({ key: pair.key, value: pair.value })),
  };
}

interface ParsedOutput {
  readonly cases: ReadonlyArray<ConfigLayersDocument>;
}

function parseOutput(text: string): ParsedOutput | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = outputSchema.safeParse(json);
  if (!parsed.success) return null;
  return parsed.data;
}

function resolveBinary(deps: ConfigLayersKernelDeps): string | null {
  if (deps.binary !== undefined) return deps.binary;
  const binary = bloodBinaryPath(deps.env ?? process.env);
  return binary !== null && binary.length > 0 ? binary : null;
}

function encodeCases(prepared: ReadonlyArray<PreparedCase>): string | null {
  try {
    return JSON.stringify({ cases: prepared.map((p) => casePayload(p.payload)) });
  } catch {
    return null;
  }
}

function verifyOutput(
  text: string,
  prepared: ReadonlyArray<PreparedCase>,
): ReadonlyArray<ConfigLayersDocument> | null {
  const parsed = parseOutput(text);
  if (parsed === null || parsed.cases.length !== prepared.length) return null;
  const namesMatch = prepared.every((p, index) => parsed.cases[index]?.name === p.payload.name);
  return namesMatch ? parsed.cases : null;
}

function restoreToml(doc: ConfigLayersDocument, prepared: PreparedCase) {
  const toml = { ...doc.toml };
  for (const [key, value] of prepared.retainedToml) toml[key] = value;
  for (const [key, value] of prepared.removedToml) toml[key] = value;
  return toml;
}

function mergeRetainedLayers(
  doc: ConfigLayersDocument,
  prepared: PreparedCase,
  keys: readonly string[],
): ConfigLayersDocument {
  const dotenv = { ...doc.dotenv };
  const dotEnvLayer = new Map<string, string>(Object.entries(doc.dotenv));
  for (const [key, value] of prepared.retainedDotEnv) {
    dotenv[key] = value;
    dotEnvLayer.set(key, value);
  }
  const effective = { ...doc.effective };
  const sources = { ...doc.sources };
  const shadowed = { ...doc.shadowed };
  const tomlLayer = new Map<string, string>(Object.entries(doc.admitted));
  for (const key of keys) {
    const resolved = resolveConfigKeySource(key, {
      rawEnv: prepared.rawEnv,
      dotEnv: dotEnvLayer,
      toml: tomlLayer,
    });
    if (resolved.source === null || resolved.value === null) continue;
    effective[key] = redactConfigValue(key, resolved.value);
    sources[key] = resolved.source;
    if (resolved.shadowed.length > 0) shadowed[key] = [...resolved.shadowed];
  }
  return { ...doc, dotenv, effective, sources, shadowed };
}

/**
 * Restore the TS-authoritative secret values onto the kernel document. Raw
 * TOML values replace the `***` placeholder; retained `.env`/env entries are
 * merged into the dotenv layer and their effective value/source/shadowing is
 * recomputed with the same precedence resolver the TS oracle uses.
 */
function mergeCustodyFields(
  doc: ConfigLayersDocument,
  prepared: PreparedCase,
): ConfigLayersDocument {
  const tomlChanged = prepared.retainedToml.size > 0 || prepared.removedToml.size > 0;
  const toml = tomlChanged ? restoreToml(doc, prepared) : doc.toml;
  const removedWarnings = [...prepared.removedToml.keys()].map((key) =>
    configSecretValueWarning(key),
  );
  const warnings =
    removedWarnings.length > 0 ? insertSortedWarnings(doc.warnings, removedWarnings) : doc.warnings;
  const keys = [...prepared.retainedDotEnv.keys(), ...prepared.retainedEnv.keys()];
  const merged = keys.length > 0 ? mergeRetainedLayers(doc, prepared, keys) : doc;
  if (!tomlChanged && warnings === doc.warnings && merged === doc) return doc;
  return { ...merged, toml, warnings };
}

/** Insert warnings at the loader's sorted position without reordering others. */
function insertSortedWarnings(
  existing: ReadonlyArray<string>,
  added: ReadonlyArray<string>,
): string[] {
  const next = [...existing];
  for (const warning of added) {
    if (next.includes(warning)) continue;
    const index = next.findIndex((candidate) => candidate > warning);
    if (index === -1) next.push(warning);
    else next.splice(index, 0, warning);
  }
  return next;
}

/**
 * Run one or more normalization documents through the Blood kernel.
 * Returns the documents in input order, or null when the kernel is
 * unavailable/failed or a payload cannot be sanitized without changing
 * non-secret semantics — the caller then takes the documented TS fallback.
 */
export function runConfigLayersKernelCases(
  cases: ReadonlyArray<ConfigLayersKernelCase>,
  deps: ConfigLayersKernelDeps = {},
): ReadonlyArray<ConfigLayersDocument> | null {
  if (cases.length === 0) return [];
  const fallback = (reason: "unavailable" | "unsanitizable" | "kernel_error"): null => {
    deps.onFallback?.(reason);
    return null;
  };
  const prepared: PreparedCase[] = [];
  for (const input of cases) {
    const safe = prepareCase(input);
    if (safe === null) return fallback("unsanitizable");
    prepared.push(safe);
  }
  const binary = resolveBinary(deps);
  if (binary === null) return fallback("unavailable");
  const payload = encodeCases(prepared);
  if (payload === null) return fallback("unsanitizable");
  const text = bloodFrameText(binary, CONFIG_LAYERS_FAMILY, payload);
  if (text === null) return fallback("kernel_error");
  const docs = verifyOutput(text, prepared);
  if (docs === null) return fallback("kernel_error");
  return docs.map((doc, index) => {
    const safe = prepared[index];
    return safe === undefined ? doc : mergeCustodyFields(doc, safe);
  });
}
