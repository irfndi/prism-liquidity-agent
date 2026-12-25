import { isIP } from "node:net";
import { rpcCreditWeight } from "./rpc-credit-weight.js";

/**
 * Wire-byte meter (BR0, upgraded in BR18): counts BOTH decoded and true
 * transfer bytes per host / endpoint / RPC method so wire reductions are
 * provable instead of asserted. Two choke points are metered: the global
 * `fetch` (all HTTP APIs) and the fetch injected into every Solana
 * `Connection` (all RPC, including SDK-internal calls — the DLMM SDK receives
 * the metered connection, so its bin-array/position fetches are counted too).
 * WebSocket traffic is recorded explicitly through `recordWebSocketBytes`.
 *
 * Accounting rules (deterministic, CI-gateable):
 * - Response decoded bytes = decoded body byte length exposed by fetch
 *   (existing behaviour). A clone is drained as a stream, without buffering
 *   the response or delaying the caller; HEAD and bodyless responses count 0.
 * - Response wire bytes = compressed transfer bytes when the encoded size is
 *   known (`Content-Length` on a compressed response). Identity responses use
 *   the decoded length (a misleading `Content-Length` is ignored). A
 *   compressed response without `Content-Length` falls back to the decoded
 *   length — conservative (claims no compression savings). For exact true
 *   wire bytes when HTTP/2 omits `Content-Length`, callers can opt into raw
 *   capture (`setWireMeterRawCaptureEnabled(true)`): fetch runs with
 *   `decompress: false`, raw chunks are counted as wire bytes as they arrive,
 *   and the body is decompressed incrementally (gzip/deflate/br/zstd) through
 *   a streaming body whose status/headers match normal fetch — callers receive
 *   the Response before end-of-stream and can read or cancel it normally.
 *   The mode is sampled once per request so toggling it mid-flight never
 *   changes how an in-flight response is handled.
 * - Request bytes track both `requestBodyBytes` (encoded body) and
 *   `requestWireBytes` (body + explicit headers + URL/method + realistic
 *   request-line + Bun default header overhead). Stream bodies are not
 *   measurable without consuming them and count 0 (documented blind spot; the
 *   engine sends only string/bytes bodies).
 * - Loopback hosts bucket under `local` and are excluded from external
 *   totals (ACP-adjacent HTTP, loopback copy-feed, status server).
 * - Keys are `host|METHOD|template` — hostname only, never the full URL:
 *   Helius API keys ride in the RPC URL query and must never be keyed or
 *   logged. JSON-RPC bodies key on the RPC method (`rpc:getAccountInfo`).
 * - JSON-RPC batch arrays (top-level `[ ... ]` bodies, e.g. web3's
 *   `_rpcBatchRequest`, which shares the Connection's injected fetch with
 *   single calls): the physical HTTP request is keyed once under
 *   `host|POST|rpc:batch(len=N)` (`len>=N` when only the bounded parse
 *   prefix was available) with the full request/response bytes counted
 *   exactly once in `totals`, `byHost` and `byKey` — those counts stay
 *   HTTP-request counts, so batching wins remain provable as HTTP
 *   reductions (the `len=N` template carries the item count). Logical
 *   RPC calls are counted per item in `byRpcMethod` only (one per item
 *   with a usable method; the sum of its `calls` is the logical call
 *   total), with that rollup's bytes apportioned across items by
 *   per-item serialized request size (integer shares summing exactly to
 *   the physical total), because response streams are drained chunk-wise
 *   and never buffered or parsed for exact per-item response attribution.
 *   Items without a usable method count toward the batch length and the
 *   physical bytes but no per-method bucket. Non-batch calls keep their
 *   previous accounting exactly.
 * - Per-host and per-RPC-method rollups expose `rpcMethod`, `host`, `calls`,
 *   `requestWireBytes`, `responseWireBytes`, `decodedResponseBytes`,
 *   `cacheHits` so each subsequent BR PR can read exact per-method savings.
 * - Estimated provider credits (observation-only, #609): each logical RPC call
 *   adds its deterministic weight from `engine/rpc-credit-weight.ts` to its
 *   host/method rollup (`WireMethodStats.credits`); batch items are summed per
 *   logical item, so one physical batch request bills every item's weight.
 *   `WireBytesSnapshot.wireCredits` is the external-window total (loopback and
 *   cache hits excluded; non-RPC HTTP and malformed methodless items add 0).
 *   Weights never gate, slow, or shed a request.
 * - TLS/DNS/TCP handshake bytes are NOT counted (invisible to fetch);
 *   per-origin request counts are the handshake-exposure proxy.
 *
 * The meter never breaks a fetch: counting failures fall through to the
 * uncounted response. Disable with PRISM_WIRE_METER=0 (engine config).
 */

export type WireHostStats = {
  /**
   * HTTP request count (legacy name; WebSocket frames do not increment it).
   * A JSON-RPC batch counts once here — its logical per-item count lives in
   * `byRpcMethod.calls` and in the `rpc:batch(len=N)` key template.
   */
  readonly count: number;
  /** Encoded request body bytes only. */
  readonly requestBodyBytes: number;
  /** Request bytes on the wire: body + explicit headers + URL/method + overhead. */
  readonly requestWireBytes: number;
  /** Response transfer bytes (compressed when known, else decoded length). */
  readonly responseWireBytes: number;
  /** Decoded response body bytes exposed to the caller (legacy `respBytes`). */
  readonly decodedResponseBytes: number;
  /** Cached responses served without an HTTP call (recorded via hook). */
  readonly cacheHits: number;
  /** WebSocket bytes sent from this client. */
  readonly wsSentBytes: number;
  /** WebSocket bytes received by this client. */
  readonly wsReceivedBytes: number;
  /** Legacy aliases kept for existing consumers/logs. */
  readonly reqBytes: number;
  readonly respBytes: number;
  readonly decodedBytes: number;
  readonly wireBytes: number;
  readonly totalBytes: number;
};

export type WireMethodStats = {
  readonly host: string;
  readonly rpcMethod: string | null;
  /**
   * `byHost` rows count HTTP requests; `byRpcMethod` rows count logical
   * JSON-RPC calls (one per batch item, so a batch's items sum here even
   * though the HTTP request counts once in `totals`/`byHost`/`byKey`).
   */
  readonly calls: number;
  readonly requestBodyBytes: number;
  readonly requestWireBytes: number;
  readonly responseWireBytes: number;
  readonly decodedResponseBytes: number;
  readonly cacheHits: number;
  readonly wsSentBytes: number;
  readonly wsReceivedBytes: number;
  /** Estimated provider credits for the logical RPC calls in this row (0 for non-RPC). */
  readonly credits: number;
};

export type WireBytesSnapshot = {
  /** External (non-loopback) totals for the window since the last snapshot. */
  readonly totals: WireHostStats;
  /** Per-key breakdown, keys sorted for deterministic output. */
  readonly byKey: Readonly<Record<string, WireHostStats>>;
  /** Per-host breakdown (external hosts only; includes cache hits). */
  readonly byHost: Readonly<Record<string, WireMethodStats>>;
  /** Per-RPC-method breakdown keyed `host|rpcMethod` (external only). */
  readonly byRpcMethod: Readonly<Record<string, WireMethodStats>>;
  /** Estimated provider credits for external RPC calls in this window. */
  readonly wireCredits: number;
  /** Loopback totals (excluded from `totals`). */
  readonly local: WireHostStats;
};

type WireWebSocketDirection = "sent" | "received" | "in" | "out";

interface MutableWireStats {
  count: number;
  requestBodyBytes: number;
  requestWireBytes: number;
  responseWireBytes: number;
  decodedResponseBytes: number;
  cacheHits: number;
  wsSentBytes: number;
  wsReceivedBytes: number;
  credits: number;
}

interface WireTarget {
  readonly key: string;
  readonly host: string;
  readonly rpcMethod: string | null;
}

const keyCounters = new Map<string, MutableWireStats>();
const hostCounters = new Map<string, MutableWireStats>();
const rpcMethodCounters = new Map<string, MutableWireStats>();

let meterEnabled = true;
let rawCaptureEnabled = false;
let installedOriginal: typeof fetch | null = null;
let installed = false;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_RPC_PARSE_BYTES = 65_536;
/**
 * Bounded measurement bookkeeping (R20): a response whose caller never reads
 * its body keeps its clone-drain promise pending forever. Cap the tracked set
 * and the bytes drained per response so the meter can never grow memory
 * without bound; untracked responses simply go unmeasured (fail-open).
 */
const MAX_PENDING_RESPONSE_MEASUREMENTS = 256;
const MAX_MEASURED_RESPONSE_BYTES = 8 * 1024 * 1024;
interface PendingResponseMeasurement {
  /** Settles when the clone drain finishes or is aborted. */
  promise: Promise<void>;
  /** Cancel the clone drain (settlement timeout). */
  readonly abort: () => void;
}
const pendingResponseMeasurements = new Set<PendingResponseMeasurement>();

/**
 * Reserve capacity BEFORE cloning/draining a response. Starting
 * `countResponseStream` first and only then declining to track it would leave
 * an untracked clone still draining up to 8 MiB and tee-buffering the caller's
 * unread body — active work and buffering would stay unbounded. The
 * reservation is released when the drain settles or is aborted.
 */
function trackPendingMeasurement(start: (signal: AbortSignal) => Promise<void>): void {
  if (pendingResponseMeasurements.size >= MAX_PENDING_RESPONSE_MEASUREMENTS) return;
  const controller = new AbortController();
  const entry: PendingResponseMeasurement = {
    promise: Promise.resolve(),
    abort: () => controller.abort(),
  };
  pendingResponseMeasurements.add(entry);
  entry.promise = start(controller.signal)
    .catch(() => undefined)
    .finally(() => {
      pendingResponseMeasurements.delete(entry);
    });
}

/**
 * Realistic default HTTP request-line + Bun default headers overhead in bytes
 * (request line, Host/Accept/Accept-Encoding/User-Agent/Connection headers,
 * CRLF). Measured ~180-200 B per bare Bun fetch request; 192 is the baseline.
 */
export const DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES = 192;

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    (isIP(hostname) === 4 && hostname.split(".", 1)[0] === "127") ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * Loopback hosts bucket under `local`; everything else keys by normalized
 * hostname (trimmed, lowercased, trailing root dot dropped — never the full
 * URL, so credentials in the query/path can never key a bucket).
 */
function bucketHost(hostname: string): string {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  return isLoopbackHost(host) ? "local" : host;
}

/** Usable RPC method name (trimmed, non-empty), or null for malformed items. */
function normalizeRpcMethod(method: string): string | null {
  const trimmed = method.trim();
  return trimmed === "" ? null : trimmed;
}

function emptyStats(): MutableWireStats {
  return {
    count: 0,
    requestBodyBytes: 0,
    requestWireBytes: 0,
    responseWireBytes: 0,
    decodedResponseBytes: 0,
    cacheHits: 0,
    wsSentBytes: 0,
    wsReceivedBytes: 0,
    credits: 0,
  };
}

function ensureStats(map: Map<string, MutableWireStats>, key: string): MutableWireStats {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const created = emptyStats();
  map.set(key, created);
  return created;
}

function rpcMethodKey(host: string, rpcMethod: string): string {
  return `${host}|${rpcMethod}`;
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
    const bytes = new Uint8Array(buffer);
    return {
      bytes: buffer.byteLength,
      text: decoder.decode(bytes.subarray(0, MAX_RPC_PARSE_BYTES)),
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
    const rawMethod: unknown = parsed.method;
    if (Object.prototype.toString.call(rawMethod) === "[object String]") {
      const method = normalizeRpcMethod(String(rawMethod));
      if (method !== null) return method;
    }
  } catch {
    // Large JSON-RPC requests retain only a bounded prefix; extract the
    // method string from that prefix without parsing the incomplete object.
  }
  const encodedMethod = /"method"\s*:\s*("(?:\\.|[^"\\])*")/.exec(bodyText)?.[1];
  if (encodedMethod === undefined) return null;
  try {
    const decoded: unknown = JSON.parse(encodedMethod);
    return Object.prototype.toString.call(decoded) === "[object String]"
      ? normalizeRpcMethod(String(decoded))
      : null;
  } catch {
    return null;
  }
}

/** One logical JSON-RPC call inside a batch array body. */
interface RpcBatchItem {
  /** Normalized method, or null when the item carries no usable method. */
  readonly rpcMethod: string | null;
  /** Attribution weight: per-item serialized size (1 on the prefix path). */
  readonly weight: number;
}

interface ParsedRpcBatch {
  /** Logical item count (`items.length`; a lower bound when `exact` is false). */
  readonly items: ReadonlyArray<RpcBatchItem>;
  /** False when only the bounded parse prefix was available. */
  readonly exact: boolean;
}

/**
 * Fields read from a parsed JSON-RPC request item. Runtime values are never
 * trusted from this type alone: every field read is object-tag checked first.
 */
interface ParsedRpcRequestItem {
  readonly method?: string;
  readonly jsonrpc?: string;
}

function isPlainItemObject(item: ParsedRpcRequestItem | null): item is ParsedRpcRequestItem {
  return item !== null && Object.prototype.toString.call(item) === "[object Object]";
}

function rpcBatchItemMethod(item: ParsedRpcRequestItem | null): string | null {
  if (!isPlainItemObject(item)) return null;
  const rawMethod: string | undefined = item.method;
  return Object.prototype.toString.call(rawMethod) === "[object String]"
    ? normalizeRpcMethod(String(rawMethod))
    : null;
}

function isRpcBatchItem(item: ParsedRpcRequestItem | null): boolean {
  return isPlainItemObject(item) && ("method" in item || "jsonrpc" in item);
}

function rpcBatchItemWeight(item: ParsedRpcRequestItem | null): number {
  try {
    const serialized = JSON.stringify(item);
    if (serialized !== undefined) return Math.max(1, encoder.encode(serialized).byteLength);
  } catch {
    // Unserializable items fall back to equal attribution below.
  }
  return 1;
}

/** Batch methods visible in a truncated parse prefix (oversized batches). */
function rpcBatchItemsFromPrefix(bodyText: string): ReadonlyArray<RpcBatchItem> {
  const items: RpcBatchItem[] = [];
  for (const match of bodyText.matchAll(/"method"\s*:\s*("(?:\\.|[^"\\])*")/g)) {
    const encoded = match[1];
    if (encoded === undefined) continue;
    try {
      const decoded: unknown = JSON.parse(encoded);
      if (Object.prototype.toString.call(decoded) !== "[object String]") continue;
      const method = normalizeRpcMethod(String(decoded));
      if (method !== null) items.push({ rpcMethod: method, weight: 1 });
    } catch {
      // Skip an undecodable method token in the truncated prefix.
    }
  }
  return items;
}

/**
 * Batch items from a request body text: a top-level JSON array of JSON-RPC
 * requests. Exact when the bounded prefix is the whole body; otherwise the
 * methods visible in the prefix are extracted (mirroring `rpcMethodOf`),
 * so an oversized batch still counts its visible items instead of vanishing.
 * Non-RPC arrays (no `method`/`jsonrpc` item) return null and keep path keying.
 */
function rpcBatchOf(bodyText: string | null): ParsedRpcBatch | null {
  if (bodyText === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    if (!bodyText.trimStart().startsWith("[")) return null;
    const items = rpcBatchItemsFromPrefix(bodyText);
    return items.length === 0 ? null : { items, exact: false };
  }
  if (!Array.isArray(parsed)) return null;
  if (parsed.length === 0) return { items: [], exact: true };
  // SAFETY: JSON.parse array elements are re-checked at runtime by the
  // object-tag guards in isRpcBatchItem/rpcBatchItemMethod before any field
  // is read; this assertion only names the two fields those guards inspect.
  const requestItems = parsed as ReadonlyArray<ParsedRpcRequestItem | null>;
  if (!requestItems.some(isRpcBatchItem)) return null;
  return {
    items: requestItems.map((item) => ({
      rpcMethod: rpcBatchItemMethod(item),
      weight: rpcBatchItemWeight(item),
    })),
    exact: true,
  };
}

/**
 * Split `total` across `weights` into integer shares summing exactly to
 * `total` (largest-remainder, index tie-break — deterministic).
 */
function apportionShares(total: number, weights: ReadonlyArray<number>): ReadonlyArray<number> {
  if (weights.length === 0) return [];
  const safeTotal = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
  if (safeTotal === 0) return weights.map(() => 0);
  const usable = weights.map((weight) => (Number.isFinite(weight) && weight > 0 ? weight : 0));
  const totalWeight = usable.reduce((sum, weight) => sum + weight, 0);
  const effective = totalWeight > 0 ? usable : weights.map(() => 1);
  const denominator = totalWeight > 0 ? totalWeight : weights.length;
  const shares = effective.map((weight) => Math.floor((safeTotal * weight) / denominator));
  let remainder = safeTotal - shares.reduce((sum, share) => sum + share, 0);
  const order = effective
    .map((weight, index) => ({
      index,
      fraction: (safeTotal * weight) / denominator - (shares[index] ?? 0),
    }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (const entry of order) {
    if (remainder <= 0) break;
    shares[entry.index] = (shares[entry.index] ?? 0) + 1;
    remainder -= 1;
  }
  return shares;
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
  /** Physical bucket: the RPC method for singles, `rpc:batch(len=N)` for batches. */
  readonly target: WireTarget;
  readonly method: string;
  readonly requestBodyBytes: number;
  readonly requestWireBytes: number;
  /** Logical batch items, or null for non-batch calls (accounting unchanged). */
  readonly batchItems: ReadonlyArray<RpcBatchItem> | null;
}

function requestWireBytesFor(
  urlText: string,
  method: string,
  headers: HeadersInit | undefined,
  bodyBytes: number,
): number {
  return (
    bodyBytes +
    headerByteLength(headers) +
    encoder.encode(urlText).byteLength +
    encoder.encode(method).byteLength +
    DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES
  );
}

function requestMetaFor(
  urlText: string,
  method: string,
  headers: HeadersInit | undefined,
  bodyBytes: number,
  bodyText: string | null,
): RequestMeta {
  const url = new URL(urlText);
  const host = bucketHost(url.hostname);
  const requestWireBytes = requestWireBytesFor(urlText, method, headers, bodyBytes);
  const batch = rpcBatchOf(bodyText);
  if (batch !== null) {
    const template = batch.exact
      ? `rpc:batch(len=${batch.items.length})`
      : `rpc:batch(len>=${batch.items.length})`;
    return {
      target: {
        key: `${host}|${method.toUpperCase()}|${template}`,
        host,
        rpcMethod: null,
      },
      method,
      requestBodyBytes: bodyBytes,
      requestWireBytes,
      batchItems: batch.items,
    };
  }
  const rpcMethod = rpcMethodOf(bodyText);
  const template = rpcMethod !== null ? `rpc:${rpcMethod}` : templatePath(url.pathname);
  return {
    target: {
      key: `${host}|${method.toUpperCase()}|${template}`,
      host,
      rpcMethod,
    },
    method,
    requestBodyBytes: bodyBytes,
    requestWireBytes,
    batchItems: null,
  };
}

async function metaForInitCall(urlText: string, init?: RequestInit): Promise<RequestMeta> {
  const method = init?.method ?? "GET";
  const measured = await measureBody(init?.body);
  return requestMetaFor(urlText, method, init?.headers, measured.bytes, measured.text);
}

async function resolveRequestMeta(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<RequestMeta> {
  if (input instanceof URL) {
    return metaForInitCall(input.href, init);
  }
  if (input instanceof Request) {
    const method = init?.method ?? input.method ?? "GET";
    const headers = init?.headers ?? input.headers;
    const measured =
      init?.body !== undefined ? await measureBody(init.body) : { bytes: 0, text: null };
    return requestMetaFor(input.url, method, headers, measured.bytes, measured.text);
  }
  return metaForInitCall(input, init);
}

function recordRequest(meta: RequestMeta): void {
  const update = (
    stats: MutableWireStats,
    count: number,
    bodyBytes: number,
    wire: number,
    credits = 0,
  ): void => {
    stats.count += count;
    stats.requestBodyBytes += bodyBytes;
    stats.requestWireBytes += wire;
    stats.credits += credits;
  };
  const keyStats = ensureStats(keyCounters, meta.target.key);
  const hostStats = ensureStats(hostCounters, meta.target.host);
  if (meta.batchItems === null) {
    const credits = meta.target.rpcMethod === null ? 0 : rpcCreditWeight(meta.target.rpcMethod);
    update(keyStats, 1, meta.requestBodyBytes, meta.requestWireBytes);
    update(hostStats, 1, meta.requestBodyBytes, meta.requestWireBytes, credits);
    if (meta.target.rpcMethod !== null) {
      update(
        ensureStats(rpcMethodCounters, rpcMethodKey(meta.target.host, meta.target.rpcMethod)),
        1,
        meta.requestBodyBytes,
        meta.requestWireBytes,
        credits,
      );
    }
    return;
  }
  // Batch: one physical HTTP request in `byKey`/`byHost`/`totals` (the
  // batching win stays provable as an HTTP reduction; `len=N` in the key
  // carries the item count), logical per-item calls only per method.
  // Physical bytes land once on the key/host buckets; per-method bytes are
  // shares apportioned over ALL items (malformed shares dropped, not reassigned).
  // Credits, unlike bytes, follow every logical item: a batch is one HTTP
  // request but each item still bills its own provider credit weight.
  const batchCredits = meta.batchItems.reduce(
    (sum, item) => sum + (item.rpcMethod === null ? 0 : rpcCreditWeight(item.rpcMethod)),
    0,
  );
  update(keyStats, 1, meta.requestBodyBytes, meta.requestWireBytes);
  update(hostStats, 1, meta.requestBodyBytes, meta.requestWireBytes, batchCredits);
  if (meta.batchItems.length === 0) return;
  const weights = meta.batchItems.map((item) => item.weight);
  const bodyShares = apportionShares(meta.requestBodyBytes, weights);
  const wireShares = apportionShares(meta.requestWireBytes, weights);
  meta.batchItems.forEach((item, index) => {
    if (item.rpcMethod === null) return;
    update(
      ensureStats(rpcMethodCounters, rpcMethodKey(meta.target.host, item.rpcMethod)),
      1,
      bodyShares[index] ?? 0,
      wireShares[index] ?? 0,
      rpcCreditWeight(item.rpcMethod),
    );
  });
}

function recordResponse(meta: RequestMeta, wireBytes: number, decodedBytes: number): void {
  const update = (stats: MutableWireStats, wire: number, decoded: number): void => {
    stats.responseWireBytes += wire;
    stats.decodedResponseBytes += decoded;
  };
  update(ensureStats(keyCounters, meta.target.key), wireBytes, decodedBytes);
  update(ensureStats(hostCounters, meta.target.host), wireBytes, decodedBytes);
  if (meta.batchItems === null) {
    if (meta.target.rpcMethod !== null) {
      update(
        ensureStats(rpcMethodCounters, rpcMethodKey(meta.target.host, meta.target.rpcMethod)),
        wireBytes,
        decodedBytes,
      );
    }
    return;
  }
  if (meta.batchItems.length === 0) return;
  const weights = meta.batchItems.map((item) => item.weight);
  const wireShares = apportionShares(wireBytes, weights);
  const decodedShares = apportionShares(decodedBytes, weights);
  meta.batchItems.forEach((item, index) => {
    if (item.rpcMethod === null) return;
    const stats = ensureStats(rpcMethodCounters, rpcMethodKey(meta.target.host, item.rpcMethod));
    stats.responseWireBytes += wireShares[index] ?? 0;
    stats.decodedResponseBytes += decodedShares[index] ?? 0;
  });
}

/** Encoded transfer size from a compressed response, or null when unknown. */
function compressedContentLength(response: Response): number | null {
  const encoding = response.headers.get("content-encoding");
  if (encoding === null || encoding.trim() === "" || encoding.trim() === "identity") {
    return null;
  }
  const rawLength = response.headers.get("content-length");
  if (rawLength === null || !/^\d+$/.test(rawLength.trim())) return null;
  const length = Number(rawLength.trim());
  return Number.isSafeInteger(length) && length >= 0 ? length : null;
}

function isBodylessResponse(method: string, response: Response): boolean {
  return (
    method.toUpperCase() === "HEAD" ||
    response.status === 204 ||
    response.status === 304 ||
    response.body === null
  );
}

async function drainMeasuredReader(
  meta: RequestMeta,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  wireFromDecoded: boolean,
): Promise<void> {
  let measuredDecoded = 0;
  while (true) {
    const next = await reader.read();
    if (next.done || signal.aborted) return;
    const decoded = next.value.byteLength;
    measuredDecoded += decoded;
    recordResponse(meta, wireFromDecoded ? decoded : 0, decoded);
    if (measuredDecoded >= MAX_MEASURED_RESPONSE_BYTES) {
      // Lazy drain cap: stop teeing a body nobody asked us to measure. Do NOT
      // await the clone's cancel: on a large unread response it can stay
      // pending until the caller consumes/cancels the original, which would
      // pin this reservation (256 of those stop all response measurement).
      // Initiate the cancel and let the drain settle now.
      void reader.cancel().catch(() => undefined);
      return;
    }
  }
}

async function countResponseStream(
  meta: RequestMeta,
  response: Response,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || isBodylessResponse(meta.method, response)) return;
  const reader = response.clone().body?.getReader();
  if (reader === undefined) return;
  const abortDrain = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", abortDrain, { once: true });
  const encodedLength = compressedContentLength(response);
  if (encodedLength !== null) {
    recordResponse(meta, encodedLength, 0);
  }
  try {
    await drainMeasuredReader(meta, reader, signal, encodedLength === null);
  } finally {
    signal.removeEventListener("abort", abortDrain);
    try {
      reader.releaseLock();
    } catch {
      // A concurrent cancel already released the lock.
    }
  }
}

function trackResponseBody(meta: RequestMeta, response: Response): void {
  trackPendingMeasurement((signal) => countResponseStream(meta, response, signal));
}

function encodingsFor(header: string | null): ReadonlyArray<string> | null {
  if (header === null) return [];
  const encodings = header
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "" && part !== "identity");
  if (encodings.length === 0) return [];
  const supported = new Set(["gzip", "x-gzip", "br", "deflate", "zstd"]);
  return encodings.every((encoding) => supported.has(encoding)) ? encodings : null;
}

type DecompressionFormat = "gzip" | "brotli" | "deflate" | "zstd";

function decompressionFormat(encoding: string): DecompressionFormat | null {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return "gzip";
    case "br":
      return "brotli";
    case "deflate":
      return "deflate";
    case "zstd":
      return "zstd";
    default:
      return null;
  }
}

function createDecompressionStream(
  format: DecompressionFormat,
): ReadableWritablePair<Uint8Array, Uint8Array> {
  // SAFETY: Bun and Node accept "brotli"/"zstd" at runtime; the DOM type only
  // enumerates the standard gzip/deflate formats.
  const streamFormat = format as CompressionFormat;
  // SAFETY: DecompressionStream accepts these formats and yields Uint8Array
  // chunks; its DOM type models BufferSource writable chunks.
  return new DecompressionStream(streamFormat) as ReadableWritablePair<Uint8Array, Uint8Array>;
}

function rawCountingStream(
  meta: RequestMeta,
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          controller.close();
          return;
        }
        recordResponse(meta, next.value.byteLength, 0);
        controller.enqueue(next.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

function decodedCountingStream(meta: RequestMeta): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      recordResponse(meta, 0, chunk.byteLength);
      controller.enqueue(chunk);
    },
  });
}

function trackStreamCompletion(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let markDone: (() => void) | undefined;
  const measurement = new Promise<void>((resolve) => {
    markDone = resolve;
  });
  trackPendingMeasurement((signal) =>
    Promise.race([
      measurement,
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]),
  );
  const done = (): void => {
    markDone?.();
    markDone = undefined;
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          done();
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      } catch (error) {
        done();
        controller.error(error);
      }
    },
    async cancel(reason) {
      done();
      await reader.cancel(reason);
    },
  });
}

function rebuildResponse(body: BodyInit, original: Response): Response {
  const rebuilt = new Response(body, {
    status: original.status,
    statusText: original.statusText,
    headers: original.headers,
  });
  try {
    Object.defineProperty(rebuilt, "url", { value: original.url, configurable: true });
    Object.defineProperty(rebuilt, "redirected", {
      value: original.redirected,
      configurable: true,
    });
  } catch {
    // Best-effort metadata preservation; body/status/headers already match.
  }
  return rebuilt;
}

function canCaptureRaw(response: Response, method: string): boolean {
  if (method.toUpperCase() === "HEAD") return false;
  if (response.status === 204 || response.status === 304 || response.body === null) return false;
  const encodings = encodingsFor(response.headers.get("content-encoding"));
  return encodings !== null && encodings.length > 0;
}

function captureRawResponse(
  meta: RequestMeta,
  body: ReadableStream<Uint8Array>,
  response: Response,
): Response {
  const encodings = encodingsFor(response.headers.get("content-encoding")) ?? [];
  let stream = rawCountingStream(meta, body);
  for (let index = encodings.length - 1; index >= 0; index -= 1) {
    const encoding = encodings[index];
    if (encoding === undefined) continue;
    const format = decompressionFormat(encoding);
    if (format === null) continue;
    stream = stream.pipeThrough(createDecompressionStream(format));
  }
  stream = stream.pipeThrough(decodedCountingStream(meta));
  return rebuildResponse(trackStreamCompletion(stream), response);
}

type BunFetchInit = RequestInit & { readonly decompress?: boolean };

function rawCaptureInit(init: RequestInit | undefined): RequestInit {
  const base: BunFetchInit = init === undefined ? {} : init;
  const withOption: BunFetchInit = { ...base, decompress: false };
  return withOption;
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
  recordRequest(meta);
  // Sample raw capture once per request: fetch options and response handling
  // must agree even if the setting is toggled while the request is in flight.
  const rawCapture = rawCaptureEnabled;
  const response = await fetchImpl(input, rawCapture ? rawCaptureInit(init) : init);
  if (rawCapture && canCaptureRaw(response, meta.method) && response.body !== null) {
    return captureRawResponse(meta, response.body, response);
  }
  trackResponseBody(meta, response);
  return response;
}

/**
 * The counting fetch, typed as `typeof fetch` (Bun's fetch carries a
 * `preconnect` member the Connection config type requires — delegate it to
 * the underlying fetch so connection warming still works).
 */
const meteredFetch: typeof fetch = Object.assign(meteredFetchImpl, {
  preconnect: (url: string | URL, options?: Parameters<typeof fetch.preconnect>[1]) => {
    underlyingFetch().preconnect(url, options);
  },
});

/**
 * Combine abort signals into one that aborts when ANY source aborts
 * (preserving the first abort reason). A manual controller is used instead
 * of `AbortSignal.any` so the behaviour is identical on runtimes without
 * it. Listeners live only for the (short-lived) request they were created
 * for.
 */
export function combineAbortSignals(
  signals: ReadonlyArray<AbortSignal | undefined | null>,
): AbortSignal {
  const present: AbortSignal[] = [];
  for (const signal of signals) {
    if (signal !== undefined && signal !== null) present.push(signal);
  }
  // No source signal: a never-aborting signal is fetch-equivalent to no
  // signal, and keeps RequestInit's exact-optional `signal` definite.
  if (present.length === 0) return new AbortController().signal;
  const only = present[0];
  if (only !== undefined && present.length === 1) return only;
  const controller = new AbortController();
  for (const signal of present) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * A metered fetch bound to one RPC attempt's signal (#623): every request
 * issued through it — including SDK-internal reads on a Connection built
 * with it — carries a signal that aborts when the attempt is interrupted
 * (timeout), combined with any caller-supplied signal. Metering is
 * unchanged: the request still flows through {@link meteredFetch}.
 */
export function meteredFetchWithSignal(signal: AbortSignal): typeof fetch {
  const attemptFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const requestSignal = input instanceof Request ? input.signal : undefined;
    const combined = combineAbortSignals([signal, requestSignal, init?.signal]);
    return meteredFetch(input, { ...init, signal: combined });
  };
  return Object.assign(attemptFetch, {
    preconnect: (url: string | URL, options?: Parameters<typeof fetch.preconnect>[1]) => {
      meteredFetch.preconnect(url, options);
    },
  });
}

/** Enable/disable counting (adapter injection checks this via meteredFetch). */
export function setWireMeterEnabled(enabled: boolean): void {
  meterEnabled = enabled;
}

/**
 * Opt-in raw response capture for true wire bytes when providers omit
 * `Content-Length` (HTTP/2). Runs fetch with `decompress: false`, counts raw
 * bytes as wire bytes, decompresses locally, and returns an equivalent
 * decoded Response to callers.
 */
export function setWireMeterRawCaptureEnabled(enabled: boolean): void {
  rawCaptureEnabled = enabled;
}

/** Record cached responses that avoided an HTTP call (per host / RPC method). */
export function recordWireCacheHit(host: string, rpcMethod: string | null = null): void {
  const bucket = bucketHost(host);
  ensureStats(hostCounters, bucket).cacheHits += 1;
  const method = rpcMethod === null ? null : normalizeRpcMethod(rpcMethod);
  if (method !== null) {
    ensureStats(rpcMethodCounters, rpcMethodKey(bucket, method)).cacheHits += 1;
  }
}

function normalizeWsDirection(direction: WireWebSocketDirection): "sent" | "received" {
  return direction === "sent" || direction === "out" ? "sent" : "received";
}

function normalizeByteCount(bytes: number): number {
  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
}

/**
 * Meter WebSocket confirmation/subscription traffic alongside HTTP. Loopback
 * hosts bucket under `local` and stay out of external totals.
 */
export function recordWebSocketBytes(
  host: string,
  direction: WireWebSocketDirection,
  bytes: number,
): void {
  const safeBytes = normalizeByteCount(bytes);
  if (safeBytes === 0) return;
  const bucket = bucketHost(host);
  const key = `${bucket}|WS|ws`;
  const entry = ensureStats(keyCounters, key);
  const hostEntry = ensureStats(hostCounters, bucket);
  if (normalizeWsDirection(direction) === "sent") {
    entry.wsSentBytes += safeBytes;
    hostEntry.wsSentBytes += safeBytes;
  } else {
    entry.wsReceivedBytes += safeBytes;
    hostEntry.wsReceivedBytes += safeBytes;
  }
}

/** Number of response drains still being tracked (test/ops observability). */
export function pendingResponseMeasurementCount(): number {
  return pendingResponseMeasurements.size;
}

/** Wait briefly for streamed response counts before a cycle snapshot. */
export async function settleWireMeterResponses(maxWaitMs = 500): Promise<void> {
  const pending = [...pendingResponseMeasurements];
  if (pending.length === 0) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(pending.map((measurement) => measurement.promise)).then(() => undefined),
    new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, maxWaitMs);
    }),
  ]);
  if (timeout !== undefined) clearTimeout(timeout);
  // A timed-out measurement is best-effort: ABORT its clone drain so the
  // reservation is released by the drain itself. Dropping the entry without
  // stopping the drain would let repeated slow responses exceed the cap.
  for (const measurement of pending) measurement.abort();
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

function finalizeHostStats(raw: MutableWireStats): WireHostStats {
  const wireBytes =
    raw.requestWireBytes + raw.responseWireBytes + raw.wsSentBytes + raw.wsReceivedBytes;
  return {
    count: raw.count,
    requestBodyBytes: raw.requestBodyBytes,
    requestWireBytes: raw.requestWireBytes,
    responseWireBytes: raw.responseWireBytes,
    decodedResponseBytes: raw.decodedResponseBytes,
    cacheHits: raw.cacheHits,
    wsSentBytes: raw.wsSentBytes,
    wsReceivedBytes: raw.wsReceivedBytes,
    reqBytes: raw.requestWireBytes,
    respBytes: raw.decodedResponseBytes,
    decodedBytes: raw.decodedResponseBytes,
    wireBytes,
    totalBytes: wireBytes,
  };
}

function finalizeMethodStats(
  host: string,
  rpcMethod: string | null,
  raw: MutableWireStats,
): WireMethodStats {
  return {
    host,
    rpcMethod,
    calls: raw.count,
    requestBodyBytes: raw.requestBodyBytes,
    requestWireBytes: raw.requestWireBytes,
    responseWireBytes: raw.responseWireBytes,
    decodedResponseBytes: raw.decodedResponseBytes,
    cacheHits: raw.cacheHits,
    wsSentBytes: raw.wsSentBytes,
    wsReceivedBytes: raw.wsReceivedBytes,
    credits: raw.credits,
  };
}

function mergeStatsInto(target: MutableWireStats, source: MutableWireStats): void {
  target.count += source.count;
  target.requestBodyBytes += source.requestBodyBytes;
  target.requestWireBytes += source.requestWireBytes;
  target.responseWireBytes += source.responseWireBytes;
  target.decodedResponseBytes += source.decodedResponseBytes;
  target.cacheHits += source.cacheHits;
  target.wsSentBytes += source.wsSentBytes;
  target.wsReceivedBytes += source.wsReceivedBytes;
  target.credits += source.credits;
}

function hostKeyParts(key: string) {
  const separator = key.lastIndexOf("|");
  if (separator < 0) return { host: key, rpcMethod: "" };
  return { host: key.slice(0, separator), rpcMethod: key.slice(separator + 1) };
}

function buildRpcMethodBreakdown() {
  const byRpcMethod: Record<string, WireMethodStats> = {};
  for (const key of [...rpcMethodCounters.keys()].sort()) {
    if (key.startsWith("local|")) continue;
    const stats = rpcMethodCounters.get(key);
    if (stats === undefined) continue;
    const parts = hostKeyParts(key);
    byRpcMethod[key] = finalizeMethodStats(parts.host, parts.rpcMethod, stats);
  }
  return byRpcMethod;
}

function buildByHostBreakdown() {
  const byHost: Record<string, WireMethodStats> = {};
  for (const host of [...hostCounters.keys()].sort()) {
    if (host === "local") continue;
    const stats = hostCounters.get(host);
    if (stats === undefined) continue;
    byHost[host] = finalizeMethodStats(host, null, stats);
  }
  return byHost;
}

function buildByKeyBreakdown() {
  const byKey: Record<string, WireHostStats> = {};
  for (const key of [...keyCounters.keys()].sort()) {
    if (key.startsWith("local|")) continue;
    const stats = keyCounters.get(key);
    if (stats === undefined) continue;
    byKey[key] = finalizeHostStats(stats);
  }
  return byKey;
}

function drainTotals() {
  const external = emptyStats();
  const local = emptyStats();
  for (const [host, stats] of hostCounters) {
    mergeStatsInto(host === "local" ? local : external, stats);
  }
  return { external, local };
}

/** Drain counters into a sorted snapshot and zero them (per-cycle emission). */
export function snapshotAndResetWireBytes(): WireBytesSnapshot {
  const byHost = buildByHostBreakdown();
  const byRpcMethod = buildRpcMethodBreakdown();
  const byKey = buildByKeyBreakdown();
  const { external, local } = drainTotals();
  keyCounters.clear();
  hostCounters.clear();
  rpcMethodCounters.clear();
  return {
    totals: finalizeHostStats(external),
    byKey,
    byHost,
    byRpcMethod,
    wireCredits: external.credits,
    local: finalizeHostStats(local),
  };
}
