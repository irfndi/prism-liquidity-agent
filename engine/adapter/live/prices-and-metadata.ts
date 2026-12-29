import { PublicKey } from "@solana/web3.js";
import * as Effect from "effect/Effect";
import {
  isMintPrefixSymbol,
  loadPersistedCache,
  savePersistedCache,
  shouldRefresh,
  TOKEN_META_CACHE_NAMESPACE,
  type CacheEntry,
} from "../../token-metadata-cache.js";
import { SOL_MINT, USDC_MINT } from "../../constants.js";
import type { TokenMeta } from "../../token-metadata-cache.js";
import { createLogger } from "../../logger.js";
import { fetchDefillamaCoins, type DefillamaCoinData } from "../../defillama-service.js";
import { getDexscreenerTokenPrices } from "../../dexscreener-service.js";
import { jupiterFetch } from "../../jupiter-client.js";
import {
  isNumberValue,
  RPC_RETRY_OPTIONS,
  trimOldestCacheEntries,
  type JsonValue,
  type KnownMintDecimals,
} from "../types-and-constants.js";
import { retryEffectWithBackoff } from "../../adapter-retry.js";
import { combineAbortSignals } from "../../wire-meter.js";
import type { TokenMetadataHint, TokenPriceEvidence } from "../../services.js";
import type { AdapterRuntimeContext } from "./context.js";

/**
 * Token metadata + price feeds (Helius DAS, Jupiter, CoinGecko, DefiLlama,
 * DexScreener) with the bounded caches and negative-price memo.
 *
 * Move-only extraction from `engine/adapter-service.ts` (Phase 4): the
 * parsers, cache layers, and provider fan-out are unchanged.
 */

/** Known mint decimals (avoids network roundtrips for common SPL tokens). */
export const KNOWN_MINT_DECIMALS: KnownMintDecimals = new Map([
  [SOL_MINT, { symbol: "SOL", decimals: 9 }],
  [USDC_MINT, { symbol: "USDC", decimals: 6 }],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", { symbol: "USDT", decimals: 6 }],
  ["7i5KKsX2weiTkry7jA4ZwSu2SmtUa4rCCi4t8U9b3bR2", { symbol: "USDS", decimals: 6 }],
  ["J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYk6U5Yf9sW", { symbol: "JitoSOL", decimals: 9 }],
  ["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", { symbol: "JUP", decimals: 6 }],
]);

const logger = createLogger("adapter-service");

type MutableTokenMeta = { -readonly [K in keyof TokenMeta]: TokenMeta[K] };

interface HeliusAssetResult {
  readonly id?: unknown;
  readonly content?: { readonly metadata?: { readonly symbol?: string } };
  readonly token_info?: {
    readonly decimals?: number;
    readonly price_info?: {
      readonly price_per_token?: number;
      readonly currency?: string;
    };
  };
}

export interface HeliusAssetResponse {
  readonly result?: HeliusAssetResult;
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface HeliusAssetBatchResponse {
  readonly result?: JsonValue;
  readonly error?: { readonly code?: number; readonly message?: string };
}

export interface PricesRuntime {
  readonly getTokenMeta: (mint: string) => Effect.Effect<TokenMeta, Error>;
  readonly fetchTokenPrices: (
    mints: ReadonlyArray<string>,
    opts?: {
      readonly useFallback?: boolean;
      readonly provenanceOut?: Map<string, string>;
      readonly bypassCache?: boolean;
    },
  ) => Effect.Effect<Record<string, number>, Error>;
  readonly getTokenPrices: (
    mints: ReadonlyArray<string>,
    opts?: { readonly useFallback?: boolean; readonly bypassCache?: boolean },
  ) => Effect.Effect<Record<string, number>, Error>;
  readonly getTokenPriceEvidence: (
    mints: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<TokenPriceEvidence>, Error>;
  readonly getTokenDecimals: (mintAddress: string) => Effect.Effect<number, Error>;
  /** Cached decimals for a mint (no I/O); undefined when unpinned. */
  readonly cachedTokenDecimals: (mint: string) => number | undefined;
  /** Last live finite price for a mint within the wallet grace window. */
  readonly lastKnownWalletPrice: (mint: string, now: number) => number | undefined;
  readonly hydrateTokenMetadata: (
    entries: ReadonlyArray<TokenMetadataHint>,
  ) => Effect.Effect<void, never>;
}

/** True when a Helius price is a finite positive USD/USDC quote. */
function isHeliusPriceValid(
  price: JsonValue | undefined,
  currency: string | undefined,
): price is number {
  if (!isNumberValue(price)) return false;
  if (!Number.isFinite(price) || price <= 0) return false;
  return currency === "USDC" || currency === "USD";
}

function readHeliusPrice(asset: HeliusAssetResponse): number | undefined {
  const priceInfo = asset.result?.token_info?.price_info;
  const price = priceInfo?.price_per_token;
  const currency = priceInfo?.currency?.toUpperCase();
  if (!isHeliusPriceValid(price, currency)) return undefined;
  return price;
}

function resolveHeliusTokenPrice(json: HeliusAssetResponse | null): number | undefined {
  if (json === null) return undefined;
  return readHeliusPrice(json);
}

function attachTokenPrice(meta: MutableTokenMeta, priceUsd: number | undefined): void {
  if (priceUsd === undefined) return;
  meta.priceUsd = priceUsd;
  meta.priceFetchedAt = Date.now();
}

function parseHeliusTokenMeta(mint: string, json: HeliusAssetResponse | null): TokenMeta | null {
  const d = json?.result?.token_info?.decimals;
  if (!isNumberValue(d)) return null;
  const meta: MutableTokenMeta = {
    symbol: json?.result?.content?.metadata?.symbol ?? mint.slice(0, 4),
    decimals: d,
  };
  attachTokenPrice(meta, resolveHeliusTokenPrice(json));
  return meta;
}

/** First candidate carrying a real (non-mint-prefix) symbol, in order. */
export function firstRealSymbolMeta(
  mint: string,
  candidates: ReadonlyArray<TokenMeta | null>,
): TokenMeta | null {
  for (const candidate of candidates) {
    if (candidate !== null && !isMintPrefixSymbol(candidate.symbol, mint)) return candidate;
  }
  return null;
}

/** First non-null candidate's decimals, else the cached fallback. */
export function firstDefinedDecimals(
  candidates: ReadonlyArray<TokenMeta | null>,
  fallback: number | undefined,
): number | undefined {
  for (const candidate of candidates) {
    if (candidate !== null) return candidate.decimals;
  }
  return fallback;
}

/** Mint-prefix fallback meta carrying the first defined candidate price. */
export function fallbackTokenMeta(
  mint: string,
  decimals: number,
  prices: ReadonlyArray<number | undefined>,
): TokenMeta {
  const meta: MutableTokenMeta = { symbol: mint.slice(0, 4), decimals };
  for (const price of prices) {
    if (price !== undefined) {
      attachTokenPrice(meta, price);
      break;
    }
  }
  return meta;
}
/** Extract SPL mint decimals from a parsed-account-info RPC response. */
function extractRpcMintDecimals(
  info: { readonly value?: { readonly data?: unknown } | null } | null,
): number | null {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const parsed = (info?.value?.data as { parsed?: { info?: { decimals?: number } } } | undefined)
    ?.parsed?.info;
  const decimals = parsed?.decimals;
  return isNumberValue(decimals) ? decimals : null;
}
/** Single-mint quote rows in the Jupiter price payload. */
interface JupiterPriceQuote {
  readonly usdPrice?: number;
  readonly price?: number;
}

type JupiterPricePayload = Record<string, JupiterPriceQuote | undefined> & {
  readonly data?: Record<string, { readonly price?: number } | undefined>;
};

/** Single-mint quote rows in the CoinGecko token-price payload. */
interface CoinGeckoPriceQuote {
  readonly usd?: number;
}

type CoinGeckoPricePayload = Record<string, CoinGeckoPriceQuote | undefined>;

/** True when a provider price is usable: defined, finite, and positive. */
function isQuotablePrice(price: number | undefined): price is number {
  return price !== undefined && Number.isFinite(price) && price > 0;
}

/** Jupiter Price v3 silently truncates requests above 50 IDs — chunk to this. */
const JUPITER_PRICE_MAX_IDS = 50;

function buildJupiterPriceRequest(missing: ReadonlyArray<string>): PriceProviderRequest {
  const ids = encodeURIComponent(missing.join(","));
  const jupiterApiKey = process.env.JUPITER_API_KEY?.trim() ?? "";
  const requestInit: RequestInit = { signal: AbortSignal.timeout(10_000) };
  if (jupiterApiKey) requestInit.headers = { "x-api-key": jupiterApiKey };
  return { url: `https://api.jup.ag/price/v3?ids=${ids}`, requestInit };
}

/** Keyless lite host — same v3 schema; tried when the primary Jupiter host is
 *  429/5xx so a shared rate-limit ban does not blank SOL for the whole cycle. */
function buildJupiterLitePriceRequest(missing: ReadonlyArray<string>): PriceProviderRequest {
  const ids = encodeURIComponent(missing.join(","));
  return {
    url: `https://lite-api.jup.ag/price/v3?ids=${ids}`,
    requestInit: { signal: AbortSignal.timeout(10_000) },
  };
}

function parseJupiterMintPrice(json: JupiterPricePayload, mint: string): number | undefined {
  const direct = json[mint]?.usdPrice;
  if (isNumberValue(direct)) return direct;
  const nested = json.data?.[mint]?.price;
  if (isNumberValue(nested)) return nested;
  return undefined;
}

/** Known-liquid majors priced via CoinGecko `/simple/price` (by coin id), not the
 * token-contract endpoint. Used when Jupiter is rate-limited and the mint-based
 * CoinGecko/Helius crawl also misses — without this, a Jupiter 429 + 10-minute
 * negative cache zeroes the whole wallet (native SOL unpriced → equity $0 →
 * no ENTERs). Still a LIVE quote, never a hardcoded fallback.
 * Open contract: any mint may index it (absent → undefined at the use site).
 */
const MAJOR_SPOT_COINGECKO_IDS = {
  [SOL_MINT]: "solana",
  [USDC_MINT]: "usd-coin",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "tether",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "paypal-usd",
} satisfies Readonly<Record<string, string>>;

/** Open lookup over the closed literal map: any mint may ask; only the four
 *  known majors answer — everything else (including prototype names) → undefined. */
function majorSpotCoinGeckoId(mint: string): string | undefined {
  if (!Object.hasOwn(MAJOR_SPOT_COINGECKO_IDS, mint)) return undefined;
  // SAFETY: the hasOwn guard above proves `mint` is one of the map's own
  // literal keys — exactly the keyof union; no prototype key can pass it.
  return MAJOR_SPOT_COINGECKO_IDS[mint as keyof typeof MAJOR_SPOT_COINGECKO_IDS];
}

/** Miss-cache TTL for majors: short so a transient Jupiter 429 cannot latch
 *  SOL at $0 for the full 10-minute exotic TTL. */
export const MAJOR_PRICE_MISS_CACHE_TTL_MS = 30_000;

export function priceMissTtlForMint(mint: string, exoticTtlMs: number): number {
  return mint in MAJOR_SPOT_COINGECKO_IDS ? MAJOR_PRICE_MISS_CACHE_TTL_MS : exoticTtlMs;
}

function buildMajorSpotPriceRequest(
  mints: ReadonlyArray<string>,
  apiKey: string,
): PriceProviderRequest | null {
  const ids = [
    ...new Set(
      mints
        .map(majorSpotCoinGeckoId)
        .filter((id): id is string => id !== undefined && id.length > 0),
    ),
  ];
  if (ids.length === 0) return null;
  const requestInit: RequestInit = { signal: AbortSignal.timeout(10_000) };
  if (apiKey) requestInit.headers = { "x-cg-pro-api-key": apiKey };
  const baseUrl = apiKey ? "https://pro-api.coingecko.com" : "https://api.coingecko.com";
  return {
    url: `${baseUrl}/api/v3/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=usd`,
    requestInit,
  };
}

type CoinGeckoSimplePricePayload = Record<string, { readonly usd?: number } | undefined>;

export function parseMajorSpotPrices(
  json: CoinGeckoSimplePricePayload,
  mints: ReadonlyArray<string>,
) {
  const result: Record<string, number> = {};
  for (const mint of mints) {
    const coinId = majorSpotCoinGeckoId(mint);
    if (coinId === undefined) continue;
    const price = json[coinId]?.usd;
    if (!isQuotablePrice(price)) continue;
    result[mint] = price;
  }
  return result;
}

function buildCoinGeckoBatchRequest(
  batch: ReadonlyArray<string>,
  apiKey: string,
): PriceProviderRequest {
  const ids = encodeURIComponent(batch.join(","));
  const requestInit: RequestInit = { signal: AbortSignal.timeout(10_000) };
  if (apiKey) requestInit.headers = { "x-cg-pro-api-key": apiKey };
  const baseUrl = apiKey ? "https://pro-api.coingecko.com" : "https://api.coingecko.com";
  return {
    url: `${baseUrl}/api/v3/simple/token_price/solana?contract_addresses=${ids}&vs_currencies=usd`,
    requestInit,
  };
}

function applyCoinGeckoBatchPrices(
  result: Record<string, number>,
  json: CoinGeckoPricePayload,
  batch: ReadonlyArray<string>,
  cachePrice: (mint: string, price: number) => void,
): void {
  for (const mint of batch) {
    const price = json[mint]?.usd;
    if (!isNumberValue(price) || !isQuotablePrice(price)) continue;
    result[mint] = price;
    cachePrice(mint, price);
  }
}

function bookNegativeCachePrice(
  mint: string,
  prices: Record<string, number>,
  useFallback: boolean,
  provenanceOut: Map<string, string> | undefined,
): void {
  // No static fallback price exists (stables included): an unresolved mint
  // resolves to 0 so money-critical callers fail closed.
  prices[mint] = 0;
  if (provenanceOut === undefined || useFallback) return;
  provenanceOut.set(mint, "negative-cache");
}

export function resolveMetadataPriceLayer(
  mint: string,
  metaEntry: CacheEntry | undefined,
  prices: Record<string, number>,
  tokenMetaCache: Map<string, CacheEntry>,
  cachePrice: (mint: string, price: number, fetchedAt?: number) => void,
  priceCacheTtlMs: number,
): boolean {
  const metadataPrice = metaEntry?.meta.priceUsd;
  if (!isQuotablePrice(metadataPrice)) return false;
  const metadataFetchedAt = metaEntry?.meta.priceFetchedAt;
  const now = Date.now();
  // A promoted metadata price must carry a real, non-future observation time:
  // missing timestamps (legacy/corrupt cache) or a clock-skewed future stamp
  // would otherwise bypass the price TTL and the wallet last-known grace.
  if (
    metadataFetchedAt === undefined ||
    !Number.isFinite(metadataFetchedAt) ||
    metadataFetchedAt > now ||
    now - metadataFetchedAt > priceCacheTtlMs
  ) {
    tokenMetaCache.delete(mint);
    return false;
  }
  // Keep the original observation timestamp through the promotion so the
  // wallet last-known-price grace window measures from when the price was
  // actually observed, not when it was promoted from metadata (which could
  // otherwise extend the 1h grace by up to the metadata TTL).
  cachePrice(mint, metadataPrice, metadataFetchedAt);
  prices[mint] = metadataPrice;
  return true;
}

function resolveNegativeCacheLayer(
  mint: string,
  prices: Record<string, number>,
  useFallback: boolean,
  provenanceOut: Map<string, string> | undefined,
  negativePriceCache: Map<string, number>,
  missTtlMs: number,
): boolean {
  const missFetchedAt = negativePriceCache.get(mint);
  if (missFetchedAt === undefined) return false;
  if (Date.now() - missFetchedAt >= missTtlMs) {
    negativePriceCache.delete(mint);
    return false;
  }
  bookNegativeCachePrice(mint, prices, useFallback, provenanceOut);
  return true;
}

interface PriceProviderRequest {
  readonly url: string;
  readonly requestInit: RequestInit;
}
export function createPricesAndMetadata(
  ctx: AdapterRuntimeContext,
): Effect.Effect<PricesRuntime, never> {
  const { config, db, rpcCall, paceHeliusRequest, withRpcTimeout } = ctx;
  return Effect.gen(function* () {
    // ─── Token metadata cache ──────────────────────────────────────────────

    // TokenMeta and HeliusAssetResponse live at module scope (shared with the
    // module-level price/metadata parsers below).

    // Token metadata is resolved keyless-first (standard RPC, then Helius DAS
    // last). The Helius path is the only keyed call and should be hit at most
    // ~once per token per day. The value stores { meta, fetchedAt } so the
    // cache can be persisted to the SQLite `metadata` table (surviving
    // restarts) and written back on startup.
    const tokenMetaCache = new Map<string, CacheEntry>();
    const HELIUS_ASSET_CACHE_TTL_MS = 5 * 60 * 1000;
    const TOKEN_META_NAMESPACE = TOKEN_META_CACHE_NAMESPACE;

    // Seed the in-memory token-metadata cache from the persisted SQLite copy
    // so a restart does not re-burn keyed Helius lookups for already-known
    // tokens. Fail-open: a missing/corrupt persisted value yields an empty
    // cache and the first lookup repopulates it.
    yield* loadPersistedCache(db, TOKEN_META_NAMESPACE).pipe(
      Effect.andThen((map) => {
        for (const [mint, entry] of map) tokenMetaCache.set(mint, entry);
        trimOldestCacheEntries(tokenMetaCache, 5000);
        return Effect.void;
      }),
      Effect.catch(() => Effect.void),
    );

    // readHeliusPrice lives at module scope (shared price validator).

    type HeliusAssetCachePair = readonly [
      Effect.Effect<HeliusAssetResponse, Error>,
      Effect.Effect<void>,
    ];
    const heliusAssetCacheEntries = new Map<string, HeliusAssetCachePair>();
    function loadHeliusAsset(mint: string): Effect.Effect<HeliusAssetResponse, Error> {
      const url = `https://mainnet.helius-rpc.com/?api-key=${config.heliusApiKey}`;
      const assetRequest = Effect.gen(function* () {
        const res = yield* Effect.tryPromise({
          // Ordinary parameter: Effect passes the attempt signal so a
          // withRpcTimeout interruption aborts this fetch too (#623).
          try: (signal) =>
            fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: "get-asset",
                method: "getAsset",
                params: { id: mint },
              }),
              signal: combineAbortSignals([signal, AbortSignal.timeout(10_000)]),
            }),
          // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
          catch: (cause) => cause as Error,
        });
        if (!res.ok) {
          return yield* Effect.fail(
            Object.assign(new Error(`Helius getAsset returned HTTP ${res.status}`), {
              code: res.status,
              headers: res.headers,
            }),
          );
        }
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        const json = (yield* Effect.tryPromise(() => res.json())) as HeliusAssetResponse;
        if (json.error) {
          return yield* Effect.fail(
            Object.assign(new Error(json.error.message ?? "Helius getAsset failed"), {
              code: json.error.code ?? -32005,
            }),
          );
        }
        return json;
      });
      return paceHeliusRequest().pipe(
        Effect.andThen(retryEffectWithBackoff(withRpcTimeout(assetRequest), RPC_RETRY_OPTIONS)),
      );
    }

    function fetchHeliusAssetCached(mint: string): Effect.Effect<HeliusAssetCachePair> {
      return Effect.gen(function* () {
        const existing = heliusAssetCacheEntries.get(mint);
        if (existing) return existing;
        const entry = yield* Effect.cachedInvalidateWithTTL(
          loadHeliusAsset(mint),
          HELIUS_ASSET_CACHE_TTL_MS,
        );
        heliusAssetCacheEntries.set(mint, entry);
        trimOldestCacheEntries(heliusAssetCacheEntries, 2000);
        return entry;
      });
    }

    function fetchHeliusAsset(
      mint: string,
      bypassCache = false,
    ): Effect.Effect<HeliusAssetResponse | null, Error> {
      // HeliusDAS switch: skip the keyed getAsset entirely when the operator
      // disabled it (an exhausted free-tier key returns 429 and the exponential
      // backoff stalls cycles). The keyless standard RPC path still resolves
      // decimals for the vast majority of SPL mints, so this only loses the
      // last-resort DAS edge.
      if (!config.heliusApiKey || (config.heliusDasDisabled ?? false)) return Effect.succeed(null);
      if (bypassCache) {
        return loadHeliusAsset(mint).pipe(Effect.tap((asset) => seedHeliusAssetCache(mint, asset)));
      }
      return Effect.gen(function* () {
        const [cached, invalidate] = yield* fetchHeliusAssetCached(mint);
        return yield* cached.pipe(Effect.tapError(() => invalidate));
      });
    }

    const HELIUS_ASSET_BATCH_MAX_IDS = 1_000;

    function seedHeliusAssetCache(mint: string, asset: HeliusAssetResponse): Effect.Effect<void> {
      return Effect.gen(function* () {
        const loader = loadHeliusAsset(mint);
        let pendingAsset: HeliusAssetResponse | undefined = asset;
        // Serve the batch-prefetched asset once, then reload through getAsset
        // on TTL expiry / invalidation.
        const assetEffect = Effect.suspend(() => {
          const seeded = pendingAsset;
          if (seeded !== undefined) {
            pendingAsset = undefined;
            return Effect.succeed(seeded);
          }
          return loader;
        });
        heliusAssetCacheEntries.set(
          mint,
          yield* Effect.cachedInvalidateWithTTL(assetEffect, HELIUS_ASSET_CACHE_TTL_MS),
        );
        trimOldestCacheEntries(heliusAssetCacheEntries, 2000);
      });
    }

    function parseHeliusBatchRow<T>(row: T): HeliusAssetResult | null {
      if (row === null || !(row instanceof Object)) return null;
      // SAFETY: the object guard above establishes the DAS asset row record shape.
      return row as HeliusAssetResult;
    }

    function heliusBatchRowMint(
      row: HeliusAssetResult,
      requested: ReadonlySet<string>,
    ): string | null {
      if (Object.prototype.toString.call(row.id) !== "[object String]") return null;
      // SAFETY: the String tag check above establishes a runtime string id.
      const rowId = row.id as string;
      // Only bind rows that explicitly identify a mint from this chunk.
      return requested.has(rowId) ? rowId : null;
    }

    function requestHeliusAssetBatchChunk(
      chunk: ReadonlyArray<string>,
    ): Effect.Effect<readonly JsonValue[], Error> {
      const url = `https://mainnet.helius-rpc.com/?api-key=${config.heliusApiKey}`;
      return Effect.gen(function* () {
        const res = yield* Effect.tryPromise({
          // Ordinary parameter: Effect passes the attempt signal so a
          // withRpcTimeout interruption aborts this fetch too (#623).
          try: (signal) =>
            fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: "get-asset-batch",
                method: "getAssetBatch",
                params: { ids: chunk },
              }),
              signal: combineAbortSignals([signal, AbortSignal.timeout(10_000)]),
            }),
          // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
          catch: (cause) => cause as Error,
        });
        if (!res.ok) {
          return yield* Effect.fail(
            Object.assign(new Error(`Helius getAssetBatch returned HTTP ${res.status}`), {
              code: res.status,
              headers: res.headers,
            }),
          );
        }
        // SAFETY: the surrounding runtime boundary establishes the asserted DAS batch contract.
        const json = (yield* Effect.tryPromise(() => res.json())) as HeliusAssetBatchResponse;
        if (json.error) {
          return yield* Effect.fail(
            Object.assign(new Error(json.error.message ?? "Helius getAssetBatch failed"), {
              code: json.error.code ?? -32005,
            }),
          );
        }
        if (!Array.isArray(json.result)) {
          return yield* Effect.fail(
            new Error("Helius getAssetBatch returned an invalid result payload"),
          );
        }
        return json.result;
      });
    }

    function seedHeliusBatchRows(
      chunk: ReadonlyArray<string>,
      rows: ReadonlyArray<JsonValue>,
      result: Map<string, HeliusAssetResponse>,
    ): Effect.Effect<void> {
      return Effect.gen(function* () {
        const requested = new Set(chunk);
        for (const rawRow of rows) {
          const row = parseHeliusBatchRow(rawRow);
          if (row === null) continue;
          const mint = heliusBatchRowMint(row, requested);
          if (mint === null) continue;
          const asset: HeliusAssetResponse = { result: row };
          result.set(mint, asset);
          yield* seedHeliusAssetCache(mint, asset);
        }
      });
    }

    /** Helius DAS `getAssetBatch`: up to 1000 mints in one request/credit. */
    function fetchHeliusAssetBatch(
      mints: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, HeliusAssetResponse>, Error> {
      return Effect.gen(function* () {
        const result = new Map<string, HeliusAssetResponse>();
        const unique = [...new Set(mints)].filter((mint) => mint.length > 0);
        for (let offset = 0; offset < unique.length; offset += HELIUS_ASSET_BATCH_MAX_IDS) {
          const chunk = unique.slice(offset, offset + HELIUS_ASSET_BATCH_MAX_IDS);
          const rows = yield* paceHeliusRequest().pipe(
            Effect.andThen(
              retryEffectWithBackoff(
                withRpcTimeout(requestHeliusAssetBatchChunk(chunk)),
                RPC_RETRY_OPTIONS,
              ),
            ),
          );
          yield* seedHeliusBatchRows(chunk, rows, result);
        }
        return result;
      });
    }

    // parseHeliusTokenMeta lives at module scope (shared metadata parser).

    // Persist a resolved token metadata to the in-memory cache (and, best
    // effort, to SQLite so the keyed Helius lookup is not repeated after a
    // restart). Fail-open: a persistence error never fails the lookup.
    // AX-PERF: whole-map persistence is debounced to at most once per
    // 60 s. Previously EVERY newly resolved mint serialized the entire
    // cache map and rewrote the metadata row — O(N) write per mint,
    // O(N²) over a market-scan lifetime with rotating universes. The
    // cache is best-effort by design (review L5: there is no shutdown
    // flush, so mints resolved inside the debounce window persist only
    // when a later resolve triggers the next write — lost mints simply
    // re-resolve after restart; runtime correctness never depends on it).
    let lastTokenMetaPersistAt = 0;
    const TOKEN_META_PERSIST_MIN_INTERVAL_MS = 60_000;
    function persistTokenMeta(mint: string, meta: TokenMeta): Effect.Effect<void, never> {
      return Effect.gen(function* () {
        tokenMetaCache.set(mint, { meta, fetchedAt: Date.now() });
        trimOldestCacheEntries(tokenMetaCache, 5000);
        const now = Date.now();
        if (now - lastTokenMetaPersistAt < TOKEN_META_PERSIST_MIN_INTERVAL_MS) return;
        yield* savePersistedCache(db, TOKEN_META_NAMESPACE, tokenMetaCache).pipe(
          Effect.catch(() => Effect.void),
        );
        lastTokenMetaPersistAt = Date.now();
      });
    }

    // DefiLlama's keyless coin API returns symbol + decimals + a confidence-
    // scored price in one batchable call. Prefer it over per-mint RPC and
    // keyed Helius lookups; stale/low-confidence prices are rejected by the
    // parser while immutable metadata remains usable.
    function probeDefillamaTokenMeta(mint: string): Effect.Effect<TokenMeta | null, never> {
      if (config.defillamaEnabled === false) return Effect.succeed(null);
      return Effect.gen(function* () {
        const coins = yield* Effect.tryPromise(() =>
          fetchDefillamaCoins([mint], { baseUrl: config.defillamaCoinsApiUrl }),
        ).pipe(Effect.catch(() => Effect.succeed(new Map<string, DefillamaCoinData>())));
        const coin = coins.get(mint);
        if (coin?.decimals == null) return null;
        const meta: MutableTokenMeta = {
          symbol: coin.symbol ?? mint.slice(0, 4),
          decimals: coin.decimals,
        };
        attachTokenPrice(meta, coin.priceUsd ?? undefined);
        return meta;
      });
    }

    // Standard Solana RPC probe (keyless): parsed account info exposes
    // decimals for any SPL mint via the Token Program (works on mainnet-beta
    // and every other standard RPC). Decimals only — it never carries a
    // symbol, so resolution consults it only after the symbol-bearing
    // sources (DefiLlama, Helius DAS) missed and no decimals are known
    // yet. Does NOT call Helius DAS getAsset; does not persist (the
    // resolver owns persistence so a prefix symbol is never cached as a
    // definitive result).
    function probeRpcTokenMeta(mint: string): Effect.Effect<TokenMeta | null, never> {
      return Effect.gen(function* () {
        const mintPubkey = new PublicKey(mint);
        const info = yield* rpcCall((conn) => conn.getParsedAccountInfo(mintPubkey)).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        const decimals = extractRpcMintDecimals(info);
        if (decimals === null) return null;
        const meta = { symbol: mint.slice(0, 4), decimals };
        return meta;
      });
    }

    // Helius probe (last resort): DAS getAsset returns token_info.decimals
    // for any mint Helius has indexed. Only available when heliusApiKey is
    // set, and only reached when the keyless standard RPC could not resolve
    // decimals. Also carries a price the standard RPC path cannot.
    function probeHeliusTokenMeta(mint: string): Effect.Effect<TokenMeta | null, never> {
      return Effect.gen(function* () {
        const json = yield* fetchHeliusAsset(mint).pipe(Effect.catch(() => Effect.succeed(null)));
        const meta = parseHeliusTokenMeta(mint, json);
        if (meta === null) return null;
        return meta;
      });
    }

    // Resolve metadata with no usable cache entry. Symbol-bearing sources
    // (DefiLlama, then Helius DAS) are consulted BEFORE the mint-prefix
    // fallback: the standard-RPC probe exposes only decimals, so returning
    // its prefix symbol early (the old order) cached `mint.slice(0, 4)`
    // forever and the real symbol was never fetched — field bug: STONK
    // positions stored as "6GmA". A prefix result is persisted ONLY as a
    // negative result; its fresh fetchedAt suppresses re-probes for the
    // soft-refresh window (see getTokenMeta), after which a symbol that
    // became available later can still upgrade the entry. Helius stays
    // behind its existing pacing/cache (fetchHeliusAssetCached) and is
    // never called when no key is configured or DAS is disabled.
    function resolveUncachedTokenMeta(
      mint: string,
      cachedDecimals: number | undefined,
    ): Effect.Effect<TokenMeta, Error> {
      return Effect.gen(function* () {
        // Fast path: known mints (SOL, USDC, USDT, etc.) — no network.
        const known = KNOWN_MINT_DECIMALS.get(mint);
        if (known) {
          yield* persistTokenMeta(mint, known);
          return known;
        }
        const defillamaMeta = yield* probeDefillamaTokenMeta(mint);
        const defillamaReal = firstRealSymbolMeta(mint, [defillamaMeta]);
        if (defillamaReal !== null) {
          yield* persistTokenMeta(mint, defillamaReal);
          return defillamaReal;
        }
        // fetchHeliusAsset itself short-circuits to null when no key is
        // configured or DAS is disabled, so no gate is needed here. Only
        // reached when DefiLlama carried no real symbol — keyless-first.
        const heliusMeta = yield* probeHeliusTokenMeta(mint);
        const heliusReal = firstRealSymbolMeta(mint, [heliusMeta]);
        if (heliusReal !== null) {
          yield* persistTokenMeta(mint, heliusReal);
          return heliusReal;
        }
        let decimals = firstDefinedDecimals([defillamaMeta, heliusMeta], cachedDecimals);
        if (decimals === undefined) {
          const rpcMeta = yield* probeRpcTokenMeta(mint);
          decimals = rpcMeta?.decimals;
        }
        if (decimals === undefined) {
          return yield* Effect.fail(
            new Error(`Cannot resolve decimals for mint ${mint} via standard RPC or Helius`),
          );
        }
        const meta = fallbackTokenMeta(mint, decimals, [
          defillamaMeta?.priceUsd,
          heliusMeta?.priceUsd,
        ]);
        yield* persistTokenMeta(mint, meta);
        return meta;
      });
    }

    function getTokenMeta(mint: string): Effect.Effect<TokenMeta, Error> {
      return Effect.gen(function* () {
        const cachedEntry = tokenMetaCache.get(mint);
        if (cachedEntry && !isMintPrefixSymbol(cachedEntry.meta.symbol, mint)) {
          return cachedEntry.meta;
        }
        // Prefix-fallback entries are negative results: serve them only
        // inside the soft-refresh window, then re-probe so metadata that
        // became available later upgrades the symbol instead of leaving
        // the mint prefix cached (and persisted) forever.
        if (cachedEntry && !shouldRefresh(cachedEntry.fetchedAt, Date.now())) {
          return cachedEntry.meta;
        }
        return yield* resolveUncachedTokenMeta(mint, cachedEntry?.meta.decimals);
      });
    }
    // ─── Price fetching ────────────────────────────────────────────────────

    // No static fallback prices: stablecoins (USDC/USDT/USDS) price from
    // the live provider chain like every other mint ($1 par is a dynamic
    // provider print, never an assumed constant). An unresolved price
    // stays 0 so money-critical callers fail closed instead of sizing legs
    // at a stale fiction.

    const PRICE_CACHE_TTL_MS = 60_000;
    const PRICE_MISS_CACHE_TTL_MS = 10 * 60_000;
    // Wallet valuation may bridge a transient provider miss with the last
    // observed live price for up to 1h (field incident 2026-12-15: a token
    // held in the wallet priced every cycle for 24m, then one miss across
    // all providers dropped wallet equity ~40% and falsely armed the daily
    // drawdown pause after an empty-reap). Beyond this window valuation
    // stays fail-closed (excluded), and never-priced tokens are always
    // excluded — there is still no hardcoded fallback price.
    const LAST_KNOWN_WALLET_PRICE_MAX_AGE_MS = 60 * 60_000;
    const MAX_PRICE_CACHE_ENTRIES = 5000;
    const COINGECKO_BATCH_SIZE = 25;
    const COINGECKO_DELAY_MS = 1_200;

    interface PriceCacheEntry {
      readonly price: number;
      readonly fetchedAt: number;
    }

    const priceCache = new Map<string, PriceCacheEntry>();
    const lastKnownPriceCache = new Map<string, PriceCacheEntry>();
    const negativePriceCache = new Map<string, number>();

    function getCachedPrice(mint: string): number | undefined {
      const entry = priceCache.get(mint);
      if (!entry) return undefined;
      if (Date.now() - entry.fetchedAt > PRICE_CACHE_TTL_MS) {
        priceCache.delete(mint);
        return undefined;
      }
      return entry.price;
    }

    function setCachedPrice(mint: string, price: number, fetchedAt = Date.now()): void {
      const observedAt = Number.isFinite(fetchedAt) ? Math.min(fetchedAt, Date.now()) : Date.now();
      const entry = { price, fetchedAt: observedAt };
      priceCache.set(mint, entry);
      lastKnownPriceCache.set(mint, entry);
      trimOldestCacheEntries(priceCache, MAX_PRICE_CACHE_ENTRIES);
      trimOldestCacheEntries(lastKnownPriceCache, MAX_PRICE_CACHE_ENTRIES);
      negativePriceCache.delete(mint);
    }

    /** Last live finite price for a mint within the wallet grace window. */
    function lastKnownWalletPrice(mint: string, now: number): number | undefined {
      const entry = lastKnownPriceCache.get(mint);
      if (!entry) return undefined;
      if (now - entry.fetchedAt > LAST_KNOWN_WALLET_PRICE_MAX_AGE_MS) return undefined;
      return isQuotablePrice(entry.price) ? entry.price : undefined;
    }

    function fetchHeliusPrices(
      missing: ReadonlyArray<string>,
      bypassCache: boolean,
    ): Effect.Effect<Record<string, number>, never> {
      if (missing.length === 0 || !config.heliusApiKey || (config.heliusDasDisabled ?? false)) {
        return Effect.succeed({});
      }
      return Effect.gen(function* () {
        const result: Record<string, number> = {};
        const recordPrice = (mint: string, asset: HeliusAssetResponse | null): void => {
          const price = asset ? readHeliusPrice(asset) : undefined;
          if (price !== undefined) {
            result[mint] = price;
            setCachedPrice(mint, price);
          }
        };
        const unique = [...new Set(missing)];
        for (let offset = 0; offset < unique.length; offset += HELIUS_ASSET_BATCH_MAX_IDS) {
          const chunk = unique.slice(offset, offset + HELIUS_ASSET_BATCH_MAX_IDS);
          const batch = yield* Effect.result(fetchHeliusAssetBatch(chunk));
          if (batch._tag === "Success") {
            for (const [mint, asset] of batch.success) recordPrice(mint, asset);
            continue;
          }
          logger.debug("Helius getAssetBatch unavailable — falling back to getAsset", {
            mints: chunk.length,
            error: String(batch.failure),
          });
          yield* Effect.forEach(
            chunk,
            (mint) =>
              fetchHeliusAsset(mint, bypassCache).pipe(
                Effect.catch((err) => {
                  logger.debug("Helius asset price unavailable", {
                    mint,
                    error: String(err),
                  });
                  return Effect.succeed(null);
                }),
                Effect.tap((asset) => Effect.sync(() => recordPrice(mint, asset))),
              ),
            { concurrency: 5 },
          );
        }
        return result;
      });
    }

    function parseJupiterPriceResponse(json: JupiterPricePayload, missing: ReadonlyArray<string>) {
      const result: Record<string, number> = {};
      for (const mint of missing) {
        const price = parseJupiterMintPrice(json, mint);
        if (isQuotablePrice(price)) {
          result[mint] = price;
          setCachedPrice(mint, price);
        }
      }
      return result;
    }

    function fetchJupiterPriceChunk(
      chunk: ReadonlyArray<string>,
    ): Effect.Effect<Record<string, number>, never> {
      return Effect.gen(function* () {
        const primary = buildJupiterPriceRequest(chunk);
        const primaryRes = yield* Effect.tryPromise(() =>
          jupiterFetch(primary.url, primary.requestInit, "advisory"),
        );
        if (primaryRes.ok) {
          // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
          const json = (yield* Effect.tryPromise(() => primaryRes.json())) as JupiterPricePayload;
          const parsed = parseJupiterPriceResponse(json, chunk);
          if (Object.keys(parsed).length > 0) return parsed;
        }
        // Primary blank/429/5xx → try the keyless lite host once (same schema).
        const lite = buildJupiterLitePriceRequest(chunk);
        const liteRes = yield* Effect.tryPromise(() => fetch(lite.url, lite.requestInit));
        if (!liteRes.ok) return {};
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        const liteJson = (yield* Effect.tryPromise(() => liteRes.json())) as JupiterPricePayload;
        return parseJupiterPriceResponse(liteJson, chunk);
      }).pipe(Effect.catch(() => Effect.succeed({})));
    }

    function fetchJupiterPrices(
      missing: ReadonlyArray<string>,
    ): Effect.Effect<Record<string, number>, never> {
      if (missing.length === 0) return Effect.succeed({});
      return Effect.gen(function* () {
        const result: Record<string, number> = {};
        for (let start = 0; start < missing.length; start += JUPITER_PRICE_MAX_IDS) {
          const chunk = missing.slice(start, start + JUPITER_PRICE_MAX_IDS);
          const parsed = yield* fetchJupiterPriceChunk(chunk);
          for (const [mint, price] of Object.entries(parsed)) result[mint] = price;
        }
        return result;
      });
    }

    function fetchDefillamaPrices(
      missing: ReadonlyArray<string>,
      bypassCache: boolean,
    ): Effect.Effect<Record<string, number>, never> {
      if (missing.length === 0 || config.defillamaEnabled === false) return Effect.succeed({});
      return Effect.gen(function* () {
        const coins = yield* Effect.tryPromise(() =>
          fetchDefillamaCoins(missing, {
            baseUrl: config.defillamaCoinsApiUrl,
            bypassCache,
          }),
        );
        const result: Record<string, number> = {};
        for (const mint of missing) {
          const price = coins.get(mint)?.priceUsd;
          if (price !== null && price !== undefined && price > 0) {
            result[mint] = price;
            setCachedPrice(mint, price);
          }
        }
        return result;
      }).pipe(Effect.catch(() => Effect.succeed({})));
    }

    function fetchDexscreenerPrices(
      missing: ReadonlyArray<string>,
    ): Effect.Effect<Record<string, number>, never> {
      if (missing.length === 0 || config.dexscreenerEnabled === false) return Effect.succeed({});
      return Effect.gen(function* () {
        const fetched = yield* Effect.tryPromise(() =>
          getDexscreenerTokenPrices(missing, { baseUrl: config.dexscreenerTokenApiUrl }),
        );
        const result: Record<string, number> = {};
        for (const mint of missing) {
          const price = fetched.get(mint);
          if (price !== undefined && price > 0) {
            result[mint] = price;
            setCachedPrice(mint, price);
          }
        }
        return result;
      }).pipe(Effect.catch(() => Effect.succeed({})));
    }

    /** CoinGecko `/simple/price` for SOL/USDC/USDT/PYUSD when mint-based
     *  providers miss — keeps wallet equity online through Jupiter bans. */
    function fetchMajorSpotPrices(
      missing: ReadonlyArray<string>,
    ): Effect.Effect<Record<string, number>, never> {
      const majors = missing.filter((mint) => mint in MAJOR_SPOT_COINGECKO_IDS);
      if (majors.length === 0) return Effect.succeed({});
      return Effect.gen(function* () {
        // Config-first: layered config.coingeckoApiKey wins; process.env is
        // the fallback only for hand-built configs missing the field.
        const coinGeckoApiKey = (
          config.coingeckoApiKey ??
          process.env.COINGECKO_API_KEY ??
          ""
        ).trim();
        const request = buildMajorSpotPriceRequest(majors, coinGeckoApiKey);
        if (request === null) return {};
        const res = yield* Effect.tryPromise(() => fetch(request.url, request.requestInit));
        if (!res.ok) return {};
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        const json = (yield* Effect.tryPromise(() => res.json())) as CoinGeckoSimplePricePayload;
        const parsed = parseMajorSpotPrices(json, majors);
        for (const [mint, price] of Object.entries(parsed)) {
          setCachedPrice(mint, price);
        }
        return parsed;
      }).pipe(Effect.catch(() => Effect.succeed({})));
    }

    function fetchCoinGeckoBatch(
      batch: ReadonlyArray<string>,
      apiKey: string,
      result: Record<string, number>,
    ) {
      return Effect.gen(function* () {
        const { url, requestInit } = buildCoinGeckoBatchRequest(batch, apiKey);
        const res = yield* Effect.tryPromise(() => fetch(url, requestInit));
        if (!res.ok) return;
        // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
        const json = (yield* Effect.tryPromise(() => res.json())) as CoinGeckoPricePayload;
        applyCoinGeckoBatchPrices(result, json, batch, setCachedPrice);
      });
    }

    function fetchCoinGeckoPrices(
      missing: ReadonlyArray<string>,
    ): Effect.Effect<Record<string, number>, never> {
      if (missing.length === 0) return Effect.succeed({});
      return Effect.gen(function* () {
        const result: Record<string, number> = {};
        const coinGeckoApiKey = (
          config.coingeckoApiKey ??
          process.env.COINGECKO_API_KEY ??
          ""
        ).trim();
        for (let i = 0; i < missing.length; i += COINGECKO_BATCH_SIZE) {
          yield* fetchCoinGeckoBatch(
            missing.slice(i, i + COINGECKO_BATCH_SIZE),
            coinGeckoApiKey,
            result,
          );
          if (i + COINGECKO_BATCH_SIZE < missing.length) {
            yield* Effect.sleep(COINGECKO_DELAY_MS);
          }
        }
        return result;
      }).pipe(Effect.catch(() => Effect.succeed({})));
    }

    /** Resolves the cached price layers (price cache, token metadata price,
     * negative cache) for the requested mints; returns the populated map and
     * the mints that still need a provider fetch. A cache bypass skips every
     * cache layer so the caller gets fresh live quotes only. */
    function resolveCachedPrices(
      mints: ReadonlyArray<string>,
      useFallback: boolean,
      provenanceOut: Map<string, string> | undefined,
      bypassCache: boolean,
    ) {
      const prices: Record<string, number> = {};
      const missing: string[] = [];
      for (const mint of new Set(mints)) {
        if (bypassCache) {
          missing.push(mint);
          continue;
        }
        const cached = getCachedPrice(mint);
        if (cached !== undefined) {
          prices[mint] = cached;
          continue;
        }
        if (
          resolveMetadataPriceLayer(
            mint,
            tokenMetaCache.get(mint),
            prices,
            tokenMetaCache,
            setCachedPrice,
            PRICE_CACHE_TTL_MS,
          )
        ) {
          continue;
        }
        if (
          resolveNegativeCacheLayer(
            mint,
            prices,
            useFallback,
            provenanceOut,
            negativePriceCache,
            priceMissTtlForMint(mint, PRICE_MISS_CACHE_TTL_MS),
          )
        ) {
          continue;
        }
        missing.push(mint);
      }
      return { prices, missing };
    }

    /** Merges one provider's resolved prices into `prices` (with provenance)
     * and returns the mints the provider did not resolve. */
    function mergeProviderPrices(
      mints: ReadonlyArray<string>,
      fetched: Readonly<Record<string, number>>,
      prices: Record<string, number>,
      provenanceOut: Map<string, string> | undefined,
      useFallback: boolean,
      sourcesAttempted: string[],
    ): string[] {
      const missing: string[] = [];
      for (const mint of mints) {
        const price = fetched[mint];
        if (price !== undefined) {
          prices[mint] = price;
          if (provenanceOut && !useFallback) {
            provenanceOut.set(mint, sourcesAttempted.join(","));
          }
        } else {
          missing.push(mint);
        }
      }
      return missing;
    }

    /** Books still-unresolved mints: negative-cache them and apply the
     * 0 price with provenance (no static fallback exists). */
    function applyFallbackForUnresolved(
      mints: ReadonlyArray<string>,
      prices: Record<string, number>,
      useFallback: boolean,
      provenanceOut: Map<string, string> | undefined,
      sourcesAttempted: string[],
    ): void {
      for (const mint of mints) {
        negativePriceCache.set(mint, Date.now());
        trimOldestCacheEntries(negativePriceCache, MAX_PRICE_CACHE_ENTRIES);
        prices[mint] = 0;
        if (provenanceOut && !useFallback) {
          provenanceOut.set(mint, sourcesAttempted.join(","));
        }
      }
    }

    function fetchTokenPrices(
      mints: ReadonlyArray<string>,
      opts?: {
        /**
         * Accepted for call-site compatibility; there is NO static fallback
         * price to select (stables included) — unresolved mints always
         * resolve to 0. The flag only gates provenance bookkeeping below.
         */
        readonly useFallback?: boolean;
        /** Mutable out-param: populated with per-mint provenance for unresolved
         * mints (those resolving to 0 when useFallback is false). Callers in the
         * wallet reconciliation path pass this so warnUnpricedWalletMintOnce can
         * report which pricing sources were actually attempted vs. short-
         * circuited by the negative cache. */
        readonly provenanceOut?: Map<string, string>;
        /**
         * Skip every token-price cache layer (60 s price cache, metadata price
         * layer, negative cache, DefiLlama/Helius provider caches), fetch fresh
         * live quotes, and refresh the caches with the fresh results. Default
         * false: normal calls keep the cached fast path.
         */
        readonly bypassCache?: boolean;
      },
    ): Effect.Effect<Record<string, number>, Error> {
      const useFallback = opts?.useFallback ?? true;
      const provenanceOut = opts?.provenanceOut;
      const bypassCache = opts?.bypassCache === true;
      return Effect.gen(function* () {
        const { prices, missing } = resolveCachedPrices(
          mints,
          useFallback,
          provenanceOut,
          bypassCache,
        );
        if (missing.length === 0) return prices;

        const sourcesAttempted: string[] = [];

        // Keyless-first pricing: the shared Helius key 429s under
        // load, so the HOT path must prefer the keyless providers (Jupiter,
        // DefiLlama, DexScreener, CoinGecko) and only fall to Helius DAS
        // getAsset for mints the keyless sources miss. Previously Helius was tried FIRST, so every missing
        // mint burned the key's rate limit and added retry backoff latency
        // before the keyless crawl even ran. Reordering is safe: Jupiter/
        // CoinGecko prices are what the keyless fallback already served.
        sourcesAttempted.push("jupiter");
        const jupiterPrices = yield* fetchJupiterPrices(missing);
        const defillamaMissing = mergeProviderPrices(
          missing,
          jupiterPrices,
          prices,
          provenanceOut,
          useFallback,
          sourcesAttempted,
        );
        if (defillamaMissing.length === 0) return prices;

        sourcesAttempted.push("defillama");
        const defillamaPrices = yield* fetchDefillamaPrices(defillamaMissing, bypassCache);
        const dexscreenerMissing = mergeProviderPrices(
          defillamaMissing,
          defillamaPrices,
          prices,
          provenanceOut,
          useFallback,
          sourcesAttempted,
        );
        if (dexscreenerMissing.length === 0) return prices;

        sourcesAttempted.push("dexscreener");
        const dexscreenerPrices = yield* fetchDexscreenerPrices(dexscreenerMissing);
        const coinGeckoMissing = mergeProviderPrices(
          dexscreenerMissing,
          dexscreenerPrices,
          prices,
          provenanceOut,
          useFallback,
          sourcesAttempted,
        );
        if (coinGeckoMissing.length === 0) return prices;

        sourcesAttempted.push("coingecko");
        const cgPrices = yield* fetchCoinGeckoPrices(coinGeckoMissing);
        const heliusMissing = mergeProviderPrices(
          coinGeckoMissing,
          cgPrices,
          prices,
          provenanceOut,
          useFallback,
          sourcesAttempted,
        );
        if (heliusMissing.length === 0) return prices;

        // Helius is the last-resort price source: only for mints neither
        // keyless provider resolved. Never attempted when no key is configured.
        if (config.heliusApiKey) sourcesAttempted.push("helius");
        const heliusPrices = yield* fetchHeliusPrices(heliusMissing, bypassCache);
        const majorMissing = mergeProviderPrices(
          heliusMissing,
          heliusPrices,
          prices,
          provenanceOut,
          useFallback,
          sourcesAttempted,
        );
        if (majorMissing.length === 0) return prices;

        // Last keyless resort for majors only: /simple/price by coin id.
        // Does not price exotics — those stay fail-closed / negative-cached.
        sourcesAttempted.push("coingecko-spot");
        const majorSpotPrices = yield* fetchMajorSpotPrices(majorMissing);
        const unresolved = mergeProviderPrices(
          majorMissing,
          majorSpotPrices,
          prices,
          provenanceOut,
          useFallback,
          sourcesAttempted,
        );
        applyFallbackForUnresolved(
          unresolved,
          prices,
          useFallback,
          provenanceOut,
          sourcesAttempted,
        );

        return prices;
      });
    }
    return {
      getTokenMeta,
      fetchTokenPrices,
      lastKnownWalletPrice,
      cachedTokenDecimals: (mint) => tokenMetaCache.get(mint)?.meta.decimals,
      getTokenPrices: (mints, opts) => fetchTokenPrices(mints, opts),
      getTokenPriceEvidence: (mints) =>
        fetchTokenPrices(mints, { useFallback: false }).pipe(
          Effect.map((prices) => {
            return [...new Set(mints)].flatMap((mint) => {
              const priceUsd = prices[mint];
              const observedAt =
                tokenMetaCache.get(mint)?.meta.priceFetchedAt ??
                priceCache.get(mint)?.fetchedAt ??
                Date.now();
              return priceUsd !== undefined && Number.isFinite(priceUsd) && priceUsd > 0
                ? [{ mint, priceUsd, observedAt, fallbackUsed: false as const }]
                : [];
            });
          }),
        ),
      getTokenDecimals: (mintAddress) =>
        getTokenMeta(mintAddress).pipe(Effect.map((m) => m.decimals)),
      hydrateTokenMetadata: (entries) =>
        Effect.gen(function* () {
          for (const entry of entries) {
            const symbol = entry.symbol.trim();
            if (
              entry.mint.length === 0 ||
              symbol.length === 0 ||
              !Number.isInteger(entry.decimals) ||
              entry.decimals < 0 ||
              entry.decimals > 255
            ) {
              continue;
            }
            const existing = tokenMetaCache.get(entry.mint);
            // A real cached symbol is already authoritative; never downgrade
            // it with another row. Prefix/absent entries upgrade in place,
            // preserving any cached price fields.
            if (existing !== undefined && !isMintPrefixSymbol(existing.meta.symbol, entry.mint)) {
              continue;
            }
            const meta: TokenMeta = existing
              ? { ...existing.meta, symbol, decimals: entry.decimals }
              : { symbol, decimals: entry.decimals };
            yield* persistTokenMeta(entry.mint, meta);
          }
        }),
    };
  });
}
