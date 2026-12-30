import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { getPrismConfigDir } from "./paths.js";
import { isSecretQueryParamName, redactRpcText, rpcUrlContainsSecret } from "./rpc-url.js";
import {
  KNOWN_CONFIG_KEYS,
  isEnvOnlyConfigKey,
  isRetiredConfigKey,
  isSecretConfigKey,
  isUrlConfigKey,
  suggestConfigKey,
} from "./config/fields.js";
import type { JsonValue } from "./types.js";
import { createLogger } from "./logger.js";
import { runConfigLayersKernelCases } from "./blood-config-layers-kernel.js";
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
 * Keys whose EMPTY value is intentional (not "unset"): an empty string in
 * any layer is a real, meaningful value for exactly these names, so the
 * empty-string-equals-unset fall-through in applyConfigTomlLayer /
 * db-config's applySingleDbOverride must NOT skip them.
 * - STABLECOIN_MINTS: `""` disables the stablecoin allowlist entirely
 *   (config-service: "An explicit empty value ... disables the allowlist").
 * - ALLOWED_QUOTE_MINTS: `""` disables the quote-token allowlist entirely.
 * - WALLET_PRIVATE_KEY: blank counts as absent and falls through to the
 *   keystore wallet (loadWalletPrivateKey) — setup writes it empty.
 * Every other key treats `""` as unset and falls through to the next layer.
 */
export const INTENTIONAL_EMPTY_KEYS: ReadonlySet<string> = new Set([
  "ALLOWED_QUOTE_MINTS",
  "STABLECOIN_MINTS",
  "HEDGE_SHADOW_ALLOWLIST_MINTS",
  "WALLET_PRIVATE_KEY",
]);

const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const MAX_TOML_DEPTH = 8;

interface ConfigTomlLayer {
  readonly values: ReadonlyMap<string, string>;
  readonly warnings: ReadonlyArray<string>;
  /**
   * Non-null when the file itself could not be read or parsed. Flatten warnings
   * (skipped leaves, duplicates) stay non-fatal, but a `parseError` means the
   * layer is NOT "empty on purpose" — a reload must keep the last-known-good
   * config instead of applying code defaults.
   */
  readonly parseError: string | null;
}

/**
 * A plain TOML table / YAML mapping — and nothing else. The tag check is
 * load-bearing: Bun.TOML decodes datetimes into Temporal objects
 * (`[object Temporal.Instant]` etc.) whose own enumerable fields would
 * otherwise be flattened into bogus leaves, and only "[object Object]"
 * may recurse into a mapping.
 */
type ConfigMapping = { readonly [key: string]: JsonValue };

function isPlainMapping(value: JsonValue): value is ConfigMapping {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function scalarString(value: JsonValue): string | null {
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

function isStringArray(value: unknown[]): boolean {
  return value.every((item) => Object.prototype.toString.call(item) === "[object String]");
}

function emitLeaf(
  key: string,
  val: JsonValue,
  values: Map<string, string>,
  warnings: string[],
  label: string,
  allowStringArrays: boolean,
): void {
  if (!ENV_KEY_RE.test(key)) {
    warnings.push(`${label} key "${key}" is not an ENV-style key — skipped`);
    return;
  }
  if (allowStringArrays && Array.isArray(val)) {
    if (!isStringArray(val)) {
      warnings.push(
        `${label} key ${key}: unsupported array value (only string arrays allowed) — skipped`,
      );
      return;
    }
    // SAFETY: isStringArray established every element is a string.
    const scalar = (val as string[]).join(",");
    if (values.has(key)) warnings.push(`${label} key ${key} duplicated — last value wins`);
    values.set(key, scalar);
    return;
  }
  const scalar = scalarString(val);
  if (scalar === null) {
    warnings.push(
      allowStringArrays
        ? `${label} key ${key}: unsupported value — skipped`
        : `${label} key ${key}: unsupported value (arrays/null not allowed) — skipped`,
    );
    return;
  }
  if (values.has(key)) warnings.push(`${label} key ${key} duplicated — last value wins`);
  values.set(key, scalar);
}

function flattenInto(
  node: JsonValue,
  values: Map<string, string>,
  warnings: string[],
  depth: number,
  label: string,
  allowStringArrays: boolean,
): void {
  if (depth > MAX_TOML_DEPTH) {
    warnings.push(`${label} nesting too deep — subtree skipped`);
    return;
  }
  if (!isPlainMapping(node)) {
    warnings.push(`${label} root is not a mapping — ignored`);
    return;
  }
  for (const [key, val] of Object.entries(node)) {
    if (isPlainMapping(val))
      flattenInto(val, values, warnings, depth + 1, label, allowStringArrays);
    else emitLeaf(key, val, values, warnings, label, allowStringArrays);
  }
}

/**
 * Flatten a parsed TOML value into ENV-key -> string leaves (pure).
 * Accepts `unknown`: TOML datetimes (Temporal objects), non-finite
 * numbers, and non-string arrays are warn-skipped, never coerced;
 * string arrays join with "," (the pubkey-list encoding the loaders
 * split on). A leaf repeated across sections warns and last-wins.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- parser-boundary entry: Bun.TOML output is untrusted-shaped (Temporal leaves); every node is tag-validated in flattenInto before use.
export function flattenConfigToml(value: unknown): ConfigTomlLayer {
  const values = new Map<string, string>();
  const warnings: string[] = [];
  // SAFETY: flattenInto re-validates every node by tag before use; the
  // cast only picks the traversal domain type (Temporal/Date leaves are
  // warn-skipped at runtime, never trusted as JsonValue members).
  flattenInto(value as JsonValue, values, warnings, 0, "config.toml", true);
  return { values, warnings, parseError: null };
}

/**
 * Flatten a parsed legacy YAML value (migration inventory only). The
 * pre-TOML flatten logic verbatim: arrays and nulls warn-skip.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- parser-boundary entry: Bun.YAML output is tag-validated in flattenInto before use.
export function flattenLegacyConfigYaml(value: unknown): ConfigTomlLayer {
  const values = new Map<string, string>();
  const warnings: string[] = [];
  // SAFETY: flattenInto re-validates every node by tag before use.
  flattenInto(value as JsonValue, values, warnings, 0, "config.yaml", false);
  return { values, warnings, parseError: null };
}

/**
 * TS oracle/fallback for `parseConfigTomlText` (Bun.TOML) and flatten;
 * parse failure = parseError + warning. Also the parity oracle twin for the
 * Blood `config-layers` kernel — never calls Blood.
 */
export function parseConfigTomlTextTs(text: string): ConfigTomlLayer {
  try {
    return flattenConfigToml(Bun.TOML.parse(text));
  } catch (err) {
    const message = `config.toml parse failed: ${err instanceof Error ? err.message : String(err)}`;
    return { values: new Map(), warnings: [message], parseError: message };
  }
}

/**
 * Parse TOML text and flatten. Blood-primary through the `config-layers`
 * kernel; falls back to the TS parser when the kernel binary is unavailable
 * or fails. Parse-failure wording keeps the TS diagnostic (the kernel emits a
 * boolean parse-error flag), so existing warning text is byte-identical.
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
      warnings.push(
        `${key} contains a secret-looking value — keep secrets in .env/process env; ignored in config.toml`,
      );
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

type ConfigLayerSource = "toml" | "preset" | "env" | ".env" | "config.toml" | "db";

export interface ConfigLayerMaps {
  readonly rawEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly dotEnv?: ReadonlyMap<string, string> | undefined;
  readonly toml?: ReadonlyMap<string, string> | undefined;
  readonly db?: ReadonlyMap<string, string> | undefined;
  /** Explicit Tier 0 values written in prism.toml (source label `toml`). */
  readonly prismToml?: ReadonlyMap<string, string> | undefined;
  /** Preset-expanded Tier 0 values (source label `preset`). */
  readonly preset?: ReadonlyMap<string, string> | undefined;
}

/**
 * Resolve one key across layers in precedence order
 * (prism.toml explicit > preset expansion > process env > .env file >
 * config.toml > DB). `shadowed` lists lower layers that also define the key
 * (their values lose) — the fd-truth diagnostic: a key whose file value
 * silently loses to a higher layer.
 *
 * Empty-string = unset in every layer, matching the runtime loaders
 * (`applyConfigTomlLayer`, db-config `applySingleDbOverride`), except
 * INTENTIONAL_EMPTY_KEYS where "" is a real operator value. Filtering here is
 * what makes `prism config show` report the layer the engine actually uses: an
 * empty env var must not shadow a config.toml value and then normalize to the
 * default/tier.
 */
// oxlint-disable-next-line complexity -- ordered six-layer precedence check.
export function resolveConfigKeySource(key: string, layers: ConfigLayerMaps) {
  const present: Array<{ source: ConfigLayerSource; value: string }> = [];
  const isSet = (value: string | undefined): value is string =>
    value !== undefined && (value !== "" || INTENTIONAL_EMPTY_KEYS.has(key));
  const prism = layers.prismToml?.get(key);
  if (isSet(prism)) present.push({ source: "toml", value: prism });
  const preset = layers.preset?.get(key);
  if (isSet(preset)) present.push({ source: "preset", value: preset });
  const raw = layers.rawEnv?.[key];
  if (isSet(raw)) present.push({ source: "env", value: raw });
  const dotEnv = layers.dotEnv?.get(key);
  if (isSet(dotEnv)) present.push({ source: ".env", value: dotEnv });
  const toml = layers.toml?.get(key);
  if (isSet(toml)) present.push({ source: "config.toml", value: toml });
  const db = layers.db?.get(key);
  if (isSet(db)) present.push({ source: "db", value: db });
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

/**
 * `.env` parser for source attribution and hot reload. Uses the runtime's
 * built-in `util.parseEnv` when available — the SAME parser `process.loadEnvFile`
 * uses at startup — so quoted values, inline comments, `export` prefixes,
 * escapes and duplicate keys resolve identically on both paths. Without it, a
 * startup-valid line like `CONFIDENCE_THRESHOLD=0.9 # threshold` would reload
 * as the literal text and numeric validation would fall back to `0.65`. The
 * simple line parser is only the runtime-shortfall fallback.
 */
export function parseDotEnvTextTs(text: string): Map<string, string> {
  const out = new Map<string, string>();
  try {
    // SAFETY: parseEnv is the runtime's .env parser; a missing implementation
    // throws and falls through to the lenient parser below.
    const parsed = parseEnv(text);
    if (Object.prototype.toString.call(parsed) === "[object Object]") {
      for (const [key, value] of Object.entries(parsed)) {
        if (Object.prototype.toString.call(value) === "[object String]") {
          // SAFETY: the tag check above establishes the runtime type.
          out.set(key, value as string);
        }
      }
      return out;
    }
  } catch {
    // Malformed for the strict parser: fall through to the lenient one.
  }
  for (const line of text.split("\n")) parseDotEnvLine(line, out);
  return out;
}

/**
 * `.env` parser for the runtime loader and source attribution. Blood-primary
 * through the `config-layers` kernel (whose dotenv adapter preserves the
 * runtime parser's `#`-in-value and escape semantics); falls back to the TS
 * runtime parser when the kernel is unavailable.
 */
export function parseDotEnvText(text: string): Map<string, string> {
  const docs = runConfigLayersKernelCases([
    { name: ".env", configToml: null, dotenv: text, env: [] },
  ]);
  const doc = docs?.[0];
  if (doc !== undefined) return new Map(Object.entries(doc.dotenv));
  return parseDotEnvTextTs(text);
}

const PATH_API_KEY_RE = /(api[-_]?key\s*\/)[^/?#\s"'<>]+/gi;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s]*@)/g;
const URL_USERINFO_DETECT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\s]*@/;

/** Secret key classification is declarative (engine/config/fields.ts). */
export { isSecretConfigKey, isUrlConfigKey };

/** True when a raw config value embeds credentials (userinfo or secret query/path params). */
export function configValueContainsSecret(value: string): boolean {
  for (const match of value.matchAll(/(^|[?&#;])([^=?&#;\s]+)=/g)) {
    if (isSecretQueryParamName(match[2] ?? "")) return true;
  }
  if (/api[-_]?key\s*\//i.test(value) || URL_USERINFO_DETECT_RE.test(value)) return true;
  if (value.includes("://")) {
    return (
      value
        .split(/[\s,]+/)
        .filter((part) => part.includes("://"))
        // Config refusal requires CREDENTIAL EVIDENCE (userinfo / secret
        // param / documented provider credential position), unlike
        // diagnostic masking which also masks any opaque path token. A public
        // feed or tenant id (e.g. a 16-digit hex path segment) must stay
        // usable from config.toml.
        .some((part) =>
          rpcUrlContainsSecret(part, {
            allowUuidPaths: true,
            requireCredentialEvidence: true,
          }),
        )
    );
  }
  return false;
}

/** Redact a config value for display: whole-value for secret keys, scrub URLs/credentials. */
export function redactConfigValue(key: string, value: string): string {
  if (isSecretConfigKey(key)) return "***";
  return redactRpcText(value).replace(URL_USERINFO_RE, "$1***@").replace(PATH_API_KEY_RE, "$1***");
}
