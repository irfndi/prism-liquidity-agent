import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPrismConfigDir } from "./paths.js";
import {
  KNOWN_CONFIG_KEYS,
  isEnvOnlyConfigKey,
  isRetiredConfigKey,
  isSecretConfigKey,
  isUrlConfigKey,
  suggestConfigKey,
} from "./config/fields.js";
import { createLogger } from "./logger.js";
import { runConfigLayersKernelCases } from "./blood-config-layers-kernel.js";
import {
  INTENTIONAL_EMPTY_KEYS,
  configSecretValueWarning,
  configValueContainsSecret,
  flattenConfigToml,
  flattenLegacyConfigYaml,
  parseConfigTomlTextTs,
  parseDotEnvTextTs,
  redactConfigValue,
  resolveConfigKeySource,
  type ConfigTomlLayer,
} from "./config-toml-core.js";

export {
  INTENTIONAL_EMPTY_KEYS,
  configValueContainsSecret,
  flattenConfigToml,
  flattenLegacyConfigYaml,
  parseConfigTomlTextTs,
  parseDotEnvTextTs,
  redactConfigValue,
  resolveConfigKeySource,
};
export type { ConfigLayerMaps } from "./config-toml-core.js";

const log = createLogger("config-toml");

/**
 * TOML tuning layer for configuration.
 *
 * Precedence (highest first): process env (incl. systemd `Environment=`)
 * > `.env` file > `config.toml` (this layer) > DB sidecar rows > code
 * defaults in config-service.ts. `.env` keeps SECRETS only (API keys,
 * wallet key, keyed RPC URLs); strategy/profile config lives in
 * `config.toml` — nested tables are organizational only, every leaf key
 * is a full ENV-style key (`SCAN_INTERVAL_MS`). Editing happens through
 * the CLI (`prism config profile apply`, `prism config set`), never by
 * hand-editing overlapping files whose precedence is implicit.
 *
 * Parsing uses Bun's built-in TOML (the engine requires Bun; no new dep).
 * Readers accept the TOML 1.1 surface Bun exposes; writers (the CLI)
 * emit a 1.0-subset file. Fail-open: a missing/malformed file yields
 * warnings + no values, the engine still starts on env + defaults. Test
 * mode skips the layer entirely (load-env gate), mirroring db-config
 * determinism.
 *
 * The pure parse/precedence/masking primitives live in
 * `config-toml-core.ts` so the Blood `config-layers` kernel client can use
 * them without importing this module (which imports the client).
 *
 * The legacy `config.yaml` readers at the bottom of this module exist
 * ONLY for `prism config migrate` inventory (converting an old YAML
 * tuning file); the engine never loads them at runtime.
 */

// Captured at module init: load-env imports this module before loading
// the `.env` file, so this snapshot is the raw process env (systemd/shell)
// BEFORE `.env`/`config.toml` injection. `prism config show` uses it to attribute
// sources honestly instead of guessing from the merged process.env.
export const PROCESS_ENV_AT_STARTUP: Readonly<Record<string, string | undefined>> = Object.freeze({
  ...process.env,
});

export const CONFIG_TOML_FILENAME = "config.toml";
export const CONFIG_YAML_FILENAME = "config.yaml";

/**
 * Parse TOML text and flatten. Blood-primary through the `config-layers`
 * kernel; falls back to the TS parser when the kernel binary is unavailable
 * or fails. Parse-failure wording keeps the TS diagnostic (the kernel emits a
 * boolean parse-error flag), so existing warning text is byte-identical.
 *
 * Secret-named leaves are value-redacted before the text reaches the kernel
 * (the kernel client restores their raw values on the document), so a
 * `config.toml` that still carries a credential never hands it to the
 * pre-alpha binary.
 */
export function parseConfigTomlText(text: string): ConfigTomlLayer {
  const docs = runConfigLayersKernelCases([
    { name: "config.toml", configToml: text, dotenv: null, env: [] },
  ]);
  const doc = docs?.[0];
  if (doc !== undefined && !doc.toml_parse_error) {
    const values = new Map(Object.entries(doc.toml));
    const admissionWarnings = new Set(admitConfigTomlValues(values).warnings);
    const warnings = doc.warnings.filter((warning) => !admissionWarnings.has(warning));
    return { values, warnings, parseError: null };
  }
  return parseConfigTomlTextTs(text);
}

/** Parse legacy YAML text (Bun.YAML) and flatten; migration inventory only. */
export function parseLegacyConfigYamlText(text: string): ConfigTomlLayer {
  try {
    const parsed: unknown = Bun.YAML.parse(text);
    return flattenLegacyConfigYaml(parsed);
  } catch (err) {
    const message = `config.yaml parse failed: ${err instanceof Error ? err.message : String(err)}`;
    return { values: new Map(), warnings: [message], parseError: message };
  }
}

export function configTomlPath(configDir: string = getPrismConfigDir()): string {
  return join(configDir, CONFIG_TOML_FILENAME);
}

export function configYamlPath(configDir: string = getPrismConfigDir()): string {
  return join(configDir, CONFIG_YAML_FILENAME);
}

/** A config-file read: absent, unreadable, or its text. */
type ConfigFileRead =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable"; readonly message: string }
  | { readonly kind: "text"; readonly text: string };

function isErrnoCode(err: Error, code: string): boolean {
  return "code" in err && err.code === code;
}

/**
 * Read a config file, distinguishing "absent" (ENOENT) from "unreadable"
 * (EACCES/EISDIR/…). `existsSync` returns false when a parent directory lacks
 * search permission even though the file exists, which would misreport an
 * unreadable file as absent and let a reload silently drop its settings.
 */
export function readConfigFile(path: string): ConfigFileRead {
  try {
    return { kind: "text", text: readFileSync(path, "utf8") };
  } catch (err) {
    if (err instanceof Error && isErrnoCode(err, "ENOENT")) return { kind: "absent" };
    return { kind: "unreadable", message: err instanceof Error ? err.message : String(err) };
  }
}

/** Load `<configDir>/config.toml` if present (fail-open empty layer otherwise). */
export function loadConfigTomlValues(configDir: string = getPrismConfigDir()): ConfigTomlLayer {
  const read = readConfigFile(configTomlPath(configDir));
  if (read.kind === "absent") return { values: new Map(), warnings: [], parseError: null };
  if (read.kind === "unreadable") {
    const message = `config.toml unreadable: ${read.message}`;
    return { values: new Map(), warnings: [message], parseError: message };
  }
  return parseConfigTomlText(read.text);
}

/** Load `<configDir>/config.yaml` if present; migration inventory only. */
export function loadLegacyConfigYamlValues(
  configDir: string = getPrismConfigDir(),
): ConfigTomlLayer {
  const read = readConfigFile(configYamlPath(configDir));
  if (read.kind === "absent") return { values: new Map(), warnings: [], parseError: null };
  if (read.kind === "unreadable") {
    const message = `config.yaml unreadable: ${read.message}`;
    return { values: new Map(), warnings: [message], parseError: message };
  }
  return parseLegacyConfigYamlText(read.text);
}

/**
 * Env-only secret keys whose values are credential-bearing URLs are refused
 * from config.toml (and profiles/DB), redacted whole-value in CLI output, and
 * scrubbed from logs by `isSecretConfigKey` in engine/config/fields.ts.
 */
export function isEnvOnlyConfigTomlKey(key: string): boolean {
  return isEnvOnlyConfigKey(key);
}

/**
 * Apply the startup admission rules to a flattened TOML layer: env-only keys,
 * credential-bearing values, and empty non-intentional values are refused.
 * Returns the accepted leaves plus one warning per refusal, so the reload path
 * can log them instead of copying ignored keys into the reload environment
 * (an ignored `SOLANA_RPC_URL` would otherwise register as a restart-only
 * change and block an unrelated tuning edit).
 */
interface AdmittedConfigTomlLayer {
  readonly values: ReadonlyMap<string, string>;
  readonly warnings: ReadonlyArray<string>;
}

export function admitConfigTomlValues(
  values: ReadonlyMap<string, string>,
): AdmittedConfigTomlLayer {
  const admitted = new Map<string, string>();
  const warnings: string[] = [];
  for (const [key, val] of values) {
    if (isEnvOnlyConfigTomlKey(key)) {
      warnings.push(`${key} is env-only (.env/process env) — ignored in config.toml`);
      continue;
    }
    if (configValueContainsSecret(val)) {
      warnings.push(configSecretValueWarning(key));
      continue;
    }
    if (val === "" && !INTENTIONAL_EMPTY_KEYS.has(key)) continue;
    admitted.set(key, val);
  }
  return { values: admitted, warnings };
}

export interface UnknownConfigTomlKey {
  readonly key: string;
  readonly suggestion?: string | undefined;
}

/**
 * Keys present in a flattened config.toml layer that this Prism binary does
 * not read (renamed or mistyped). Values stay in the file — the hook is
 * diagnostic only, with typo suggestions. A RETIRED key is not unknown: it is
 * reported separately by `findRetiredConfigTomlKeys`, so an upgrade that left
 * `IDLE_REDEPLOY_ENABLED` in `config.toml` does not read as a typo in the
 * startup warning or the update advisory.
 */
export function findUnknownConfigTomlKeys(
  values: ReadonlyMap<string, string>,
): UnknownConfigTomlKey[] {
  const known = new Set(KNOWN_CONFIG_KEYS);
  return [...values.keys()]
    .filter((key) => !known.has(key) && !isRetiredConfigKey(key))
    .sort()
    .map((key) => {
      const suggestion = suggestConfigKey(key);
      return suggestion === undefined ? { key } : { key, suggestion };
    });
}

/** Retired keys still present in a config.toml layer, sorted. */
export function findRetiredConfigTomlKeys(
  values: ReadonlyMap<string, string>,
): ReadonlyArray<string> {
  return [...values.keys()].filter((key) => isRetiredConfigKey(key)).sort();
}

/** Human-readable warning for unknown config.toml keys, or null when none. */
export function formatUnknownConfigTomlKeysWarning(
  unknown: ReadonlyArray<UnknownConfigTomlKey>,
): string | null {
  if (unknown.length === 0) return null;
  const parts = unknown.map(({ key, suggestion }) =>
    suggestion === undefined ? key : `${key} (did you mean ${suggestion}?)`,
  );
  return (
    `unknown config.toml key(s) ignored by this Prism version: ${parts.join(", ")} — ` +
    "they may be retired or mistyped; inspect with `prism doctor` or `prism config show`."
  );
}

function applyValues(
  values: ReadonlyMap<string, string>,
  env: Record<string, string | undefined>,
): string[] {
  const applied: string[] = [];
  const admitted = admitConfigTomlValues(values);
  for (const warning of admitted.warnings) log.warn(`[config-toml] ${warning}`);
  for (const [key, val] of admitted.values) {
    const intentionalEmpty = INTENTIONAL_EMPTY_KEYS.has(key);
    const envValue = env[key];
    if (envValue === undefined || (envValue === "" && !intentionalEmpty)) {
      env[key] = val;
      applied.push(key);
    }
  }
  return applied.sort();
}

let legacyYamlNagWarned = false;

/**
 * One-time-per-process nag for an unmigrated tuning file: a legacy
 * `config.yaml` with no `config.toml` beside it is silently IGNORED by
 * the TOML layer, so say so once instead of letting the operator's
 * tuning vanish without a trace.
 */
function warnLegacyConfigYamlOnce(configDir: string): void {
  if (legacyYamlNagWarned) return;
  if (!existsSync(configYamlPath(configDir)) || existsSync(configTomlPath(configDir))) return;
  legacyYamlNagWarned = true;
  log.warn(
    "[config-toml] legacy config.yaml found without config.toml — its values are ignored; " +
      "run `prism config migrate --acknowledge-breaking` to convert it to config.toml",
  );
}

/**
 * Inject config.toml values into `env` for keys not already set (env wins).
 * Two call shapes, one semantics ("injects unset-only"):
 * - `applyConfigTomlLayer(values, env?)` — apply an already-loaded layer
 *   (the shape load-env's warning loop and the tests use).
 * - `applyConfigTomlLayer(configDir?, env?)` — load `<configDir>/config.toml`
 *   (default: the prism config dir) and apply it, emitting the one-time
 *   legacy-`config.yaml` nag when no `config.toml` exists beside it.
 * Empty-string = unset, both directions: an empty TOML value is skipped
 * (it must not shadow the DB/default layers below), and an empty env value
 * does not block the TOML fill — EXCEPT INTENTIONAL_EMPTY_KEYS, where ""
 * is a meaningful value in either layer. Returns the keys actually
 * applied, sorted. Global-mutating by design when `env` is omitted —
 * callers pass an explicit env record in tests.
 */
export function applyConfigTomlLayer(
  values: ReadonlyMap<string, string>,
  env?: Record<string, string | undefined>,
): string[];
export function applyConfigTomlLayer(
  configDir?: string,
  env?: Record<string, string | undefined>,
): string[];
export function applyConfigTomlLayer(
  valuesOrConfigDir?: ReadonlyMap<string, string> | string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (valuesOrConfigDir instanceof Map) return applyValues(valuesOrConfigDir, env);
  let configDir = getPrismConfigDir();
  if (Object.prototype.toString.call(valuesOrConfigDir) === "[object String]") {
    // SAFETY: the tag check above establishes the runtime type.
    configDir = valuesOrConfigDir as string;
  }
  warnLegacyConfigYamlOnce(configDir);
  return applyValues(loadConfigTomlValues(configDir).values, env);
}

/**
 * `.env` parser for the runtime loader and source attribution. Blood-primary
 * through the `config-layers` kernel (whose dotenv adapter preserves the
 * runtime parser's `#`-in-value and escape semantics); falls back to the TS
 * runtime parser when the kernel is unavailable.
 *
 * Secret-named assignments and credential-bearing values are stripped by the
 * kernel client before the text reaches the pre-alpha Blood binary and merged
 * back TS-side, so this function's result is byte-identical to the full TS
 * parse while the child never sees a secret.
 */
export function parseDotEnvText(text: string): Map<string, string> {
  const docs = runConfigLayersKernelCases([
    { name: ".env", configToml: null, dotenv: text, env: [] },
  ]);
  const doc = docs?.[0];
  if (doc !== undefined) return new Map(Object.entries(doc.dotenv));
  return parseDotEnvTextTs(text);
}

/** Secret key classification is declarative (engine/config/fields.ts). */
export { isSecretConfigKey, isUrlConfigKey };
