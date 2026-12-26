import * as Schema from "effect/Schema";
import { SOL_MINT, USDC_MINT } from "./constants.js";
import { PYTH_FEED_IDS } from "./pyth-price-service.js";
import type { FetchLike } from "./helius-transactions.js";

const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const MAX_HISTORICAL_WINDOW_SEC = 60;
/** Hard bound on cached (feed, second) entries; oldest evicted first. */
const MAX_CACHE_ENTRIES = 4096;

const PythPriceJsonSchema = Schema.Struct({
  price: Schema.String,
  expo: Schema.Number,
  publish_time: Schema.Number,
});

const PythEntryJsonSchema = Schema.Struct({
  id: Schema.String,
  price: PythPriceJsonSchema,
});

const PythHistoricalJsonSchema = Schema.Struct({
  parsed: Schema.Union([Schema.Array(PythEntryJsonSchema), Schema.Null]),
});
const PythHistoricalResponseSchema = Schema.Array(PythHistoricalJsonSchema);
type PythEntryJson = Schema.Schema.Type<typeof PythEntryJsonSchema>;

export interface HistoricalPrice {
  readonly mint: string;
  readonly feedId: string;
  readonly priceUsd: number;
  readonly requestedPublishTimeSec: number;
  readonly publishTimeMs: number;
}

interface HistoricalPriceBook {
  getPriceUsd(mint: string, timestampMs: number): Promise<HistoricalPrice | null>;
}

function feedIdForMint(mint: string): string | null {
  if (mint === SOL_MINT) return PYTH_FEED_IDS.SOL;
  if (mint === USDC_MINT) return PYTH_FEED_IDS.USDC;
  if (mint === USDT_MINT) return PYTH_FEED_IDS.USDT;
  return null;
}

function selectPriceEntry(
  entries: readonly PythEntryJson[],
  feedId: string,
  requestedPublishTimeSec: number,
): PythEntryJson | null {
  const candidates = entries
    .filter((entry) => entry.id === feedId)
    .filter(
      (entry) =>
        Number.isSafeInteger(entry.price.publish_time) &&
        entry.price.publish_time <= requestedPublishTimeSec &&
        requestedPublishTimeSec - entry.price.publish_time <= MAX_HISTORICAL_WINDOW_SEC,
    )
    .sort((a, b) => b.price.publish_time - a.price.publish_time);
  return candidates[0] ?? null;
}

function parseHistoricalPrice<T>(
  raw: T,
  mint: string,
  feedId: string,
  requestedPublishTimeSec: number,
): HistoricalPrice | null {
  try {
    const decoded = Schema.decodeUnknownSync(PythHistoricalResponseSchema)(raw);
    const entries = decoded.flatMap((body) => body.parsed ?? []);
    const entry = selectPriceEntry(entries, feedId, requestedPublishTimeSec);
    if (entry === null || !Number.isSafeInteger(entry.price.expo) || entry.price.expo > 0)
      return null;
    const priceUsd = Number(entry.price.price) * 10 ** entry.price.expo;
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null;
    return {
      mint,
      feedId,
      priceUsd,
      requestedPublishTimeSec,
      publishTimeMs: entry.price.publish_time * 1000,
    };
  } catch {
    return null;
  }
}

export function createPythHistoricalPriceBook(input: {
  readonly apiKey: string;
  readonly baseUrl?: string | undefined;
  readonly fetchImpl?: FetchLike | undefined;
}): HistoricalPriceBook {
  const fetchImpl = input.fetchImpl ?? fetch;
  const baseUrl = (input.baseUrl ?? "https://hermes.pyth.network").replace(/\/$/, "");
  const cache = new Map<string, Promise<HistoricalPrice | null>>();

  return {
    async getPriceUsd(mint, timestampMs) {
      const feedId = feedIdForMint(mint);
      // No key = unauthenticated Hermes request (public access the docs
      // describe for keyless use): attempted, never assumed — a 401/429 or
      // any transport failure resolves null and callers fail closed.
      if (feedId === null) return null;
      const requestedPublishTimeSec = Math.floor(timestampMs / 1000);
      if (requestedPublishTimeSec <= 0) return null;
      const startPublishTimeSec = Math.max(0, requestedPublishTimeSec - MAX_HISTORICAL_WINDOW_SEC);
      const intervalSec = requestedPublishTimeSec - startPublishTimeSec;
      const key = `${feedId}:${requestedPublishTimeSec}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      const pending = (async () => {
        try {
          const url = `${baseUrl}/v2/updates/price/${startPublishTimeSec}/${intervalSec}?ids%5B%5D=${encodeURIComponent(feedId)}&parsed=true`;
          const response = await fetchImpl(
            url,
            input.apiKey.length > 0
              ? { headers: { authorization: `Bearer ${input.apiKey}` } }
              : undefined,
          );
          if (!response.ok) return null;
          const body: unknown = await response.json();
          return parseHistoricalPrice(body, mint, feedId, requestedPublishTimeSec);
        } catch {
          return null;
        }
      })();
      cache.set(key, pending);
      // Bound the book: a long forensics sweep over many distinct seconds
      // must not grow the cache without limit (oldest insertion evicted).
      while (cache.size > MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
      // A null result (transport failure, malformed body, no update in the
      // one-minute window) is NOT cached once settled: today it could be a
      // transient outage, and serving it forever would pin that second at
      // "unknown" for the life of the process. Concurrent callers still
      // share the in-flight promise; the next call after settlement retries.
      void pending.then((price) => {
        if (price === null && cache.get(key) === pending) cache.delete(key);
      });
      return pending;
    },
  };
}
