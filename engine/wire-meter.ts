/**
 * Wire-byte meter (BR0): counts request/response bytes per host+method so
 * wire reductions are provable instead of asserted. Two choke points are
 * metered: the global `fetch` (all HTTP APIs) and the fetch injected into
 * every Solana `Connection` (all RPC, including SDK-internal calls — the
 * DLMM SDK receives the metered connection, so its bin-array/position
 * fetches are counted too).
 *
 * Accounting rules (deterministic, CI-gateable):
 * - Response bytes = decompressed body byte length (fetch transparently
 *   decompresses gzip/br; compressed sizes are not observable through the
 *   fetch API). Relative reductions are preserved under this accounting.
 * - Bodies with `content-length` > 1 MB are counted from the header and
 *   never cloned/buffered (tarball downloads).
 * - Request bytes = body bytes + serialized headers + URL/method estimate.
 *   Stream bodies are not measurable without consuming them and count 0
 *   (documented blind spot; the engine sends only string/bytes bodies).
 * - Loopback hosts bucket under `local` and are excluded from external
 *   totals (ACP-adjacent HTTP, loopback copy-feed, status server).
 * - Keys are `host|METHOD|template` — hostname only, never the full URL:
 *   Helius API keys ride in the RPC URL query and must never be keyed or
 *   logged. JSON-RPC bodies key on the RPC method (`rpc:getAccountInfo`).
 * - TLS/DNS/TCP handshake bytes are NOT counted (invisible to fetch);
 *   per-origin request counts are the handshake-exposure proxy.
 *
 * The meter never breaks a fetch: counting failures fall through to the
 * uncounted response. Disable with PRISM_WIRE_METER=0 (engine entry).
 */

export type WireHostStats = {
  readonly count: number;
  readonly reqBytes: number;
  readonly respBytes: number;
  readonly totalBytes: number;
};

export type WireBytesSnapshot = {
  /** External (non-loopback) totals for the window since the last snapshot. */
  readonly totals: WireHostStats;
  /** Per-key breakdown, keys sorted for deterministic output. */
  readonly byKey: Readonly<Record<string, WireHostStats>>;
  /** Loopback totals (excluded from `totals`). */
  readonly local: WireHostStats;
};

const counters = new Map<string, { count: number; reqBytes: number; respBytes: number }>();

let meterEnabled = true;
let installedOriginal: typeof fetch | null = null;
let installed = false;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const LARGE_BODY_CONTENT_LENGTH = 1_000_000;
const MAX_RPC_PARSE_BYTES = 65_536;

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/** Collapse long path segments (pool addresses, mints) to `:id`. */
function templatePath(pathname: string): string {
  return pathname
    .split("/")
    .map((seg) => (seg.length > 20 ? ":id" : seg))
    .join("/");
}

function objectTag(value: BodyInit): string {
  return Object.prototype.toString.call(value);
}

/**
 * Bodies measurable without disturbing the caller's stream: primitives and
 * in-memory buffers. Streams return null (uncounted, documented above).
 */
const MEASURABLE_TAGS = new Set([
  "[object String]",
  "[object Uint8Array]",
  "[object ArrayBuffer]",
  "[object URLSearchParams]",
  "[object FormData]",
  "[object Blob]",
]);

async function measureBody(body: BodyInit | null | undefined): Promise<{
  readonly bytes: number;
  readonly text: string | null;
}> {
  if (body === null || body === undefined || !MEASURABLE_TAGS.has(objectTag(body))) {
    return { bytes: 0, text: null };
  }
  try {
    const probe = new Request("http://wire-meter.invalid/", { method: "POST", body });
    const buffer = await probe.arrayBuffer();
    return {
      bytes: buffer.byteLength,
      text: buffer.byteLength <= MAX_RPC_PARSE_BYTES ? decoder.decode(buffer) : null,
    };
  } catch {
    return { bytes: 0, text: null };
  }
}

function headerByteLength(headers: HeadersInit | undefined): number {
  let bytes = 0;
  new Headers(headers).forEach((value, name) => {
    bytes += encoder.encode(name).byteLength + encoder.encode(value).byteLength + 4;
  });
  return bytes;
}

/** RPC method from a JSON-RPC request body text, when parseable. */
function rpcMethodOf(bodyText: string | null): string | null {
  if (bodyText === null) return null;
  try {
    const parsed: { readonly method?: unknown } = JSON.parse(bodyText);
    const method: unknown = parsed.method;
    // Object.prototype.toString distinguishes primitive strings without a
    // runtime typeof narrowing (repo lint forbids bare typeof guards).
    return Object.prototype.toString.call(method) === "[object String]" ? String(method) : null;
  } catch {
    return null;
  }
}

function record(key: string, reqBytes: number, respBytes: number): void {
  const existing = counters.get(key);
  if (existing === undefined) {
    counters.set(key, { count: 1, reqBytes, respBytes });
    return;
  }
  existing.count += 1;
  existing.reqBytes += reqBytes;
  existing.respBytes += respBytes;
}

function underlyingFetch(): typeof fetch {
  // When the global wrapper is installed, globalThis.fetch IS meteredFetch —
  // resolve to the pre-install original. Otherwise (tests swapping
  // globalThis.fetch, adapter-injected fetch without install) call-time
  // globalThis.fetch is the right target and keeps test stubs working.
  if (installedOriginal !== null && globalThis.fetch === meteredFetch) {
    return installedOriginal;
  }
  return globalThis.fetch;
}

interface RequestMeta {
  readonly urlText: string;
  readonly method: string;
  readonly reqBytes: number;
  readonly bodyText: string | null;
}

function reqBytesFor(
  urlText: string,
  method: string,
  headers: HeadersInit | undefined,
  bodyBytes: number,
): number {
  return (
    bodyBytes + headerByteLength(headers) + encoder.encode(urlText).byteLength + method.length + 16
  );
}

async function metaForInitCall(urlText: string, init?: RequestInit): Promise<RequestMeta> {
  const method = init?.method ?? "GET";
  const measured = await measureBody(init?.body);
  return {
    urlText,
    method,
    reqBytes: reqBytesFor(urlText, method, init?.headers, measured.bytes),
    bodyText: measured.text,
  };
}

async function resolveRequestMeta(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<RequestMeta> {
  if (input instanceof URL) {
    return metaForInitCall(input.href, init);
  }
  if (input instanceof Request) {
    const method = input.method || "GET";
    return {
      urlText: input.url,
      method,
      reqBytes: reqBytesFor(input.url, method, input.headers, 0),
      bodyText: null,
    };
  }
  return metaForInitCall(input, init);
}

async function recordResponse(meta: RequestMeta, response: Response): Promise<void> {
  const url = new URL(meta.urlText);
  const rpcMethod = rpcMethodOf(meta.bodyText);
  const template = rpcMethod !== null ? `rpc:${rpcMethod}` : templatePath(url.pathname);
  const host = isLoopbackHost(url.hostname) ? "local" : url.hostname;
  const key = `${host}|${meta.method.toUpperCase()}|${template}`;

  let respBytes = 0;
  const contentLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > LARGE_BODY_CONTENT_LENGTH) {
    respBytes = contentLength;
  } else {
    const buffer = await response.clone().arrayBuffer();
    respBytes = buffer.byteLength;
  }
  record(key, meta.reqBytes, respBytes);
}

async function meteredFetchImpl(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const fetchImpl = underlyingFetch();
  if (!meterEnabled) {
    return fetchImpl(input, init);
  }
  let meta: RequestMeta;
  try {
    meta = await resolveRequestMeta(input, init);
  } catch {
    return fetchImpl(input, init);
  }
  const response = await fetchImpl(input, init);
  try {
    await recordResponse(meta, response);
  } catch {
    // Best-effort: an uncounted response beats a broken fetch.
  }
  return response;
}

/**
 * The counting fetch, typed as `typeof fetch` (Bun's fetch carries a
 * `preconnect` member the Connection config type requires — delegate it to
 * the underlying fetch so connection warming still works).
 */
export const meteredFetch: typeof fetch = Object.assign(meteredFetchImpl, {
  preconnect: (url: string | URL, options?: Parameters<typeof fetch.preconnect>[1]) => {
    underlyingFetch().preconnect(url, options);
  },
});

/** Enable/disable counting (adapter injection checks this via meteredFetch). */
export function setWireMeterEnabled(enabled: boolean): void {
  meterEnabled = enabled;
}

/**
 * Wrap globalThis.fetch with the meter. Idempotent; returns an uninstaller
 * that restores the pre-install fetch (tests compose with mockFetch).
 */
export function installWireMeter(): () => void {
  if (installed) {
    return () => {
      uninstallWireMeter();
    };
  }
  installedOriginal = globalThis.fetch;
  globalThis.fetch = meteredFetch;
  installed = true;
  return () => {
    uninstallWireMeter();
  };
}

function uninstallWireMeter(): void {
  if (installedOriginal !== null && globalThis.fetch === meteredFetch) {
    globalThis.fetch = installedOriginal;
  }
  installedOriginal = null;
  installed = false;
}

/** Drain counters into a sorted snapshot and zero them (per-cycle emission). */
export function snapshotAndResetWireBytes(): WireBytesSnapshot {
  const byKey: Record<string, WireHostStats> = {};
  let totalCount = 0;
  let totalReq = 0;
  let totalResp = 0;
  let localCount = 0;
  let localReq = 0;
  let localResp = 0;
  for (const key of [...counters.keys()].sort()) {
    const stats = counters.get(key);
    if (stats === undefined) continue;
    if (key.startsWith("local|")) {
      localCount += stats.count;
      localReq += stats.reqBytes;
      localResp += stats.respBytes;
      continue;
    }
    byKey[key] = {
      count: stats.count,
      reqBytes: stats.reqBytes,
      respBytes: stats.respBytes,
      totalBytes: stats.reqBytes + stats.respBytes,
    };
    totalCount += stats.count;
    totalReq += stats.reqBytes;
    totalResp += stats.respBytes;
  }
  counters.clear();
  return {
    totals: {
      count: totalCount,
      reqBytes: totalReq,
      respBytes: totalResp,
      totalBytes: totalReq + totalResp,
    },
    byKey,
    local: {
      count: localCount,
      reqBytes: localReq,
      respBytes: localResp,
      totalBytes: localReq + localResp,
    },
  };
}
