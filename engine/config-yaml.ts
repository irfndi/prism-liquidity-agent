import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { JsonValue } from "./services.js";

/**
 * YAML profile layer for configuration.
 *
 * Precedence (highest first): process env (incl. systemd `Environment=`)
 * > `.env` file > `config.yaml` (this layer) > DB sidecar rows > code
 * defaults in config-service.ts. `.env` keeps SECRETS only (API keys,
 * wallet key, keyed RPC URLs); strategy/profile config lives in
 * `config.yaml` — nested sections are organizational only, every leaf key
 * is a full ENV-style key (`SCAN_INTERVAL_MS`). Editing happens through
 * the CLI (`prism config profile apply`, `prism config set`), never by
 * hand-editing overlapping files whose precedence is implicit.
 *
 * Parsing uses Bun's built-in YAML (the engine requires Bun; no new dep).
 * Fail-open: a missing/malformed file yields warnings + no values, the
 * engine still starts on env + defaults. Test mode skips the layer
 * entirely (load-env gate), mirroring db-config determinism.
 */

// Captured at module init: load-env imports this module before running
// dotenv, so this snapshot is the raw process env (systemd/shell) BEFORE
// `.env`/`config.yaml` injection. `prism config show` uses it to attribute
// sources honestly instead of guessing from the merged process.env.
export const PROCESS_ENV_AT_STARTUP: Readonly<Record<string, string | undefined>> = Object.freeze({
  ...process.env,
});

export const CONFIG_YAML_FILENAME = "config.yaml";

/**
 * Keys whose EMPTY value is intentional (not "unset"): an empty string in
 * any layer is a real, meaningful value for exactly these names, so the
 * empty-string-equals-unset fall-through in applyConfigYamlLayer /
 * db-config's applySingleDbOverride must NOT skip them.
 * - STABLECOIN_MINTS: `""` disables the stablecoin allowlist entirely
 *   (config-service: "An explicit empty value ... disables the allowlist").
 * - WALLET_PRIVATE_KEY: blank counts as absent and falls through to the
 *   keystore wallet (loadWalletPrivateKey) — setup writes it empty.
 * - AGENT_GATEWAY_TOKEN: `""` disables the OpenClaw gateway runtime
 *   (agent-service gates on a non-empty trimmed token).
 * - AGENT_OPENCLAW_WEBHOOK_URL / AGENT_HERMES_API_URL: `""` disables the
 *   webhook / Hermes HTTP transport (agent-service `if (url)` gates).
 * - AGENT_OPENCLAW_WEBHOOK_TOKEN: `""` is the unauthenticated webhook.
 * Every other key treats `""` as unset and falls through to the next layer.
 */
export const INTENTIONAL_EMPTY_KEYS: ReadonlySet<string> = new Set([
  "STABLECOIN_MINTS",
  "WALLET_PRIVATE_KEY",
  "AGENT_GATEWAY_TOKEN",
  "AGENT_OPENCLAW_WEBHOOK_URL",
  "AGENT_OPENCLAW_WEBHOOK_TOKEN",
  "AGENT_HERMES_API_URL",
]);

const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const MAX_YAML_DEPTH = 8;

export interface ConfigYamlLayer {
  readonly values: ReadonlyMap<string, string>;
  readonly warnings: ReadonlyArray<string>;
}

type YamlMapping = { readonly [key: string]: JsonValue };

function isYamlMapping(value: JsonValue): value is YamlMapping {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function yamlScalarString(value: JsonValue): string | null {
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object String]") {
    // SAFETY: the tag check above establishes the runtime type.
    return value as string;
  }
  if (tag === "[object Number]") {
    // SAFETY: tag check above establishes the runtime type.
    const n = value as number;
    return Number.isFinite(n) ? String(n) : null;
  }
  if (tag === "[object Boolean]") {
    // SAFETY: tag check above establishes the runtime type.
    return String(value as boolean);
  }
  return null;
}

function emitLeaf(
  key: string,
  val: JsonValue,
  values: Map<string, string>,
  warnings: string[],
): void {
  if (!ENV_KEY_RE.test(key)) {
    warnings.push(`config.yaml key "${key}" is not an ENV-style key — skipped`);
    return;
  }
  const scalar = yamlScalarString(val);
  if (scalar === null) {
    warnings.push(`config.yaml key ${key}: unsupported value (arrays/null not allowed) — skipped`);
    return;
  }
  if (values.has(key)) warnings.push(`config.yaml key ${key} duplicated — last value wins`);
  values.set(key, scalar);
}

function flattenInto(
  node: JsonValue,
  values: Map<string, string>,
  warnings: string[],
  depth: number,
): void {
  if (depth > MAX_YAML_DEPTH) {
    warnings.push("config.yaml nesting too deep — subtree skipped");
    return;
  }
  if (!isYamlMapping(node)) {
    warnings.push("config.yaml root is not a mapping — ignored");
    return;
  }
  for (const [key, val] of Object.entries(node)) {
    if (isYamlMapping(val)) flattenInto(val, values, warnings, depth + 1);
    else emitLeaf(key, val, values, warnings);
  }
}

/** Flatten a parsed YAML value into ENV-key -> string leaves (pure). */
export function flattenConfigYaml(value: JsonValue): ConfigYamlLayer {
  const values = new Map<string, string>();
  const warnings: string[] = [];
  flattenInto(value, values, warnings, 0);
  return { values, warnings };
}

/** Parse YAML text (Bun.YAML) and flatten; parse failure = warning + empty. */
export function parseConfigYamlText(text: string): ConfigYamlLayer {
  try {
    // SAFETY: Bun.YAML.parse returns plain JSON-shaped data (objects,
    // arrays, scalars, null) — the JsonValue contract — for any input;
    // flattenConfigYaml re-validates every node by tag before use.
    const parsed = Bun.YAML.parse(text) as JsonValue;
    return flattenConfigYaml(parsed);
  } catch (err) {
    return {
      values: new Map(),
      warnings: [`config.yaml parse failed: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

export function configYamlPath(configDir: string): string {
  return join(configDir, CONFIG_YAML_FILENAME);
}

/** Load `<configDir>/config.yaml` if present (fail-open empty layer otherwise). */
export function loadConfigYamlValues(configDir: string): ConfigYamlLayer {
  const path = configYamlPath(configDir);
  if (!existsSync(path)) return { values: new Map(), warnings: [] };
  try {
    return parseConfigYamlText(readFileSync(path, "utf8"));
  } catch (err) {
    return {
      values: new Map(),
      warnings: [`config.yaml unreadable: ${err instanceof Error ? err.message : String(err)}`],
    };
  }
}

/**
 * Inject YAML values into `env` for keys not already set (env wins).
 * Returns the keys actually applied, sorted. Global-mutating by design —
 * callers pass an explicit env record in tests.
 *
 * Empty-string = unset, both directions: an empty YAML value is skipped
 * (it must not shadow the DB/default layers below), and an empty env value
 * does not block the YAML fill — EXCEPT INTENTIONAL_EMPTY_KEYS, where ""
 * is a meaningful value in either layer.
 */
export function applyConfigYamlLayer(
  values: ReadonlyMap<string, string>,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const applied: string[] = [];
  for (const [key, val] of values) {
    const intentionalEmpty = INTENTIONAL_EMPTY_KEYS.has(key);
    if (val === "" && !intentionalEmpty) continue;
    const envValue = env[key];
    if (envValue === undefined || (envValue === "" && !intentionalEmpty)) {
      env[key] = val;
      applied.push(key);
    }
  }
  return applied.sort();
}

export type ConfigLayerSource = "env" | ".env" | "config.yaml" | "db";

export interface ConfigLayerMaps {
  readonly rawEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly dotEnv?: ReadonlyMap<string, string> | undefined;
  readonly yaml?: ReadonlyMap<string, string> | undefined;
  readonly db?: ReadonlyMap<string, string> | undefined;
}

/**
 * Resolve one key across layers in precedence order
 * (process env > .env file > config.yaml > DB). `shadowed` lists lower
 * layers that also define the key (their values lose) — the fd-truth
 * diagnostic: a key whose file value silently loses to systemd env.
 */
export function resolveConfigKeySource(key: string, layers: ConfigLayerMaps) {
  const present: Array<{ source: ConfigLayerSource; value: string }> = [];
  const raw = layers.rawEnv?.[key];
  if (raw !== undefined) present.push({ source: "env", value: raw });
  const dotEnv = layers.dotEnv?.get(key);
  if (dotEnv !== undefined) present.push({ source: ".env", value: dotEnv });
  const yaml = layers.yaml?.get(key);
  if (yaml !== undefined) present.push({ source: "config.yaml", value: yaml });
  const db = layers.db?.get(key);
  if (db !== undefined) present.push({ source: "db", value: db });
  const [first, ...rest] = present;
  if (first === undefined) return { source: null, value: null, shadowed: [] };
  return { source: first.source, value: first.value, shadowed: rest.map((p) => p.source) };
}

function stripQuotes(val: string): string {
  if (val.length >= 2) {
    const first = val[0];
    const last = val[val.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return val.slice(1, -1);
    }
  }
  return val;
}

function parseDotEnvLine(line: string, out: Map<string, string>): void {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return;
  const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
  if (!m) return;
  out.set(m[1]!, stripQuotes(m[2] ?? ""));
}

/** Minimal .env parser for source attribution (NOT a dotenv replacement). */
export function parseDotEnvText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) parseDotEnvLine(line, out);
  return out;
}

const SECRET_KEY_RE = /(?:^|_)(?:API|KEY|SECRET|TOKEN|PRIVATE|PASSWORD)$/i;

export function isSecretConfigKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

/** Redact a config value for display: whole-value for secret keys, scrub keyed URLs. */
export function redactConfigValue(key: string, value: string): string {
  if (isSecretConfigKey(key)) return "***";
  return value.replace(
    /(api[-_]?key\s*=)[^&#\s"'<>]+|(api[-_]?key\s*\/)[^/?#\s"'<>]+/gi,
    "$1$2***",
  );
}
