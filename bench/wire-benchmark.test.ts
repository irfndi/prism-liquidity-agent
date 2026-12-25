/**
 * BR18 full-cycle wire benchmark baseline (deterministic, offline).
 *
 * Fixtures model the two production profiles at 60 s scan cadence:
 *   - paper-rotation: 65 active pools (5 held paper pools for detail reads)
 *   - live-bidask: 90 active pools, 10 live positions, 15 wallet ATAs
 * across a 30-cycle window (3 universe refreshes @10 cycles, 15 bin-window
 * refreshes @2-cycle TTL, 1 token-risk refresh @30-cycle TTL) so every
 * periodic cache/TTL schedule is amortized exactly over the window.
 *
 * Payload sizes and compression ratios were measured against the live
 * providers on 2026-12-18 (Bun fetch `decompress: false` + br/gzip):
 *   - Meteora Data API `/pools?page=1&page_size=195` (br):
 *       decoded 378,874 B / br 97,524 B (ratio 0.2574, ≈1,943 B/row)
 *     `/pools/:id` (br): decoded 2,015 B / br 1,083 B (0.5375)
 *     (HTTP/2 omits Content-Length — raw capture is needed for true bytes)
 *   - Solana RPC mainnet: large responses gzip (getTokenAccountsByOwner:
 *       decoded 7,465 B / gzip 2,072 B, ratio 0.2776); small responses model
 *       raw/uncompressed (<=1 KiB: getSlot/getBalance/lbPair slices)
 *   - GoPlus token_security (br): decoded 7,854 B / br 2,812 B (0.3580)
 *   - Jupiter tokens search (br): decoded 2,413 B / br 1,242 B (0.5147);
 *       price/v3 published identity (no content-encoding; 439 B / 2 mints)
 *   - GeckoTerminal pool (br): decoded 1,762 B / br 772 B (0.4381)
 *     GeckoTerminal ohlcv day (br): decoded 3,506 B / br 1,575 B (0.4492)
 *
 * The printed tables are the before/after baseline reference for follow-up
 * BR PRs targeting >=50% wire reduction.
 */
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES,
  meteredFetchWithSignal,
  recordWireCacheHit,
  settleWireMeterResponses,
  setWireMeterEnabled,
  setWireMeterRawCaptureEnabled,
  snapshotAndResetWireBytes,
  type WireBytesSnapshot,
  type WireHostStats,
  type WireMethodStats,
} from "../engine/wire-meter.js";

const meteredFetch = meteredFetchWithSignal(new AbortController().signal);
import { POSITION_SHARES_SLICE, POSITION_TAIL_SLICE } from "../engine/position-layout.js";
import { SPL_TOKEN_ACCOUNT_HEADER_SLICE } from "../engine/wallet-account-layout.js";

const CYCLES_PER_DAY = 1_440;
const SIM_CYCLES = 30;
const TOKEN_RISK_TTL_CYCLES = 30;
const UNIVERSE_REFRESH_CYCLES = 10;
const BINS_WINDOW_REFETCH_CYCLES = 2;
const GECKO_POOL_STRIDE = 20;
// BR14/R7 (#491): derived universe page size floors at 100 rows/page for both
// modeled profiles (top-K 40/60, 7/9 page requests).
const OPTIMIZED_UNIVERSE_PAGE_SIZE = 100;
// BR31: live Data API probe (2026-12-22) of the default 7-page market refresh
// returned 201 rows / 106,710 br bytes with only the TVL filter, and 90 rows /
// 52,313 br bytes after the market-gate fee/turnover bounds were pushed into
// filter_by (51.0% wire reduction). Model that row ratio on every fixture page.
const OPTIMIZED_UNIVERSE_FILTER_ROW_RATIO = 90 / 201;
const OPTIMIZED_UNIVERSE_SERVER_BOUNDS =
  "is_blacklisted=false && tvl>=250000 && fee_tvl_ratio_24h>=0.0678082192 && " +
  "volume_tvl_ratio_24h>=1.98 && volume_tvl_ratio_24h<=5050";
// BR20: positionless pools rejected pre-RPC by fresh measured Data API stats
// (deterministic blacklist/TVL-floor rejects) — ~14% of the pool universe.
const PRE_RPC_REJECT_MOD = 7;
// Production getGeckoPoolStats caches successful pool stats for 300 s
// (engine/gecko-terminal-service.ts GECKO_STATS_CACHE_TTL_MS) = 5 cycles at
// the 60 s scan cadence modeled here.
const GECKO_STATS_CACHE_TTL_CYCLES = 5;

const LEGACY_TOKEN_PROGRAM = TOKEN_PROGRAM_ID.toBase58();
const TOKEN_2022_PROGRAM = TOKEN_2022_PROGRAM_ID.toBase58();
const RPC_HOST = "rpc.example.com";
const DATAPI_HOST = "dlmm.datapi.meteora.ag";
const JUPITER_HOST = "api.jup.ag";
const GOPLUS_HOST = "api.gopluslabs.io";
const GECKO_HOST = "api.geckoterminal.com";

/** Live provider measurements (2026-12-18 probes, see file header). */
const MEASURED = {
  datapiPageRows: 195,
  datapiPageDecoded: 378_874,
  datapiPageWire: 97_524,
  datapiDetailDecoded: 2_015,
  datapiDetailWire: 1_083,
  rpcLargeGzipRatio: 2_072 / 7_465,
  rpcSmallMaxDecoded: 1_024,
  goPlusDecodedPerMint: 7_854,
  goPlusBrRatio: 2_812 / 7_854,
  jupiterSearchDecodedPerMint: 2_413,
  jupiterSearchBrRatio: 1_242 / 2_413,
  jupiterPriceDecodedPerTwoMints: 439,
  geckoPoolDecoded: 1_762,
  geckoPoolBrRatio: 772 / 1_762,
  geckoOhlcvDecoded: 3_506,
  geckoOhlcvBrRatio: 1_575 / 3_506,
  positionWirePerCycle: {
    accountDecoded: 8_000,
    binArraysDecoded: 31_940,
    slotDecoded: 60,
  },
  wallet: {
    legacyAtasDecoded: 4_200,
    token2022AtasDecoded: 1_050,
    mintDecimalsDecoded: 2_000,
    nativeBalanceDecoded: 80,
  },
} as const;

type ProfileFixture = {
  readonly name: "paper-rotation" | "live-bidask";
  readonly pools: number;
  readonly detailPools: number;
  readonly livePositions: number;
  readonly atas: number;
  readonly universePageCount: number;
  readonly pageSize: number;
};

const PROFILES: ReadonlyArray<ProfileFixture> = [
  {
    name: "paper-rotation",
    pools: 65,
    detailPools: 5,
    livePositions: 0,
    atas: 0,
    universePageCount: 7,
    pageSize: 195,
  },
  {
    name: "live-bidask",
    pools: 90,
    detailPools: 10,
    livePositions: 10,
    atas: 15,
    universePageCount: 9,
    pageSize: 270,
  },
];

type ResponseSpec = {
  readonly encoding: "br" | "gzip" | null;
  readonly decodedBytes: number;
  readonly wireBytes: number;
};

type ExpectedHost = {
  calls: number;
  requestBodyBytes: number;
  decodedResponseBytes: number;
  responseWireBytes: number;
  cacheHits: number;
};

type ExpectedRpcMethod = {
  readonly host: string;
  readonly rpcMethod: string;
  calls: number;
  requestBodyBytes: number;
  decodedResponseBytes: number;
  responseWireBytes: number;
  cacheHits: number;
};

type ExpectedAccounting = {
  readonly byHost: Map<string, ExpectedHost>;
  readonly byRpcMethod: Map<string, ExpectedRpcMethod>;
};

function emptyExpectedHost(): ExpectedHost {
  return {
    calls: 0,
    requestBodyBytes: 0,
    decodedResponseBytes: 0,
    responseWireBytes: 0,
    cacheHits: 0,
  };
}

function brSpec(decodedBytes: number, ratio: number): ResponseSpec {
  return {
    encoding: "br",
    decodedBytes,
    wireBytes: Math.max(1, Math.round(decodedBytes * ratio)),
  };
}

function gzipSpec(decodedBytes: number, ratio: number): ResponseSpec {
  return {
    encoding: "gzip",
    decodedBytes,
    wireBytes: Math.max(1, Math.round(decodedBytes * ratio)),
  };
}

function rawSpec(decodedBytes: number): ResponseSpec {
  return { encoding: null, decodedBytes, wireBytes: decodedBytes };
}

function rpcSpec(decodedBytes: number): ResponseSpec {
  return decodedBytes > MEASURED.rpcSmallMaxDecoded
    ? gzipSpec(decodedBytes, MEASURED.rpcLargeGzipRatio)
    : rawSpec(decodedBytes);
}

function universePageSpec(pageSize: number): ResponseSpec {
  return {
    encoding: "br",
    decodedBytes: Math.round((MEASURED.datapiPageDecoded / MEASURED.datapiPageRows) * pageSize),
    wireBytes: Math.round((MEASURED.datapiPageWire / MEASURED.datapiPageRows) * pageSize),
  };
}

function addressFor(prefix: string, index: number): string {
  const suffix = "11111111111111111111111111111111111111111111111111";
  return `${prefix}${String(index).padStart(4, "0")}${suffix}`.slice(0, 44);
}

function poolAddress(index: number): string {
  return addressFor("Pool", index);
}

function mintAddress(index: number): string {
  return addressFor("Mint", index);
}

function positionAddress(index: number): string {
  return addressFor("Posi", index);
}

function mintPair(poolIndex: number): readonly [string, string] {
  return [mintAddress(poolIndex * 2), mintAddress(poolIndex * 2 + 1)];
}

function rpcBody(id: string, method: string, params: ReadonlyArray<unknown>): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, params });
}

function countMints(value: string | null): number {
  if (value === null || value === "") return 0;
  return value.split(",").length;
}

function accountInfoSpec(id: string): ResponseSpec {
  if (id === "active-slot") return rawSpec(900);
  if (id === "bin-window") return rpcSpec(3_400);
  if (id === "position-account") return rpcSpec(MEASURED.positionWirePerCycle.accountDecoded);
  // BR19/21: cached bin price removes the per-cycle 144 B active slot read;
  // only a cold pool pays it once. Model the 144 B slot slice response.
  if (id === "active-slot-slice") return rawSpec(420);
  // BR29: two tiny position-mark slices (1,192 B shares head + 8 B tail)
  // instead of the 7,920 B full slice. Modeled conservatively as two
  // separate getAccountInfo calls; production sends them in one JSON-RPC
  // batch so real request bytes are lower still.
  if (id === "position-mark-shares") {
    return rpcSpec(Math.round((POSITION_SHARES_SLICE.length * 4) / 3) + 260);
  }
  if (id === "position-mark-tail") {
    return rpcSpec(Math.round((POSITION_TAIL_SLICE.length * 4) / 3) + 260);
  }
  return rawSpec(620);
}

function multipleAccountsSpec(id: string): ResponseSpec {
  if (id === "bin-arrays") return rpcSpec(MEASURED.positionWirePerCycle.binArraysDecoded);
  if (id === "mint-decimals") return rpcSpec(MEASURED.wallet.mintDecimalsDecoded);
  // BR19/21: one batched getMultipleAccounts for the scan set's 6 B slices.
  // Response per account ≈ base64(6 B) + account metadata (~170 B).
  if (id.startsWith("active-slices:")) {
    const count = Number(id.slice("active-slices:".length));
    return rpcSpec(120 + Math.max(1, count) * 170);
  }
  if (id.startsWith("mint-authorities:")) {
    const count = Number(id.slice("mint-authorities:".length));
    return rpcSpec(120 + Math.max(1, count) * 220);
  }
  return rpcSpec(1_200);
}

function tokenAccountsSpec(id: string): ResponseSpec {
  if (id === "ata-legacy") return rpcSpec(MEASURED.wallet.legacyAtasDecoded);
  if (id === "ata-2022") return rpcSpec(MEASURED.wallet.token2022AtasDecoded);
  // BR25a: 72-byte header slice (base64 96 B + metadata ~180 B/account).
  if (id === "ata-legacy-slice") return rpcSpec(3_000);
  if (id === "ata-2022-slice") return rawSpec(450);
  return rpcSpec(800);
}

function rpcSpecFor(method: string, id: string): ResponseSpec {
  if (method === "getAccountInfo") return accountInfoSpec(id);
  if (method === "getMultipleAccounts") return multipleAccountsSpec(id);
  if (method === "getTokenAccountsByOwner") return tokenAccountsSpec(id);
  if (method === "getSlot") return rawSpec(MEASURED.positionWirePerCycle.slotDecoded);
  if (method === "getBalance") return rawSpec(MEASURED.wallet.nativeBalanceDecoded);
  return rawSpec(120);
}

function geckoSpecFor(pathname: string): ResponseSpec {
  if (pathname.includes("/ohlcv/")) {
    return brSpec(MEASURED.geckoOhlcvDecoded, MEASURED.geckoOhlcvBrRatio);
  }
  return brSpec(MEASURED.geckoPoolDecoded, MEASURED.geckoPoolBrRatio);
}

function jupiterSpecFor(pathname: string, searchParams: URLSearchParams): ResponseSpec {
  if (pathname === "/price/v3") {
    const mints = countMints(searchParams.get("ids"));
    return rawSpec(Math.round((MEASURED.jupiterPriceDecodedPerTwoMints / 2) * Math.max(mints, 1)));
  }
  const mints = countMints(searchParams.get("query"));
  const decoded = Math.max(mints, 1) * MEASURED.jupiterSearchDecodedPerMint;
  return brSpec(decoded, MEASURED.jupiterSearchBrRatio);
}

function goPlusSpecFor(searchParams: URLSearchParams): ResponseSpec {
  const mints = countMints(searchParams.get("contract_addresses"));
  const decoded = Math.max(mints, 1) * MEASURED.goPlusDecodedPerMint;
  return brSpec(decoded, MEASURED.goPlusBrRatio);
}

function rpcInfo(bodyText: string) {
  try {
    // SAFETY: the fixture stub parses only the JSON-RPC request bodies built
    // by this benchmark's own simulator.
    const parsed = JSON.parse(bodyText) as { readonly method?: unknown; readonly id?: unknown };
    const method =
      Object.prototype.toString.call(parsed.method) === "[object String]"
        ? String(parsed.method)
        : "";
    const id =
      Object.prototype.toString.call(parsed.id) === "[object String]" ? String(parsed.id) : "";
    return { method, id };
  } catch {
    return { method: "", id: "" };
  }
}

function datapiResponseSpec(url: URL): ResponseSpec {
  if (url.pathname !== "/pools") {
    return brSpec(
      MEASURED.datapiDetailDecoded,
      MEASURED.datapiDetailWire / MEASURED.datapiDetailDecoded,
    );
  }
  // BR28: `filter_by=pool_address=[a,b,...]` batch detail request returns
  // one list-schema row per requested pool, not a full page.
  const filter = url.searchParams.get("filter_by") ?? "";
  const batchMatch = /pool_address=\[([^\]]*)\]/.exec(filter);
  if (batchMatch !== null) {
    const rows = batchMatch[1]!.split(",").filter((entry) => entry.length > 0).length;
    return universePageSpec(Math.max(rows, 1));
  }
  const rawPageSize = Number(url.searchParams.get("page_size"));
  const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? rawPageSize : 195;
  // BR31: market-gate fee/turnover server bounds shrink returned rows.
  const rows = filter.includes("fee_tvl_ratio_24h>=")
    ? Math.max(1, Math.round(pageSize * OPTIMIZED_UNIVERSE_FILTER_ROW_RATIO))
    : pageSize;
  return universePageSpec(rows);
}

function responseSpecFor(url: URL, method: string, bodyText: string): ResponseSpec {
  if (url.hostname === DATAPI_HOST) {
    return datapiResponseSpec(url);
  }
  if (url.hostname === JUPITER_HOST) {
    return jupiterSpecFor(url.pathname, url.searchParams);
  }
  if (url.hostname === GOPLUS_HOST) {
    return goPlusSpecFor(url.searchParams);
  }
  if (url.hostname === GECKO_HOST) {
    return geckoSpecFor(url.pathname);
  }
  if (url.hostname === RPC_HOST) {
    const info = rpcInfo(bodyText);
    return rpcSpecFor(info.method === "" ? method : info.method, info.id);
  }
  return rawSpec(64);
}

function responseHeaders(spec: ResponseSpec): Headers {
  const headers = new Headers({
    "content-type": "application/json",
    "content-length": String(spec.wireBytes),
  });
  if (spec.encoding !== null) headers.set("content-encoding", spec.encoding);
  return headers;
}

function bodyCache(): (bytes: number) => string {
  const cache = new Map<number, string>();
  return (bytes: number): string => {
    const cached = cache.get(bytes);
    if (cached !== undefined) return cached;
    const body = "x".repeat(bytes);
    cache.set(bytes, body);
    return body;
  };
}

function expectedHost(target: ExpectedAccounting, host: string): ExpectedHost {
  const existing = target.byHost.get(host);
  if (existing !== undefined) return existing;
  const created = emptyExpectedHost();
  target.byHost.set(host, created);
  return created;
}

function expectedRpcMethod(target: ExpectedAccounting, method: string): ExpectedRpcMethod {
  const key = `${RPC_HOST}|${method}`;
  const existing = target.byRpcMethod.get(key);
  if (existing !== undefined) return existing;
  const created: ExpectedRpcMethod = {
    host: RPC_HOST,
    rpcMethod: method,
    calls: 0,
    requestBodyBytes: 0,
    decodedResponseBytes: 0,
    responseWireBytes: 0,
    cacheHits: 0,
  };
  target.byRpcMethod.set(key, created);
  return created;
}

function recordExpectedRequest(
  target: ExpectedAccounting,
  host: string,
  rpcMethod: string | null,
  bodyBytes: number,
): void {
  const hostEntry = expectedHost(target, host);
  hostEntry.calls += 1;
  hostEntry.requestBodyBytes += bodyBytes;
  if (rpcMethod !== null) {
    const methodEntry = expectedRpcMethod(target, rpcMethod);
    methodEntry.calls += 1;
    methodEntry.requestBodyBytes += bodyBytes;
  }
}

function recordExpectedResponse(
  target: ExpectedAccounting,
  host: string,
  rpcMethod: string | null,
  spec: ResponseSpec,
): void {
  const hostEntry = expectedHost(target, host);
  hostEntry.decodedResponseBytes += spec.decodedBytes;
  hostEntry.responseWireBytes += spec.wireBytes;
  if (rpcMethod !== null) {
    const methodEntry = expectedRpcMethod(target, rpcMethod);
    methodEntry.decodedResponseBytes += spec.decodedBytes;
    methodEntry.responseWireBytes += spec.wireBytes;
  }
}

async function requestBodyDetails(init: RequestInit | undefined): Promise<{
  readonly bytes: number;
  readonly text: string;
}> {
  if (init?.body === undefined || init.body === null) return { bytes: 0, text: "" };
  const buffer = await new Response(init.body).arrayBuffer();
  return {
    bytes: buffer.byteLength,
    text: new TextDecoder().decode(buffer),
  };
}

function makeStubFetch(
  target: ExpectedAccounting,
  bodyFor: (bytes: number) => string,
): ReturnType<typeof vi.fn> {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const urlText =
      input instanceof URL ? input.href : input instanceof Request ? input.url : input;
    const url = new URL(urlText);
    const method = init?.method ?? "GET";
    const body = await requestBodyDetails(init);
    const spec = responseSpecFor(url, method, body.text);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      const rpc = url.hostname === RPC_HOST;
      const rpcMethod = rpc ? rpcInfo(body.text).method : null;
      const normalizedMethod = rpcMethod === "" ? null : rpcMethod;
      recordExpectedRequest(target, url.hostname, normalizedMethod, body.bytes);
      recordExpectedResponse(target, url.hostname, normalizedMethod, spec);
    }
    return new Response(bodyFor(spec.decodedBytes), {
      status: 200,
      headers: responseHeaders(spec),
    });
  });
}

function universeUrls(
  profile: ProfileFixture,
  pageSize = profile.pageSize,
  serverBounds = false,
): string[] {
  const pagesPerAxis = (profile.universePageCount - 1) / 2;
  const filter = serverBounds ? OPTIMIZED_UNIVERSE_SERVER_BOUNDS : "is_blacklisted=false";
  const urls: string[] = [];
  const encodedFilter = encodeURIComponent(filter);
  for (const sort of ["tvl", "fee"]) {
    for (let page = 1; page <= pagesPerAxis; page += 1) {
      urls.push(
        `https://${DATAPI_HOST}/pools?page=${page}&page_size=${pageSize}` +
          `&filter_by=${encodedFilter}&sort_by=${sort}:desc`,
      );
    }
  }
  urls.push(
    `https://${DATAPI_HOST}/pools?page=1&page_size=${pageSize}` +
      `&filter_by=${encodedFilter}&sort_by=created:desc`,
  );
  return urls;
}

async function meteredCacheHit(
  target: ExpectedAccounting,
  host: string,
  rpcMethod: string | null = null,
): Promise<void> {
  recordWireCacheHit(host, rpcMethod);
  const hostEntry = expectedHost(target, host);
  hostEntry.cacheHits += 1;
  if (rpcMethod !== null) {
    const methodEntry = expectedRpcMethod(target, rpcMethod);
    methodEntry.cacheHits += 1;
  }
}

async function simulatePoolRpc(
  target: ExpectedAccounting,
  poolIndex: number,
  cycle: number,
): Promise<void> {
  const pool = poolAddress(poolIndex);
  const activeSlice = rpcBody("lbpair-slice", "getAccountInfo", [
    pool,
    { encoding: "base64", dataSlice: { offset: 76, length: 6 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: activeSlice });

  const activeSlot = rpcBody("active-slot", "getAccountInfo", [
    pool,
    { encoding: "base64", dataSlice: { offset: 56, length: 60 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: activeSlot });

  if (cycle % BINS_WINDOW_REFETCH_CYCLES !== 0) {
    await meteredCacheHit(target, RPC_HOST, "getAccountInfo");
    return;
  }
  const windowBody = rpcBody("bin-window", "getAccountInfo", [
    poolAddress(poolIndex + 10_000),
    { encoding: "base64", dataSlice: { offset: 56, length: 41 * 144 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: windowBody });
  const verifyBody = rpcBody("lbpair-slice", "getAccountInfo", [
    pool,
    { encoding: "base64", dataSlice: { offset: 76, length: 6 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: verifyBody });
}

async function simulateLivePositionRpc(positionIndex: number): Promise<void> {
  const position = positionAddress(positionIndex);
  const accountBody = rpcBody("position-account", "getAccountInfo", [
    position,
    { encoding: "base64" },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: accountBody });

  const arraysBody = rpcBody("bin-arrays", "getMultipleAccounts", [
    [
      poolAddress(positionIndex),
      poolAddress(positionIndex + 100),
      poolAddress(positionIndex + 200),
    ],
    { encoding: "base64" },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: arraysBody });

  const slotBody = rpcBody("slot", "getSlot", []);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: slotBody });
}

async function simulateWalletReads(profile: ProfileFixture, cycle: number): Promise<void> {
  const wallet = addressFor("Wall", 1);
  const legacyBody = rpcBody("ata-legacy", "getTokenAccountsByOwner", [
    wallet,
    { programId: LEGACY_TOKEN_PROGRAM },
    { encoding: "base64" },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: legacyBody });

  const token2022Body = rpcBody("ata-2022", "getTokenAccountsByOwner", [
    wallet,
    { programId: TOKEN_2022_PROGRAM },
    { encoding: "base64" },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: token2022Body });

  const balanceBody = rpcBody("balance", "getBalance", [wallet]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: balanceBody });

  const ataMints = Array.from({ length: profile.atas }, (_, index) => mintAddress(index));
  const walletPriceUrl =
    `https://${JUPITER_HOST}/price/v3?ids=` + encodeURIComponent(ataMints.join(","));
  await meteredFetch(walletPriceUrl);

  if (cycle !== 0) return;
  const decimalsBody = rpcBody("mint-decimals", "getMultipleAccounts", [
    ataMints,
    { encoding: "base64", dataSlice: { offset: 44, length: 1 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: decimalsBody });
}

async function simulateTokenRiskRefresh(profile: ProfileFixture): Promise<void> {
  const mints: string[] = [];
  for (let poolIndex = 0; poolIndex < profile.pools; poolIndex += 1) {
    const [x, y] = mintPair(poolIndex);
    mints.push(x, y);
  }
  for (let start = 0; start < mints.length; start += 100) {
    const chunk = mints.slice(start, start + 100);
    const joined = encodeURIComponent(chunk.join(","));
    await meteredFetch(`https://${JUPITER_HOST}/tokens/v2/search?query=${joined}`);
    await meteredFetch(
      `https://${GOPLUS_HOST}/api/v1/solana/token_security?contract_addresses=${joined}`,
    );
  }
}

async function simulatePoolCycle(
  target: ExpectedAccounting,
  profile: ProfileFixture,
  poolIndex: number,
  cycle: number,
): Promise<void> {
  await simulatePoolRpc(target, poolIndex, cycle);
  if (poolIndex < profile.detailPools) {
    await meteredFetch(`https://${DATAPI_HOST}/pools/${poolAddress(poolIndex)}`);
  } else {
    await meteredCacheHit(target, DATAPI_HOST);
  }
  if (profile.livePositions > 0 && poolIndex < profile.livePositions) {
    await meteredCacheHit(target, JUPITER_HOST);
  } else {
    const [x, y] = mintPair(poolIndex);
    await meteredFetch(
      `https://${JUPITER_HOST}/price/v3?ids=${encodeURIComponent(x)},${encodeURIComponent(y)}`,
    );
  }
  if (cycle === 0 && poolIndex % 12 === 0) {
    await meteredFetch(
      `https://${GECKO_HOST}/api/v2/networks/solana/pools/${poolAddress(poolIndex)}` +
        `/ohlcv/day?aggregate=1&limit=30&currency=token`,
    );
  }
  if (poolIndex % GECKO_POOL_STRIDE === 0) {
    if (cycle % GECKO_STATS_CACHE_TTL_CYCLES === 0) {
      await meteredFetch(
        `https://${GECKO_HOST}/api/v2/networks/solana/pools/${poolAddress(poolIndex)}`,
      );
    } else {
      await meteredCacheHit(target, GECKO_HOST);
    }
  }
}

async function simulateCycle(
  target: ExpectedAccounting,
  profile: ProfileFixture,
  cycle: number,
): Promise<void> {
  if (cycle % UNIVERSE_REFRESH_CYCLES === 0) {
    for (const url of universeUrls(profile)) await meteredFetch(url);
  }
  await meteredFetch("http://127.0.0.1:18793/status");
  for (let poolIndex = 0; poolIndex < profile.pools; poolIndex += 1) {
    await simulatePoolCycle(target, profile, poolIndex, cycle);
  }
  if (profile.livePositions > 0) {
    for (let index = 0; index < profile.livePositions; index += 1) {
      await simulateLivePositionRpc(index);
    }
    await simulateWalletReads(profile, cycle);
  }
  if (cycle % TOKEN_RISK_TTL_CYCLES === 0) {
    await simulateTokenRiskRefresh(profile);
  }
}

// ─── Post-BR19/20/21/22/23/24/25/27/28 optimized pipeline simulation ───────
// Models the actual production RPC/HTTP shapes after the BR stack:
//   • BR19/21: one batched 6 B active-slice getMultipleAccounts per cycle and
//     cached immutable bin prices (cold 144 B active-slot slice only once).
//   • BR20: positionless pools rejected pre-RPC by fresh Data-API stats.
//   • BR22/24/25b: launch-row cache (detail reuse), lazy GoPlus (never called
//     eagerly for clean pools), Gecko trims.
//   • BR29: position marks use 1,192 B shares + 8 B tail slices (batched in
//     production; fixture models two requests conservatively) and reuse the
//     pool's cached ±20 bin window (no full account/arrays/clock).
//   • BR25a: wallet token accounts read as 72 B header slices.
//   • BR27: confirmations are bounded HTTP getSignatureStatuses (no unmetered
//     wss:// handshakes); steady-state scan cycles without transactions have
//     zero confirmation bytes on both sides, so the fixture adds none.
//   • BR28: held/detail pool stats arrive in one `filter_by=pool_address=[…]`
//     list-schema batch per cycle, serving the per-pool cache reads for free.

function isOptimizedPreRpcRejected(profile: ProfileFixture, poolIndex: number): boolean {
  // Held/detail pools are never positionless; reject ~1/7 of the rest.
  if (poolIndex < Math.max(profile.detailPools, profile.livePositions)) return false;
  return poolIndex % PRE_RPC_REJECT_MOD === PRE_RPC_REJECT_MOD - 1;
}

async function simulateOptimizedPrefetch(profile: ProfileFixture): Promise<void> {
  const addresses = Array.from({ length: profile.pools }, (_, index) => poolAddress(index));
  const body = rpcBody(`active-slices:${addresses.length}`, "getMultipleAccounts", [
    addresses,
    { encoding: "base64", dataSlice: { offset: 76, length: 6 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body });
}

async function simulateOptimizedPoolRpc(
  target: ExpectedAccounting,
  poolIndex: number,
  cycle: number,
): Promise<void> {
  const pool = poolAddress(poolIndex);
  // Prefetched 6 B active slice memo serves getPoolState with no RPC. The
  // immutable bin-price cache means only cycle 0 needs the 144 B slot slice.
  if (cycle === 0) {
    const activeSlot = rpcBody("active-slot-slice", "getAccountInfo", [
      poolAddress(poolIndex + 10_000),
      { encoding: "base64", dataSlice: { offset: 56 + 30 * 144, length: 144 } },
    ]);
    await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: activeSlot });
  } else {
    await meteredCacheHit(target, RPC_HOST, "getAccountInfo");
  }
  if (cycle % BINS_WINDOW_REFETCH_CYCLES !== 0) {
    await meteredCacheHit(target, RPC_HOST, "getAccountInfo");
    return;
  }
  const windowBody = rpcBody("bin-window", "getAccountInfo", [
    poolAddress(poolIndex + 10_000),
    { encoding: "base64", dataSlice: { offset: 56, length: 41 * 144 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: windowBody });
  const verifyBody = rpcBody("lp-pair-slice", "getAccountInfo", [
    pool,
    { encoding: "base64", dataSlice: { offset: 76, length: 6 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: verifyBody });
}

async function simulateOptimizedLivePositionRpc(positionIndex: number): Promise<void> {
  const position = positionAddress(positionIndex);
  const sharesBody = rpcBody("position-mark-shares", "getAccountInfo", [
    position,
    {
      encoding: "base64",
      dataSlice: {
        offset: POSITION_SHARES_SLICE.offset,
        length: POSITION_SHARES_SLICE.length,
      },
    },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: sharesBody });
  const tailBody = rpcBody("position-mark-tail", "getAccountInfo", [
    position,
    {
      encoding: "base64",
      dataSlice: { offset: POSITION_TAIL_SLICE.offset, length: POSITION_TAIL_SLICE.length },
    },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: tailBody });
}

async function simulateOptimizedWalletReads(profile: ProfileFixture, cycle: number): Promise<void> {
  const wallet = addressFor("Wall", 1);
  const legacyBody = rpcBody("ata-legacy-slice", "getTokenAccountsByOwner", [
    wallet,
    { programId: LEGACY_TOKEN_PROGRAM },
    { encoding: "base64", dataSlice: { ...SPL_TOKEN_ACCOUNT_HEADER_SLICE } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: legacyBody });

  const token2022Body = rpcBody("ata-2022-slice", "getTokenAccountsByOwner", [
    wallet,
    { programId: TOKEN_2022_PROGRAM },
    { encoding: "base64", dataSlice: { ...SPL_TOKEN_ACCOUNT_HEADER_SLICE } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: token2022Body });

  const balanceBody = rpcBody("balance", "getBalance", [wallet]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: balanceBody });

  const ataMints = Array.from({ length: profile.atas }, (_, index) => mintAddress(index));
  const walletPriceUrl =
    `https://${JUPITER_HOST}/price/v3?ids=` + encodeURIComponent(ataMints.join(","));
  await meteredFetch(walletPriceUrl);

  if (cycle !== 0) return;
  const decimalsBody = rpcBody("mint-decimals", "getMultipleAccounts", [
    ataMints,
    { encoding: "base64", dataSlice: { offset: 44, length: 1 } },
  ]);
  await meteredFetch(`https://${RPC_HOST}/`, { method: "POST", body: decimalsBody });
}

async function simulateOptimizedTokenRiskRefresh(profile: ProfileFixture): Promise<void> {
  // BR24: eager prefetch warms Jupiter only; GoPlus stays lazy on the per-pool
  // adjudication gate (zero bytes on a clean steady-state scan set).
  const mints: string[] = [];
  for (let poolIndex = 0; poolIndex < profile.pools; poolIndex += 1) {
    const [x, y] = mintPair(poolIndex);
    mints.push(x, y);
  }
  for (let start = 0; start < mints.length; start += 100) {
    const chunk = mints.slice(start, start + 100);
    const joined = encodeURIComponent(chunk.join(","));
    await meteredFetch(`https://${JUPITER_HOST}/tokens/v2/search?query=${joined}`);
  }
}

function optimizedDetailBatchUrl(profile: ProfileFixture): string {
  const addresses = Array.from({ length: profile.detailPools }, (_, index) => poolAddress(index));
  return (
    `https://${DATAPI_HOST}/pools?page=1&page_size=100` +
    `&filter_by=pool_address=[${addresses.join(",")}]`
  );
}

async function simulateOptimizedDetailBatch(profile: ProfileFixture): Promise<void> {
  if (profile.detailPools === 0) return;
  // BR28: one batched detail fetch warms the per-pool stats cache for every
  // held/detail pool before the sequential scan loop.
  await meteredFetch(optimizedDetailBatchUrl(profile));
}

async function simulateOptimizedPoolCycle(
  target: ExpectedAccounting,
  profile: ProfileFixture,
  poolIndex: number,
  cycle: number,
): Promise<void> {
  if (isOptimizedPreRpcRejected(profile, poolIndex)) {
    // BR20: fresh Data-API stats arrive from the discovery-row cache and the
    // deterministic rejection returns before getPoolState/getBinArray/prices.
    await meteredCacheHit(target, DATAPI_HOST);
    return;
  }
  await simulateOptimizedPoolRpc(target, poolIndex, cycle);
  // BR28: detail pools were prefetched in one batch above (cache hit here);
  // positionless pools reuse the fresh discovery row.
  await meteredCacheHit(target, DATAPI_HOST);
  if (profile.livePositions > 0 && poolIndex < profile.livePositions) {
    await meteredCacheHit(target, JUPITER_HOST);
  } else {
    const [x, y] = mintPair(poolIndex);
    await meteredFetch(
      `https://${JUPITER_HOST}/price/v3?ids=${encodeURIComponent(x)},${encodeURIComponent(y)}`,
    );
  }
  if (cycle === 0 && poolIndex % 12 === 0) {
    await meteredFetch(
      `https://${GECKO_HOST}/api/v2/networks/solana/pools/${poolAddress(poolIndex)}` +
        `/ohlcv/day?aggregate=1&limit=30&currency=token`,
    );
  }
  if (poolIndex % GECKO_POOL_STRIDE === 0) {
    if (cycle % GECKO_STATS_CACHE_TTL_CYCLES === 0) {
      await meteredFetch(
        `https://${GECKO_HOST}/api/v2/networks/solana/pools/${poolAddress(poolIndex)}`,
      );
    } else {
      await meteredCacheHit(target, GECKO_HOST);
    }
  }
}

async function simulateOptimizedCycle(
  target: ExpectedAccounting,
  profile: ProfileFixture,
  cycle: number,
): Promise<void> {
  if (cycle % UNIVERSE_REFRESH_CYCLES === 0) {
    for (const url of universeUrls(profile, OPTIMIZED_UNIVERSE_PAGE_SIZE, true)) {
      await meteredFetch(url);
    }
  }
  await meteredFetch("http://127.0.0.1:18793/status");
  await simulateOptimizedPrefetch(profile);
  await simulateOptimizedDetailBatch(profile);
  for (let poolIndex = 0; poolIndex < profile.pools; poolIndex += 1) {
    await simulateOptimizedPoolCycle(target, profile, poolIndex, cycle);
  }
  if (profile.livePositions > 0) {
    for (let index = 0; index < profile.livePositions; index += 1) {
      await simulateOptimizedLivePositionRpc(index);
    }
    await simulateOptimizedWalletReads(profile, cycle);
  }
  if (cycle % TOKEN_RISK_TTL_CYCLES === 0) {
    await simulateOptimizedTokenRiskRefresh(profile);
  }
}

function allSnapshotNumbers(snap: WireBytesSnapshot): number[] {
  const hostNumbers = (stats: WireHostStats): number[] => [
    stats.count,
    stats.requestBodyBytes,
    stats.requestWireBytes,
    stats.responseWireBytes,
    stats.decodedResponseBytes,
    stats.cacheHits,
    stats.wsSentBytes,
    stats.wsReceivedBytes,
    stats.reqBytes,
    stats.respBytes,
    stats.decodedBytes,
    stats.wireBytes,
    stats.totalBytes,
  ];
  const methodNumbers = (stats: WireMethodStats): number[] => [
    stats.calls,
    stats.requestBodyBytes,
    stats.requestWireBytes,
    stats.responseWireBytes,
    stats.decodedResponseBytes,
    stats.cacheHits,
    stats.wsSentBytes,
    stats.wsReceivedBytes,
    stats.credits,
  ];
  return [
    ...hostNumbers(snap.totals),
    ...hostNumbers(snap.local),
    ...Object.values(snap.byKey).flatMap(hostNumbers),
    ...Object.values(snap.byHost).flatMap(methodNumbers),
    ...Object.values(snap.byRpcMethod).flatMap(methodNumbers),
    snap.wireCredits,
  ];
}

function assertFiniteNonNegative(snap: WireBytesSnapshot): void {
  for (const value of allSnapshotNumbers(snap)) {
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
  }
}

function sumHostField(
  byHost: Readonly<Record<string, WireMethodStats>>,
  field: keyof Pick<
    WireMethodStats,
    | "calls"
    | "requestBodyBytes"
    | "requestWireBytes"
    | "responseWireBytes"
    | "decodedResponseBytes"
    | "cacheHits"
    | "wsSentBytes"
    | "wsReceivedBytes"
    | "credits"
  >,
): number {
  return Object.values(byHost).reduce((sum, row) => sum + row[field], 0);
}

function assertHostRow(
  actual: WireMethodStats | undefined,
  exp: ExpectedHost,
  label: string,
): void {
  expect(actual, label).toBeDefined();
  if (actual === undefined) return;
  expect(actual.calls).toBe(exp.calls);
  expect(actual.requestBodyBytes).toBe(exp.requestBodyBytes);
  expect(actual.decodedResponseBytes).toBe(exp.decodedResponseBytes);
  expect(actual.responseWireBytes).toBe(exp.responseWireBytes);
  expect(actual.cacheHits).toBe(exp.cacheHits);
  expect(actual.requestWireBytes).toBeGreaterThanOrEqual(
    exp.requestBodyBytes + exp.calls * DEFAULT_HTTP_REQUEST_OVERHEAD_BYTES,
  );
}

function assertRpcRow(
  actual: WireMethodStats | undefined,
  exp: ExpectedRpcMethod,
  label: string,
): void {
  expect(actual, label).toBeDefined();
  if (actual === undefined) return;
  expect(actual.host).toBe(exp.host);
  expect(actual.rpcMethod).toBe(exp.rpcMethod);
  expect(actual.calls).toBe(exp.calls);
  expect(actual.requestBodyBytes).toBe(exp.requestBodyBytes);
  expect(actual.decodedResponseBytes).toBe(exp.decodedResponseBytes);
  expect(actual.responseWireBytes).toBe(exp.responseWireBytes);
  expect(actual.cacheHits).toBe(exp.cacheHits);
  expect(actual.requestWireBytes).toBeGreaterThan(exp.requestBodyBytes);
}

function assertBreakdownMatchesExpected(
  snap: WireBytesSnapshot,
  expected: ExpectedAccounting,
): void {
  expect(Object.keys(snap.byHost).sort()).toEqual([...expected.byHost.keys()].sort());
  for (const [host, exp] of expected.byHost) {
    assertHostRow(snap.byHost[host], exp, `byHost[${host}]`);
  }
  expect(Object.keys(snap.byRpcMethod).sort()).toEqual([...expected.byRpcMethod.keys()].sort());
  for (const [key, exp] of expected.byRpcMethod) {
    assertRpcRow(snap.byRpcMethod[key], exp, `byRpcMethod[${key}]`);
  }
}

function assertTotalsEqualBreakdowns(snap: WireBytesSnapshot): void {
  expect(snap.totals.count).toBe(sumHostField(snap.byHost, "calls"));
  expect(snap.totals.requestBodyBytes).toBe(sumHostField(snap.byHost, "requestBodyBytes"));
  expect(snap.totals.requestWireBytes).toBe(sumHostField(snap.byHost, "requestWireBytes"));
  expect(snap.totals.responseWireBytes).toBe(sumHostField(snap.byHost, "responseWireBytes"));
  expect(snap.totals.decodedResponseBytes).toBe(sumHostField(snap.byHost, "decodedResponseBytes"));
  expect(snap.totals.cacheHits).toBe(sumHostField(snap.byHost, "cacheHits"));
  expect(snap.totals.wireBytes).toBe(
    snap.totals.requestWireBytes +
      snap.totals.responseWireBytes +
      snap.totals.wsSentBytes +
      snap.totals.wsReceivedBytes,
  );
  expect(snap.totals.decodedBytes).toBe(snap.totals.decodedResponseBytes);
  expect(snap.totals.totalBytes).toBe(snap.totals.wireBytes);
  expect(snap.wireCredits).toBe(sumHostField(snap.byHost, "credits"));
  expect(snap.wireCredits).toBe(
    Object.values(snap.byRpcMethod).reduce((sum, row) => sum + row.credits, 0),
  );
}

function assertLoopbackExcluded(snap: WireBytesSnapshot): void {
  expect(snap.local.count).toBe(SIM_CYCLES);
  expect(snap.local.wireBytes).toBeGreaterThan(0);
  expect(Object.keys(snap.byKey).some((key) => key.startsWith("local|"))).toBe(false);
  expect(Object.keys(snap.byHost).includes("local")).toBe(false);
  expect(Object.keys(snap.byRpcMethod).some((key) => key.startsWith("local|"))).toBe(false);
  expect(snap.totals.count).toBe(
    Object.values(snap.byHost).reduce((sum, row) => sum + row.calls, 0),
  );
}

function kbPerCycle(bytes: number): number {
  return bytes / SIM_CYCLES / 1024;
}

function mbPerDay(bytes: number): number {
  return ((bytes / SIM_CYCLES) * CYCLES_PER_DAY) / (1024 * 1024);
}

function expectedGeckoCacheHits(profile: ProfileFixture): number {
  const selectedPools = Math.floor((profile.pools - 1) / GECKO_POOL_STRIDE) + 1;
  const missesPerPool = SIM_CYCLES / GECKO_STATS_CACHE_TTL_CYCLES;
  return selectedPools * (SIM_CYCLES - missesPerPool);
}

function methodWireBytes(row: WireMethodStats): number {
  return row.requestWireBytes + row.responseWireBytes + row.wsSentBytes + row.wsReceivedBytes;
}

function pad(text: string, width: number): string {
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  return text.length >= width ? text : " ".repeat(width - text.length) + text;
}

function printComponentTable(
  profile: ProfileFixture,
  snap: WireBytesSnapshot,
  variant: "baseline" | "optimized",
): void {
  const componentOrder = [DATAPI_HOST, RPC_HOST, JUPITER_HOST, GOPLUS_HOST, GECKO_HOST];
  console.log(
    `\n=== ${variant === "baseline" ? "BR18 wire baseline" : "post-BR19..28 optimized wire"} — ${profile.name} (${profile.pools} pools, ` +
      `${profile.livePositions} live positions, ${profile.atas} ATAs, ` +
      `${SIM_CYCLES}-cycle fixture @ ${CYCLES_PER_DAY} cycles/day) ===`,
  );
  console.log(
    pad("component", 28) +
      padLeft("calls/cyc", 10) +
      padLeft("wire KB/cyc", 13) +
      padLeft("wire MB/day", 13) +
      padLeft("dec KB/cyc", 12) +
      padLeft("wire/dec", 10),
  );
  for (const host of componentOrder) {
    const row = snap.byHost[host];
    if (row === undefined) continue;
    const decodedKb =
      row.decodedResponseBytes > 0 ? row.responseWireBytes / row.decodedResponseBytes : 0;
    console.log(
      pad(host, 28) +
        padLeft((row.calls / SIM_CYCLES).toFixed(1), 10) +
        padLeft(kbPerCycle(methodWireBytes(row)).toFixed(1), 13) +
        padLeft(mbPerDay(methodWireBytes(row)).toFixed(1), 13) +
        padLeft(kbPerCycle(row.decodedResponseBytes).toFixed(1), 12) +
        padLeft(decodedKb.toFixed(3), 10),
    );
  }
  const total = snap.totals;
  console.log(
    pad("TOTAL (external wire)", 28) +
      padLeft((total.count / SIM_CYCLES).toFixed(1), 10) +
      padLeft(kbPerCycle(total.wireBytes).toFixed(1), 13) +
      padLeft(mbPerDay(total.wireBytes).toFixed(1), 13) +
      padLeft(kbPerCycle(total.decodedBytes).toFixed(1), 12) +
      padLeft("", 10),
  );
  const halfTarget = mbPerDay(total.wireBytes) * 0.5;
  console.log(
    `cache hits: ${(total.cacheHits / SIM_CYCLES).toFixed(1)}/cycle (0 B) · ` +
      `decoded response: ${mbPerDay(total.decodedResponseBytes).toFixed(1)} MB/day · ` +
      `>=50% reduction target: <= ${halfTarget.toFixed(1)} MB/day`,
  );
}

function printRpcMethodTable(
  profile: ProfileFixture,
  snap: WireBytesSnapshot,
  variant: "baseline" | "optimized",
): void {
  console.log(`--- RPC methods (${variant}) — ${profile.name} ---`);
  console.log(
    pad("rpc method", 28) +
      padLeft("calls/cyc", 10) +
      padLeft("wire KB/cyc", 13) +
      padLeft("wire MB/day", 13) +
      padLeft("dec KB/cyc", 12),
  );
  for (const [key, row] of Object.entries(snap.byRpcMethod)) {
    if (row.host !== RPC_HOST) continue;
    const wire = methodWireBytes(row);
    console.log(
      pad(key.slice(RPC_HOST.length + 1), 28) +
        padLeft((row.calls / SIM_CYCLES).toFixed(1), 10) +
        padLeft(kbPerCycle(wire).toFixed(1), 13) +
        padLeft(mbPerDay(wire).toFixed(1), 13) +
        padLeft(kbPerCycle(row.decodedResponseBytes).toFixed(1), 12),
    );
  }
}

async function runProfile(
  profile: ProfileFixture,
  variant: "baseline" | "optimized" = "baseline",
): Promise<{ readonly snap: WireBytesSnapshot; readonly expected: ExpectedAccounting }> {
  snapshotAndResetWireBytes();
  const expected: ExpectedAccounting = {
    byHost: new Map(),
    byRpcMethod: new Map(),
  };
  // Pre-seed expected hosts so zero-call hosts would still surface in assertion.
  const expectedHosts =
    variant === "baseline"
      ? [DATAPI_HOST, RPC_HOST, JUPITER_HOST, GOPLUS_HOST, GECKO_HOST]
      : [DATAPI_HOST, RPC_HOST, JUPITER_HOST, GECKO_HOST];
  for (const host of expectedHosts) {
    expectedHost(expected, host);
  }
  const bodyFor = bodyCache();
  vi.stubGlobal("fetch", makeStubFetch(expected, bodyFor));
  setWireMeterEnabled(true);
  setWireMeterRawCaptureEnabled(false);
  for (let cycle = 0; cycle < SIM_CYCLES; cycle += 1) {
    if (variant === "baseline") {
      await simulateCycle(expected, profile, cycle);
    } else {
      await simulateOptimizedCycle(expected, profile, cycle);
    }
  }
  await settleWireMeterResponses(5_000);
  const snap = snapshotAndResetWireBytes();
  assertFiniteNonNegative(snap);
  assertLoopbackExcluded(snap);
  assertTotalsEqualBreakdowns(snap);
  assertBreakdownMatchesExpected(snap, expected);
  printComponentTable(profile, snap, variant);
  printRpcMethodTable(profile, snap, variant);
  return { snap, expected };
}

function printComparisonTable(
  profile: ProfileFixture,
  baseline: WireBytesSnapshot,
  optimized: WireBytesSnapshot,
): number {
  const base = baseline.totals;
  const opt = optimized.totals;
  const reductionPct = (1 - opt.wireBytes / base.wireBytes) * 100;
  console.log(`\n=== BR wire reduction proof — ${profile.name} ===`);
  console.log(
    pad("metric", 28) +
      padLeft("pre-BR18 baseline", 18) +
      padLeft("post-BR19..28", 16) +
      padLeft("delta", 14),
  );
  console.log(
    pad("wire KB/cycle", 28) +
      padLeft(kbPerCycle(base.wireBytes).toFixed(1), 18) +
      padLeft(kbPerCycle(opt.wireBytes).toFixed(1), 16) +
      padLeft(`-${(kbPerCycle(base.wireBytes) - kbPerCycle(opt.wireBytes)).toFixed(1)}`, 14),
  );
  console.log(
    pad("wire MB/day", 28) +
      padLeft(mbPerDay(base.wireBytes).toFixed(1), 18) +
      padLeft(mbPerDay(opt.wireBytes).toFixed(1), 16) +
      padLeft(`-${(mbPerDay(base.wireBytes) - mbPerDay(opt.wireBytes)).toFixed(1)}`, 14),
  );
  console.log(
    pad("calls/cycle", 28) +
      padLeft((base.count / SIM_CYCLES).toFixed(1), 18) +
      padLeft((opt.count / SIM_CYCLES).toFixed(1), 16) +
      padLeft(`-${((base.count - opt.count) / SIM_CYCLES).toFixed(1)}`, 14),
  );
  console.log(
    pad("cache hits/cycle", 28) +
      padLeft((base.cacheHits / SIM_CYCLES).toFixed(1), 18) +
      padLeft((opt.cacheHits / SIM_CYCLES).toFixed(1), 16) +
      padLeft(`+${((opt.cacheHits - base.cacheHits) / SIM_CYCLES).toFixed(1)}`, 14),
  );
  console.log(
    pad("total wire reduction", 28) +
      padLeft(`${reductionPct.toFixed(1)}%`, 34) +
      `  (>=50% target: ${reductionPct >= 50 ? "PASS" : "FAIL"})`,
  );
  return reductionPct;
}

beforeEach(() => {
  setWireMeterEnabled(true);
  setWireMeterRawCaptureEnabled(false);
  snapshotAndResetWireBytes();
});

afterEach(() => {
  vi.unstubAllGlobals();
  setWireMeterEnabled(true);
  setWireMeterRawCaptureEnabled(false);
  snapshotAndResetWireBytes();
});

describe("BR18 full-cycle wire benchmark baseline", () => {
  it("paper-rotation: 65 pools, deterministic per-category accounting", async () => {
    const { snap } = await runProfile(PROFILES[0]!);
    expect(snap.totals.count).toBeGreaterThan(0);
    expect(snap.byHost[DATAPI_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[RPC_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[JUPITER_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[GOPLUS_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[GECKO_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[GECKO_HOST]?.cacheHits).toBe(expectedGeckoCacheHits(PROFILES[0]!));
    expect(snap.totals.cacheHits).toBeGreaterThan(0);
    expect(snap.totals.responseWireBytes).toBeLessThan(snap.totals.decodedResponseBytes);
    expect(snap.totals.wireBytes).toBeLessThan(
      snap.totals.requestWireBytes + snap.totals.decodedResponseBytes,
    );
  });

  it("live-bidask: 90 pools, 10 live positions, 15 ATAs, deterministic accounting", async () => {
    const { snap } = await runProfile(PROFILES[1]!);
    expect(snap.totals.count).toBeGreaterThan(0);
    expect(snap.byHost[RPC_HOST]?.calls).toBeGreaterThan(snap.byHost[DATAPI_HOST]?.calls ?? 0);
    expect(snap.byHost[GOPLUS_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[GECKO_HOST]?.calls).toBeGreaterThan(0);
    expect(snap.byHost[GECKO_HOST]?.cacheHits).toBe(expectedGeckoCacheHits(PROFILES[1]!));
    expect(snap.byHost[RPC_HOST]?.cacheHits).toBeGreaterThan(0);
    expect(snap.byRpcMethod[`${RPC_HOST}|getTokenAccountsByOwner`]?.calls).toBeGreaterThan(0);
    expect(snap.byRpcMethod[`${RPC_HOST}|getAccountInfo`]?.calls).toBeGreaterThan(0);
    expect(snap.totals.responseWireBytes).toBeLessThan(snap.totals.decodedResponseBytes);
  });
});

function assertHostWireReduced(
  baseline: WireBytesSnapshot,
  optimized: WireBytesSnapshot,
  host: string,
): void {
  const before = baseline.byHost[host]?.responseWireBytes;
  const after = optimized.byHost[host]?.responseWireBytes;
  expect(before).toBeDefined();
  expect(after).toBeDefined();
  expect(after ?? 0).toBeLessThan(before ?? 0);
}

describe("BR wire reduction proof (pre-BR18 baseline vs post-BR19/20/21/22/23/24/25/27/28)", () => {
  for (const profile of PROFILES) {
    it(`${profile.name}: total external wire bytes drop by >=50%`, async () => {
      const baseline = await runProfile(profile, "baseline");
      const optimized = await runProfile(profile, "optimized");
      const reductionPct = printComparisonTable(profile, baseline.snap, optimized.snap);

      // The optimized fixture still pays real compressed universe/pool/detail
      // bytes and must meaningfully beat the baseline on every host class.
      expect(optimized.snap.totals.wireBytes).toBeLessThan(baseline.snap.totals.wireBytes);
      assertHostWireReduced(baseline.snap, optimized.snap, DATAPI_HOST);
      assertHostWireReduced(baseline.snap, optimized.snap, RPC_HOST);
      assertHostWireReduced(baseline.snap, optimized.snap, JUPITER_HOST);
      expect(reductionPct).toBeGreaterThanOrEqual(50);
    });
  }
});
