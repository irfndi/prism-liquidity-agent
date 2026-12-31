/**
 * Unified secret redaction for RPC URLs and text.
 *
 * RPC providers embed credentials in many places: query parameters
 * (`api-key=`, `api_key=`, `dkey=`, `token=`, `secret=`, `password=`, `key=`),
 * userinfo (`https://user:pass@host`), and path segments (QuickNode's
 * `/<40-hex>/`, Alchemy's `/v2/<key>`, Triton and Chainstack tokens).
 * This module keeps scheme + host readable while masking every credential
 * shape. Pure (no engine imports) so every boundary can share it:
 * logger, error reporter, adapter retry logs, config display and doctor.
 */

const SECRET_QUERY_PARAM_NAMES: ReadonlySet<string> = new Set([
  "api-key",
  "api_key",
  "apikey",
  "dkey",
  "token",
  "access-token",
  "access_token",
  "refresh-token",
  "refresh_token",
  "secret",
  "password",
  "passwd",
  "key",
  "auth",
]);

const SECRET_PATH_MARKERS: ReadonlySet<string> = new Set([
  "api-key",
  "api_key",
  "apikey",
  "dkey",
  "token",
  "secret",
  "key",
]);

/**
 * Hosts whose URL path carries the provider credential token. Diagnostics mask
 * any opaque path token everywhere; config-refusal ("credential evidence")
 * only counts one on a known credential position like these.
 */
const PROVIDER_CREDENTIAL_HOST_SUFFIXES: ReadonlyArray<string> = [
  "alchemy.com",
  "quiknode.pro",
  "rpcpool.com",
  "chainstack.com",
  "helius-rpc.com",
  "drpc.org",
];

function isKnownCredentialProviderHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return PROVIDER_CREDENTIAL_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );
}

/**
 * Alchemy's `/v2/<key>` credential slot. Match the registrable domain and its
 * subdomains only — `hostname.includes("alchemy")` also classified unrelated
 * public feeds such as `alchemy-feed.example` as credential-bearing and made
 * their `/v2/public-feed` paths unusable.
 */
function isAlchemyHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "alchemy.com" || host.endsWith(".alchemy.com");
}

const URL_PATTERN = /https?:\/\/[^\s"<>`]+/gi;
const URL_TRAILING_PUNCTUATION: ReadonlySet<string> = new Set([
  '"',
  "'",
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  ")",
  "]",
]);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isSecretQueryParamName(name: string): boolean {
  return SECRET_QUERY_PARAM_NAMES.has(safeDecode(name).toLowerCase());
}

const QUERY_FIELD_DELIMITERS: ReadonlySet<string> = new Set(["?", "&", ";", "#"]);

interface QueryFieldName {
  readonly name: string;
  readonly end: number;
}

function readQueryFieldName(search: string, start: number): QueryFieldName {
  let end = start;
  while (end < search.length) {
    const ch = search.charAt(end);
    if (ch === "=" || QUERY_FIELD_DELIMITERS.has(ch) || /\s/.test(ch)) break;
    end += 1;
  }
  return { name: search.slice(start, end), end };
}

/** A secret value runs to the next `&`/`#`/whitespace: passwords may contain `;`. */
function secretValueEnd(search: string, start: number): number {
  let end = start;
  while (end < search.length) {
    const ch = search.charAt(end);
    if (ch === "&" || ch === "#" || /\s/.test(ch)) break;
    end += 1;
  }
  return end;
}

function redactQueryString(search: string): string {
  if (search === "" || search === "?") return search;
  // `&`, `;` and `#` all separate fields for DETECTION, so
  // `?network=mainnet;token=DEMO` and `#token=DEMO` still identify the
  // credential. A secret VALUE, however, runs to the next `&`/`#`/whitespace:
  // a bare suffix after a semicolon is part of that value, never a new field.
  let out = "";
  let index = 0;
  while (index < search.length) {
    const ch = search.charAt(index);
    if (!QUERY_FIELD_DELIMITERS.has(ch)) {
      out += ch;
      index += 1;
      continue;
    }
    out += ch;
    const field = readQueryFieldName(search, index + 1);
    if (search.charAt(field.end) !== "=") {
      out += field.name;
      index = field.end;
      continue;
    }
    if (!isSecretQueryParamName(field.name)) {
      out += `${field.name}=`;
      index = field.end + 1;
      continue;
    }
    out += `${field.name}=***`;
    index = secretValueEnd(search, field.end + 1);
  }
  return out;
}

function looksLikeSecretPathToken(segment: string, allowUuidPaths: boolean): boolean {
  if (segment.length < 16) return false;
  if (/^[0-9a-fA-F]{16,}$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) {
    // A UUID can be a public resource id (feed ids, tenant ids). Diagnostics
    // still mask it, but config-refusal checks can opt out.
    return !allowUuidPaths;
  }
  return /^[A-Za-z0-9_-]{20,}$/.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment);
}

function pathSegmentAction(
  segment: string,
  index: number,
  segments: ReadonlyArray<string>,
  alchemy: boolean,
  allowUuidPaths: boolean,
): "keep" | "marker" | "mask" {
  if (segment === "") return "keep";
  const decoded = safeDecode(segment);
  if (SECRET_PATH_MARKERS.has(decoded.toLowerCase())) return "marker";
  const afterAlchemyV2 =
    alchemy && index >= 2 && (segments[index - 1] ?? "").toLowerCase() === "v2";
  return afterAlchemyV2 || looksLikeSecretPathToken(decoded, allowUuidPaths) ? "mask" : "keep";
}

function redactPath(hostname: string, pathname: string, allowUuidPaths = false): string {
  if (pathname === "" || pathname === "/") return pathname;
  const alchemy = isAlchemyHost(hostname);
  const segments = pathname.split("/");
  let redactNext = false;
  for (let index = 1; index < segments.length; index += 1) {
    const action = pathSegmentAction(
      segments[index] ?? "",
      index,
      segments,
      alchemy,
      allowUuidPaths,
    );
    if (action === "marker") {
      redactNext = true;
      continue;
    }
    if (redactNext || action === "mask") {
      segments[index] = "***";
      redactNext = false;
    }
  }
  return segments.join("/");
}

/**
 * Credential evidence in a path (config refusal): the segment must follow a
 * credential marker, be the provider's documented credential slot (Alchemy
 * `/v2/<key>`, QuickNode/Triton/Chainstack path tokens), or be named by a
 * secret query param. A bare opaque-looking segment on an arbitrary host is
 * NOT evidence — a public feed/tenant id (16-digit hex, UUID) must stay
 * usable from config.toml.
 */
function hasMarkerCredential(segments: ReadonlyArray<string>): boolean {
  return segments.some(
    (segment, index) =>
      SECRET_PATH_MARKERS.has(segment.toLowerCase()) && (segments[index + 1] ?? "") !== "",
  );
}

function hasAlchemyV2Credential(hostname: string, segments: ReadonlyArray<string>): boolean {
  if (!isAlchemyHost(hostname)) return false;
  return segments.some(
    (segment, index) =>
      index >= 2 && (segments[index - 1] ?? "").toLowerCase() === "v2" && segment !== "",
  );
}

function pathHasCredentialEvidence(hostname: string, pathname: string): boolean {
  if (pathname === "" || pathname === "/") return false;
  const segments = pathname.split("/").map(safeDecode);
  if (hasMarkerCredential(segments) || hasAlchemyV2Credential(hostname, segments)) {
    return true;
  }
  return (
    isKnownCredentialProviderHost(hostname) &&
    segments.some((segment) => looksLikeSecretPathToken(segment, false))
  );
}

/** Mask a single URL's credential-bearing userinfo, path segments and query params. */
export function redactRpcUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return redactTextFallback(raw);
    }
    const userinfo = url.username !== "" || url.password !== "" ? "***@" : "";
    const path = redactPath(url.hostname, url.pathname);
    const hasExplicitPath = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*\//i.test(raw);
    const displayPath = !hasExplicitPath && path === "/" ? "" : path;
    const search = redactQueryString(url.search);
    const hash = url.hash === "" ? "" : redactQueryString(url.hash);
    return `${url.protocol}//${userinfo}${url.host}${displayPath}${search}${hash}`;
  } catch {
    return redactTextFallback(raw);
  }
}

/**
 * True when a URL embeds credentials in userinfo, path or query.
 * `allowUuidPaths` keeps UUID path segments public (config-refusal evidence
 * should not reject a keyless feed/tenant id); diagnostics always mask them.
 * `requireCredentialEvidence` drops the bare-opaque-path-token heuristic —
 * config refusal needs userinfo, a secret query param, or a documented
 * provider credential position, while diagnostics keep masking every token.
 */
function urlHasSecretParts(
  url: URL,
  allowUuidPaths: boolean,
  requireCredentialEvidence: boolean,
): boolean {
  if (url.username !== "" || url.password !== "") return true;
  if (redactQueryString(url.search) !== url.search) return true;
  if (redactQueryString(url.hash) !== url.hash) return true;
  if (requireCredentialEvidence) {
    return pathHasCredentialEvidence(url.hostname, url.pathname);
  }
  return redactPath(url.hostname, url.pathname, allowUuidPaths) !== url.pathname;
}

export function rpcUrlContainsSecret(
  raw: string,
  options?: { readonly allowUuidPaths?: boolean; readonly requireCredentialEvidence?: boolean },
): boolean {
  const allowUuidPaths = options?.allowUuidPaths === true;
  const requireCredentialEvidence = options?.requireCredentialEvidence === true;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return urlHasSecretParts(url, allowUuidPaths, requireCredentialEvidence);
  } catch {
    return (
      /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\s]*@/.test(raw) ||
      (/[?&#;][^=?&#;\s]+=/.test(raw) &&
        [...raw.matchAll(/[?&#;]([^=?&#;\s]+)=/g)].some((match) =>
          isSecretQueryParamName(match[1] ?? ""),
        )) ||
      /api[-_]?key\s*\//i.test(raw)
    );
  }
}

const AUTHORITY_TERMINATORS: ReadonlySet<string> = new Set([
  "/",
  "?",
  "#",
  '"',
  "`",
  ",",
  ")",
  "]",
  "}",
  "<",
  ">",
]);

type AuthorityQuote = "'" | '"' | null;

function isSchemeChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x2b ||
    code === 0x2d ||
    code === 0x2e
  );
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

/**
 * An apostrophe is only an authority terminator when it closes a token that
 * opened with one (`'https://...'`). In prose or a double-quoted token it is
 * an ordinary URL character, so `https://alice:p'ass@rpc.example/` still
 * masks its userinfo.
 */
function isAuthorityTerminator(ch: string, openQuote: AuthorityQuote): boolean {
  if (ch === "'") return openQuote === "'";
  return AUTHORITY_TERMINATORS.has(ch) || /\s/.test(ch);
}

function openQuoteBefore(text: string, tokenStart: number): AuthorityQuote {
  if (tokenStart <= 0) return null;
  const quote = text.charAt(tokenStart - 1);
  return quote === "'" || quote === '"' ? quote : null;
}

/** Walk back from a `://` separator to the token's first ASCII letter. */
function schemeStartBefore(text: string, separator: number): number {
  let runStart = separator;
  while (runStart > 0 && isSchemeChar(text.charCodeAt(runStart - 1))) runStart -= 1;
  let schemeStart = runStart;
  while (schemeStart < separator && !isAsciiLetter(text.charCodeAt(schemeStart))) {
    schemeStart += 1;
  }
  return schemeStart;
}

function authorityEndFrom(text: string, start: number, openQuote: AuthorityQuote): number {
  let end = start;
  while (end < text.length && !isAuthorityTerminator(text.charAt(end), openQuote)) end += 1;
  return end;
}

/**
 * Mask `user:pass@` in every `scheme://` authority of arbitrary text.
 *
 * One forward pass: `indexOf("://")` finds each separator, a bounded backward
 * walk recovers the scheme token, and the authority scan resumes after the
 * separator, so the total work is O(n) with no backtracking (a URL-free
 * 128 KiB run costs one `indexOf` scan). The token's leading non-letters stay
 * prose, so `1https://alice:pass@host` masks `alice:pass` and keeps the `1`;
 * a `://` without an ASCII letter in its token is not a URL and stays
 * untouched. An `@` only masks inside the authority, so a path `@handle`
 * (`https://rpc.example/path/@handle`) is never read as userinfo.
 */
function maskUserinfoInText(text: string): string {
  let out = "";
  let copied = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const separator = text.indexOf("://", searchFrom);
    if (separator === -1) break;
    const schemeStart = schemeStartBefore(text, separator);
    if (schemeStart === separator) {
      searchFrom = separator + 3;
      continue;
    }
    const authorityStart = separator + 3;
    const openQuote = openQuoteBefore(text, schemeStart);
    const authorityEnd = authorityEndFrom(text, authorityStart, openQuote);
    // Bounded backward scan: `lastIndexOf("@")` rescans to index 0 on every
    // URL without userinfo, which is quadratic over a large URL-free list.
    let atIndex = -1;
    for (let index = authorityEnd - 1; index >= authorityStart; index -= 1) {
      if (text.charCodeAt(index) === 0x40) {
        atIndex = index;
        break;
      }
    }
    searchFrom = authorityEnd;
    if (atIndex <= authorityStart) continue;
    out += `${text.slice(copied, authorityStart)}***@`;
    copied = atIndex + 1;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

function redactTextFallback(text: string): string {
  return maskUserinfoInText(text)
    .replace(/([?&#])[^?#\s]*/g, (match, boundary: string) =>
      redactQueryString(`${boundary}${match.slice(1)}`),
    )
    .replace(/(api[-_]?key\s*\/)[^/?#\s"'<>]+/gi, "$1***");
}

interface SplitUrlMatch {
  readonly core: string;
  readonly trailing: string;
}

/** Split trailing prose punctuation without a backtracking regex scan. */
function splitTrailingPunctuation(match: string): SplitUrlMatch {
  let end = match.length;
  while (end > 0 && URL_TRAILING_PUNCTUATION.has(match[end - 1] ?? "")) end -= 1;
  return { core: match.slice(0, end), trailing: match.slice(end) };
}

/**
 * Query assignments in arbitrary text. The value is masked WHOLE — including a
 * quoted value — before the prose-oriented `URL_PATTERN` runs: that pattern
 * stops at `"`, so `?password="hunter2"&cluster=mainnet` would otherwise leave
 * the quoted password as trailing text outside the parsed URL.
 *
 * The value stops at a comma that starts the next URL. A comma-separated RPC
 * pool such as `...cluster=mainnet,https://two.example/?password="hunter2"`
 * is two URLs, not one giant `cluster` value; without the lookahead the first
 * match swallowed the second URL (including its quoted secret) and the
 * secret was never masked.
 */
const SECRET_QUERY_ASSIGNMENT_IN_TEXT =
  /([?&#;])([^=?&#;\s]+)=("[^"]*"|'[^']*'|[^&#\s]*?(?=[&#\s]|,(?=https?:\/\/|www\.)|$))/g;

function maskSecretQueryValuesInText(text: string): string {
  return text.replace(SECRET_QUERY_ASSIGNMENT_IN_TEXT, (match, boundary: string, name: string) =>
    isSecretQueryParamName(name) ? `${boundary}${name}=***` : match,
  );
}

/** Redact every URL embedded in arbitrary text (logs, error messages, stacks). */
export function redactRpcText(text: string): string {
  // Fast path: every transformation below needs either a query `=` assignment
  // or an `http(s)://` URL. Plain log messages (the common case) skip all
  // regex scans untouched.
  if (text.indexOf("=") === -1 && text.indexOf("://") === -1) return text;
  // Mask userinfo BEFORE the text-level query pre-mask. A userinfo value can
  // itself contain `;token=...@host`; masking that query assignment first
  // would delete the authority `@`, URL parsing would fail, and the fallback
  // userinfo pass (which requires `@`) could no longer hide `alice:demo`.
  return maskSecretQueryValuesInText(maskUserinfoInText(text)).replace(URL_PATTERN, (match) => {
    const { core, trailing } = splitTrailingPunctuation(match);
    // A comma-separated RPC pool matches as one URL string; redact each leg
    // independently so a second leg's userinfo is not hidden inside the
    // first leg's parsed path.
    const legs = core.split(/,(?=https?:\/\/)/i);
    return legs.map((leg) => redactRpcUrl(leg)).join(",") + trailing;
  });
}

/** Env keys whose configured URL values must be redacted as exact strings. */
export const RPC_SECRET_ENV_KEYS = [
  "SOLANA_RPC_URL",
  "SOLANA_RPC_FALLBACK_URL",
  "TX_HISTORY_RPC_URL",
  "TX_HISTORY_RPC_FALLBACK_URL",
  "SOLANA_SEND_TX_RPC_URL",
  "BASE_RPC_URL",
  "BSC_RPC_URL",
] as const;

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

/**
 * Transport safety for RPC endpoints: API keys often ride in the URL path or
 * query string, so a remote cleartext (`http://`) endpoint would transmit them
 * unencrypted. HTTPS is always allowed; plain HTTP is limited to explicitly
 * supported credential-free loopback endpoints (local validators / nodes).
 */
export function rpcUrlTransportError(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid RPC URL";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol !== "http:") return `unsupported RPC URL scheme ${url.protocol} — use https://`;
  if (!isLoopbackHost(url.hostname)) {
    return "refusing to probe a remote cleartext HTTP RPC URL — credentials would be sent unencrypted; use https://";
  }
  if (rpcUrlContainsSecret(raw)) {
    return "refusing to probe a loopback RPC URL that embeds credentials over cleartext HTTP; use https://";
  }
  return null;
}

function secretValuesForConfiguredLeg(raw: string): ReadonlyArray<string> {
  const trimmed = raw.trim();
  if (trimmed === "") return [];
  const values = new Set<string>([trimmed]);
  for (const leg of trimmed.split(",")) {
    const clean = leg.trim();
    if (clean !== "") values.add(clean);
  }
  return [...values];
}

/**
 * Exact-string redaction for configured secret values. RPC URL lists are
 * split on commas so each leg is scrubbed even when the full list is not
 * printed verbatim. Candidates are collected across all keys and replaced
 * longest-first: a primary URL can be a prefix of a credential-bearing
 * fallback URL, and replacing the shorter one first would destroy the longer
 * match and leak its credential suffix.
 */
interface ConfiguredSecretCache {
  readonly keysRef: ReadonlyArray<string>;
  readonly defined: ReadonlyArray<readonly [string, string]>;
  readonly envKeyCount: number;
  readonly secrets: ReadonlyArray<string>;
}

const configuredSecretCache = new WeakMap<object, ConfiguredSecretCache>();

/**
 * Sorted (longest-first) configured secret candidates, cached per environment
 * object and key list. Logger emits call this several times per line; without
 * the cache every emit re-reads/splits/sorts every configured env secret.
 * Validation checks the env key count plus every secret key that was defined
 * when the cache was built: reading process.env is expensive per key, and the
 * remaining candidate keys are undefined by construction, so a candidate
 * becoming defined changes the key count (or, for a value change/removal on a
 * defined key, the stored raw value check).
 */
function cachedSecretsStillValid(
  cached: ConfiguredSecretCache,
  keys: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (cached.keysRef !== keys || Object.keys(env).length !== cached.envKeyCount) return false;
  for (const [key, raw] of cached.defined) {
    if (env[key] !== raw) return false;
  }
  return true;
}

function buildConfiguredSecretCache(
  keys: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
): ConfiguredSecretCache {
  const defined: Array<readonly [string, string]> = [];
  const candidates = new Set<string>();
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined) continue;
    defined.push([key, raw]);
    for (const secret of secretValuesForConfiguredLeg(raw)) {
      if (secret.length < 8) continue;
      candidates.add(secret);
    }
  }
  return {
    keysRef: keys,
    defined,
    envKeyCount: Object.keys(env).length,
    secrets: [...candidates].sort((a, b) => b.length - a.length),
  };
}

export function configuredSecretValues(
  keys: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyArray<string> {
  const cached = configuredSecretCache.get(env);
  if (cached !== undefined && cachedSecretsStillValid(cached, keys, env)) return cached.secrets;
  const built = buildConfiguredSecretCache(keys, env);
  configuredSecretCache.set(env, built);
  return built.secrets;
}

export function redactWithConfiguredSecrets(text: string, secrets: ReadonlyArray<string>): string {
  if (text.length === 0) return text;
  let out = text;
  for (const secret of secrets) {
    if (out.includes(secret)) out = out.replaceAll(secret, "[REDACTED]");
  }
  return out;
}

export function redactConfiguredSecrets(
  text: string,
  keys: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (text.length === 0) return text;
  return redactWithConfiguredSecrets(text, configuredSecretValues(keys, env));
}
