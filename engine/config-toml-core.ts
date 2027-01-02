/**
 * Pure config-layer parsing, precedence and masking primitives shared by the
 * runtime loader (`config-toml.ts`) and the Blood `config-layers` custody
 * fence (`blood-config-layers-kernel.ts`).
 *
 * This module deliberately imports only `node:util`, the declarative field
 * registry and the RPC URL masking helpers. `config-toml.ts` imports the
 * kernel client, so the client cannot import back into the loader; the shared
 * pure functions live here instead.
 */
import { parseEnv } from "node:util";
import { isEnvOnlyConfigKey, isSecretConfigKey } from "./config/fields.js";
import { isSecretQueryParamName, redactRpcText, rpcUrlContainsSecret } from "./rpc-url.js";
import type { JsonValue } from "./types.js";

export const INTENTIONAL_EMPTY_KEYS: ReadonlySet<string> = new Set([
  "ALLOWED_QUOTE_MINTS",
  "STABLECOIN_MINTS",
  "HEDGE_SHADOW_ALLOWLIST_MINTS",
  "WALLET_PRIVATE_KEY",
]);

const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const MAX_TOML_DEPTH = 8;

export interface ConfigTomlLayer {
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

/** Parse TOML text (Bun.TOML) and flatten; parse failure = parseError + warning. */
export function parseConfigTomlTextTs(text: string): ConfigTomlLayer {
  try {
    return flattenConfigToml(Bun.TOML.parse(text));
  } catch (err) {
    const message = `config.toml parse failed: ${err instanceof Error ? err.message : String(err)}`;
    return { values: new Map(), warnings: [message], parseError: message };
  }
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

const PATH_API_KEY_RE = /(api[-_]?key\s*\/)[^/?#\s"'<>]+/gi;
const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#\s]*@)/g;
const URL_USERINFO_DETECT_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\s]*@/;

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

type DotEnvQuote = '"' | "'" | null;

const DOTENV_ASSIGNMENT_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const TOML_ASSIGNMENT_RE = /^(\s*(?:[A-Za-z0-9_-]+\.)*)([A-Za-z0-9_-]+)(\s*=\s*)(.*)$/;

interface CustodySafeDotEnvText {
  /** `.env` text with excluded assignments removed (safe for the Blood kernel). */
  readonly text: string;
  /** Keys whose authoritative values stay TS-side (secret-bearing lines). */
  readonly retained: ReadonlyMap<string, string>;
}

interface CustodySafeTomlText {
  /** TOML text with env-only leaf values replaced by a placeholder. */
  readonly text: string;
  /** Env-only leaves whose authoritative raw values stay TS-side. */
  readonly retained: ReadonlyMap<string, string>;
  /** Credential-bearing ordinary leaves removed from the kernel text. */
  readonly removed: ReadonlyMap<string, string>;
}

/** Exact loader warning for a credential-bearing value under a tuning key. */
export function configSecretValueWarning(key: string): string {
  return `${key} contains a secret-looking value — keep secrets in .env/process env; ignored in config.toml`;
}

function scanDoubleQuote(line: string, start: number): number | null {
  let index = start;
  while (index < line.length) {
    const char = line[index]!;
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === '"') return index + 1;
    index += 1;
  }
  return null;
}

function scanSingleQuote(line: string, start: number): number | null {
  const end = line.indexOf("'", start);
  return end === -1 ? null : end + 1;
}

function startsDotEnvComment(line: string, index: number): boolean {
  return index === 0 || /\s/.test(line[index - 1] ?? "");
}

function scanDotEnvQuotes(line: string, initial: DotEnvQuote): DotEnvQuote {
  let quote = initial;
  let index = 0;
  while (index < line.length) {
    if (quote === '"') {
      const next = scanDoubleQuote(line, index);
      if (next === null) return '"';
      quote = null;
      index = next;
      continue;
    }
    if (quote === "'") {
      const next = scanSingleQuote(line, index);
      if (next === null) return "'";
      quote = null;
      index = next;
      continue;
    }
    const char = line[index]!;
    if (char === '"') {
      quote = '"';
      index += 1;
      continue;
    }
    if (char === "'") {
      quote = "'";
      index += 1;
      continue;
    }
    if (char === "#" && startsDotEnvComment(line, index)) return null;
    index += 1;
  }
  return quote;
}

function stripDotEnvAssignments(text: string, retained: ReadonlySet<string>): string | null {
  const lines = text.split("\n");
  const kept: string[] = [];
  let quote: DotEnvQuote = null;
  let dropping = false;
  for (const line of lines) {
    if (quote === null) {
      const match = DOTENV_ASSIGNMENT_RE.exec(line);
      dropping = match !== null && retained.has(match[1]!);
    }
    quote = scanDotEnvQuotes(line, quote);
    if (!dropping) kept.push(line);
  }
  return quote === null ? kept.join("\n") : null;
}

function retainedDotEnvEntries(parsed: ReadonlyMap<string, string>): Map<string, string> {
  const retained = new Map<string, string>();
  for (const [key, value] of parsed) {
    if (isSecretConfigKey(key) || configValueContainsSecret(value)) retained.set(key, value);
  }
  return retained;
}

function dotEnvRewriteIsLossless(
  parsed: ReadonlyMap<string, string>,
  sanitized: ReadonlyMap<string, string>,
  retained: ReadonlyMap<string, string>,
  strippedText: string,
): boolean {
  if (sanitized.size !== parsed.size - retained.size) return false;
  for (const [key, value] of parsed) {
    if (retained.has(key)) {
      if (sanitized.has(key)) return false;
      continue;
    }
    if (sanitized.get(key) !== value) return false;
  }
  for (const value of retained.values()) {
    if (value.length >= 4 && strippedText.includes(value)) return false;
  }
  return true;
}

/**
 * Partition `.env` text before it crosses into the pre-alpha Blood
 * `config-layers` kernel: secret-named assignments and credential-bearing
 * values are removed TS-side and returned for post-kernel merge. Returns null
 * (the caller must take the TS path) when the text cannot be rewritten
 * without changing non-secret semantics or when a removed value still appears
 * elsewhere in the text — a leak must never be traded for a fallback.
 */
export function partitionDotEnvText(text: string): CustodySafeDotEnvText | null {
  const parsed = parseDotEnvTextTs(text);
  const retained = retainedDotEnvEntries(parsed);
  if (retained.size === 0) return { text, retained };
  const stripped = stripDotEnvAssignments(text, new Set(retained.keys()));
  if (stripped === null) return null;
  return dotEnvRewriteIsLossless(parsed, parseDotEnvTextTs(stripped), retained, stripped)
    ? { text: stripped, retained }
    : null;
}

const TOML_SECRET_ASSIGNMENT_RE = /(?:^|\n)\s*(?:[A-Za-z0-9_-]+\.)*([A-Za-z0-9_-]+)\s*=/g;

function tomlTextMayCarrySecret(text: string): boolean {
  if (configValueContainsSecret(text)) return true;
  for (const match of text.matchAll(TOML_SECRET_ASSIGNMENT_RE)) {
    if (isSecretConfigKey(match[1] ?? "")) return true;
  }
  return false;
}

interface TomlCustodySelection {
  readonly retained: Map<string, string>;
  readonly removed: Map<string, string>;
}

function selectTomlCustodyLeaves(parsed: ConfigTomlLayer): TomlCustodySelection {
  const retained = new Map<string, string>();
  const removed = new Map<string, string>();
  for (const [key, value] of parsed.values) {
    // Env-only keys are refused by NAME, so replacing their value cannot
    // change admission or warnings. An ordinary tuning key whose value
    // embeds credentials is refused BY VALUE: remove the leaf entirely and
    // re-attach the exact warning after the kernel.
    if (isEnvOnlyConfigKey(key)) retained.set(key, value);
    else if (configValueContainsSecret(value)) removed.set(key, value);
  }
  return { retained, removed };
}

function rewriteTomlText(
  text: string,
  retained: ReadonlyMap<string, string>,
  removed: ReadonlyMap<string, string>,
): string | null {
  let replaced = 0;
  const removedCounts = new Map<string, number>();
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const match = TOML_ASSIGNMENT_RE.exec(line);
    if (match === null) {
      lines.push(line);
      continue;
    }
    const key = match[2]!;
    if (retained.has(key)) {
      replaced += 1;
      lines.push(`${match[1]!}${key}${match[3]!}"***"`);
      continue;
    }
    if (removed.has(key)) {
      removedCounts.set(key, (removedCounts.get(key) ?? 0) + 1);
      continue;
    }
    lines.push(line);
  }
  if (replaced < retained.size) return null;
  for (const key of removed.keys()) {
    // Duplicate leaves would lose their last-wins warning; take the TS path.
    if (removedCounts.get(key) !== 1) return null;
  }
  return lines.join("\n");
}

function tomlRewriteIsLossless(
  parsed: ConfigTomlLayer,
  sanitized: ConfigTomlLayer,
  retained: ReadonlyMap<string, string>,
  removed: ReadonlyMap<string, string>,
  sanitizedText: string,
): boolean {
  for (const [key, value] of parsed.values) {
    const next = sanitized.values.get(key);
    if (retained.has(key)) {
      if (next !== "***") return false;
      continue;
    }
    if (removed.has(key)) {
      if (next !== undefined) return false;
      continue;
    }
    if (next !== value) return false;
  }
  for (const value of [...retained.values(), ...removed.values()]) {
    if (value.length >= 4 && sanitizedText.includes(value)) return false;
  }
  return true;
}

/**
 * Redact env-only TOML leaf values (secrets, URL overrides, credential-bearing
 * slots) before the text crosses into the Blood kernel. Env-only keys stay in
 * place (value `"***"`) so the kernel reproduces the loader's env-only
 * admission warnings byte-for-byte; an ordinary tuning key whose value merely
 * embeds credentials is removed instead (permanently refused by the loader)
 * and its warning is re-attached TS-side. Raw values are restored on the
 * returned document. Returns null (TS fallback) for parse-error text that may
 * still carry a secret assignment or any rewrite that cannot be proven
 * lossless for the non-secret leaves.
 */
export function redactSecretTomlLeaves(text: string): CustodySafeTomlText | null {
  const parsed = parseConfigTomlTextTs(text);
  if (parsed.parseError !== null) {
    return tomlTextMayCarrySecret(text) ? null : { text, retained: new Map(), removed: new Map() };
  }
  const { retained, removed } = selectTomlCustodyLeaves(parsed);
  if (retained.size === 0 && removed.size === 0) return { text, retained, removed };
  const sanitizedText = rewriteTomlText(text, retained, removed);
  if (sanitizedText === null) return null;
  const sanitized = parseConfigTomlTextTs(sanitizedText);
  if (sanitized.parseError !== null) return null;
  if (!tomlRewriteIsLossless(parsed, sanitized, retained, removed, sanitizedText)) return null;
  return { text: sanitizedText, retained, removed };
}
