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

function redactQueryString(search: string): string {
  if (search === "" || search === "?") return search;
  // `&`, `;` and `#` all separate query/fragment fields; the delimiter is
  // preserved so `?network=mainnet;token=DEMO` and `#token=DEMO` mask the
  // credential instead of folding it into the previous value.
  return search.replace(
    /([?&;#]?)([^=?&;#\s]+)=([^&;#\s]*)/g,
    (match: string, delimiter: string, rawName: string) =>
      isSecretQueryParamName(rawName) ? `${delimiter}${rawName}=***` : match,
  );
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
  const alchemy = hostname.toLowerCase().includes("alchemy");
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
 */
function urlHasSecretParts(url: URL, allowUuidPaths: boolean): boolean {
  if (url.username !== "" || url.password !== "") return true;
  if (redactPath(url.hostname, url.pathname, allowUuidPaths) !== url.pathname) return true;
  return redactQueryString(url.search) !== url.search;
}

export function rpcUrlContainsSecret(
  raw: string,
  options?: { readonly allowUuidPaths?: boolean },
): boolean {
  const allowUuidPaths = options?.allowUuidPaths === true;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return urlHasSecretParts(url, allowUuidPaths);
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

function redactTextFallback(text: string): string {
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/?#\s]*@/g, "$1***@")
    .replace(
      /([?&#;])([^=?&#;\s]+)=([^&#\s]*)/g,
      (match, boundary: string, rawName: string, _value: string) =>
        isSecretQueryParamName(rawName) ? `${boundary}${rawName}=***` : match,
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

/** Redact every URL embedded in arbitrary text (logs, error messages, stacks). */
export function redactRpcText(text: string): string {
  return text.replace(URL_PATTERN, (match) => {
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
  "SOLANA_RPC_FALLBACK_URLS",
  "TX_HISTORY_RPC_URL",
  "TX_HISTORY_RPC_FALLBACK_URL",
  "SOLANA_SEND_TX_RPC_URL",
] as const;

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
 * printed verbatim. Very short values are skipped to avoid redacting
 * ordinary words.
 */
export function redactConfiguredSecrets(
  text: string,
  keys: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  let out = text;
  for (const key of keys) {
    const raw = env[key];
    if (raw === undefined) continue;
    for (const secret of secretValuesForConfiguredLeg(raw)) {
      if (secret.length < 8) continue;
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}
