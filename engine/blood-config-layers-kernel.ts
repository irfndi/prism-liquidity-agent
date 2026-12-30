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
 * Typed AppConfig validation, defaults, the prism.toml/preset/DB precedence
 * layers, derived policy and the full runtime redaction path stay TS.
 */
import { z } from "zod";
import { bloodFrameText } from "./blood-binary.js";
import { bloodBinaryPath } from "./blood-binary-path.js";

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

function encodeCases(cases: ReadonlyArray<ConfigLayersKernelCase>): string | null {
  try {
    return JSON.stringify({ cases: cases.map(casePayload) });
  } catch {
    return null;
  }
}

function verifyOutput(
  text: string,
  cases: ReadonlyArray<ConfigLayersKernelCase>,
): ReadonlyArray<ConfigLayersDocument> | null {
  const parsed = parseOutput(text);
  if (parsed === null || parsed.cases.length !== cases.length) return null;
  const namesMatch = cases.every((c, index) => parsed.cases[index]?.name === c.name);
  return namesMatch ? parsed.cases : null;
}

/**
 * Run one or more normalization documents through the Blood kernel.
 * Returns the documents in input order, or null when the kernel is
 * unavailable/failed so the caller can take the documented TS fallback.
 */
export function runConfigLayersKernelCases(
  cases: ReadonlyArray<ConfigLayersKernelCase>,
  deps: ConfigLayersKernelDeps = {},
): ReadonlyArray<ConfigLayersDocument> | null {
  if (cases.length === 0) return [];
  const binary = resolveBinary(deps);
  if (binary === null) return null;
  const payload = encodeCases(cases);
  if (payload === null) return null;
  const text = bloodFrameText(binary, CONFIG_LAYERS_FAMILY, payload);
  if (text === null) return null;
  return verifyOutput(text, cases);
}
