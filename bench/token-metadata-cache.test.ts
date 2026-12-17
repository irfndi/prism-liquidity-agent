import { describe, it, expect } from "vitest";
import { Effect } from "effect";
import {
  TOKEN_META_HARD_TTL_MS,
  TOKEN_META_SOFT_REFRESH_MS,
  shouldRefresh,
  isStale,
  serializeCache,
  deserializeCache,
  loadPersistedCache,
  savePersistedCache,
  metaCacheKey,
  isMintPrefixSymbol,
  TOKEN_META_CACHE_NAMESPACE,
  type CacheEntry,
  type TokenMeta,
  type TokenMetadataDb,
} from "../engine/token-metadata-cache.js";

const MINT_A = "mint-a";
const MINT_B = "mint-b";

function makeMeta(overrides: Partial<TokenMeta> = {}): TokenMeta {
  return { symbol: "SOL", decimals: 9, ...overrides };
}

function runSync<T>(effect: Effect.Effect<T, never>): T {
  return Effect.runSync(effect);
}

/** In-memory fake for the SQLite metadata store. */
function makeFakeDb() {
  const store = new Map<string, string>();
  const db: TokenMetadataDb = {
    getMetadata: (key) => Effect.sync(() => store.get(key) ?? null),
    setMetadata: (key, value) =>
      Effect.sync(() => {
        store.set(key, value);
      }),
  };
  return { db, store };
}

describe("shouldRefresh / isStale", () => {
  const fetchedAt = 1_000_000;

  it("shouldRefresh is false before the soft threshold", () => {
    expect(shouldRefresh(fetchedAt, fetchedAt + TOKEN_META_SOFT_REFRESH_MS - 1)).toBe(false);
  });

  it("shouldRefresh is true after the soft threshold", () => {
    expect(shouldRefresh(fetchedAt, fetchedAt + TOKEN_META_SOFT_REFRESH_MS + 1)).toBe(true);
  });

  it("isStale is false before the hard TTL", () => {
    expect(isStale(fetchedAt, fetchedAt + TOKEN_META_HARD_TTL_MS - 1)).toBe(false);
  });

  it("isStale is true after the hard TTL", () => {
    expect(isStale(fetchedAt, fetchedAt + TOKEN_META_HARD_TTL_MS + 1)).toBe(true);
  });

  it("treats non-finite timestamps as stale and refreshable", () => {
    expect(isStale(Number.POSITIVE_INFINITY, Date.now())).toBe(true);
    expect(shouldRefresh(Number.NaN, Date.now())).toBe(true);
  });
});

describe("serialize / deserialize", () => {
  it("round-trips bigint-free metadata", () => {
    const map = new Map<string, CacheEntry>([
      [MINT_A, { meta: { symbol: "SOL", decimals: 9 }, fetchedAt: 1000 }],
      [
        MINT_B,
        {
          meta: { symbol: "USDC", decimals: 6, priceUsd: 1.0, priceFetchedAt: 2000 },
          fetchedAt: 1500,
        },
      ],
    ]);
    const json = serializeCache(map);
    const restored = deserializeCache(json);
    expect(restored).toEqual(map);
  });

  it("returns an empty map for an empty cache", () => {
    expect(deserializeCache(serializeCache(new Map()))).toEqual(new Map());
  });

  it("is tolerant of malformed input", () => {
    expect(deserializeCache("not json")).toEqual(new Map());
    expect(deserializeCache("42")).toEqual(new Map());
    expect(deserializeCache("null")).toEqual(new Map());
    // Well-formed but invalid entries are skipped, valid ones survive.
    const json = '[[123, {}], ["mint", {"meta": "bad", "fetchedAt": 1}]]';
    expect(deserializeCache(json)).toEqual(new Map());
  });

  it("skips invalid entries but keeps valid ones", () => {
    const valid: CacheEntry = { meta: { symbol: "SOL", decimals: 9 }, fetchedAt: 1000 };
    const json = `[[${JSON.stringify(MINT_A)}, ${JSON.stringify(valid)}], [${JSON.stringify(
      MINT_B,
    )}, {"meta": "nope", "fetchedAt": 1}]]`;
    const restored = deserializeCache(json);
    expect(restored).toEqual(new Map([[MINT_A, valid]]));
  });

  it("rejects non-finite or malformed numeric fields from persisted JSON", () => {
    const json =
      '[["mintA",{"fetchedAt":1e999,"meta":{"symbol":"AAA","decimals":6}}],' +
      '["mintB",{"fetchedAt":1000,"meta":{"symbol":"BBB","decimals":1e999}}],' +
      '["mintC",{"fetchedAt":1000,"meta":{"symbol":"CCC","decimals":6,"priceUsd":1e999}}],' +
      '["mintD",{"fetchedAt":1000,"meta":{"symbol":"DDD","decimals":-1}}]]';
    expect(deserializeCache(json)).toEqual(new Map());
  });
});

describe("persistence helpers", () => {
  it("loadPersistedCache returns an empty map when nothing is stored", () => {
    const { db } = makeFakeDb();
    expect(runSync(loadPersistedCache(db, "ns"))).toEqual(new Map());
  });

  it("round-trips a cache through the metadata store", () => {
    const { db, store } = makeFakeDb();
    const map = new Map<string, CacheEntry>([[MINT_A, { meta: makeMeta(), fetchedAt: 1000 }]]);
    runSync(savePersistedCache(db, "ns", map));
    expect(store.get(metaCacheKey("ns"))).toBe(serializeCache(map));
    expect(runSync(loadPersistedCache(db, "ns"))).toEqual(map);
  });

  it("namespaces keys per namespace", () => {
    const { db } = makeFakeDb();
    const a = new Map<string, CacheEntry>([[MINT_A, { meta: makeMeta(), fetchedAt: 1 }]]);
    const b = new Map<string, CacheEntry>([[MINT_B, { meta: makeMeta(), fetchedAt: 2 }]]);
    runSync(savePersistedCache(db, "ns-a", a));
    runSync(savePersistedCache(db, "ns-b", b));
    expect(runSync(loadPersistedCache(db, "ns-a"))).toEqual(a);
    expect(runSync(loadPersistedCache(db, "ns-b"))).toEqual(b);
  });

  it("loadPersistedCache is fail-open on a throwing getMetadata", () => {
    const db: TokenMetadataDb = {
      getMetadata: () =>
        Effect.sync(() => {
          throw new Error("boom");
        }),
      setMetadata: () => Effect.void,
    };
    expect(runSync(loadPersistedCache(db, "ns"))).toEqual(new Map());
  });

  it("loadPersistedCache is fail-open on a throwing getMetadata via Effect.fail", () => {
    const db: TokenMetadataDb = {
      getMetadata: () => Effect.fail(new Error("boom")),
      setMetadata: () => Effect.void,
    };
    expect(runSync(loadPersistedCache(db, "ns"))).toEqual(new Map());
  });

  it("savePersistedCache is fail-open on a failing setMetadata via Effect.fail", () => {
    const db: TokenMetadataDb = {
      getMetadata: () => Effect.succeed(null),
      setMetadata: () => Effect.fail(new Error("boom")),
    };
    const map = new Map<string, CacheEntry>([[MINT_A, { meta: makeMeta(), fetchedAt: 1 }]]);
    expect(() => runSync(savePersistedCache(db, "ns", map))).not.toThrow();
  });

  it("savePersistedCache is fail-open on a throwing setMetadata", () => {
    const db: TokenMetadataDb = {
      getMetadata: () => Effect.succeed(null),
      setMetadata: () =>
        Effect.sync(() => {
          throw new Error("boom");
        }),
    };
    const map = new Map<string, CacheEntry>([[MINT_A, { meta: makeMeta(), fetchedAt: 1 }]]);
    expect(() => runSync(savePersistedCache(db, "ns", map))).not.toThrow();
  });

  it("loadPersistedCache is fail-open on corrupt stored JSON", () => {
    const { db, store } = makeFakeDb();
    store.set(metaCacheKey("ns"), "{{{ not json");
    expect(runSync(loadPersistedCache(db, "ns"))).toEqual(new Map());
  });
});

describe("isMintPrefixSymbol / namespace", () => {
  const STONK_MINT = "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx";

  it("flags the mint-prefix fallback for the field mint", () => {
    expect(isMintPrefixSymbol("6GmA", STONK_MINT)).toBe(true);
    expect(isMintPrefixSymbol(STONK_MINT.slice(0, 4), STONK_MINT)).toBe(true);
  });

  it("does not flag real symbols or empty strings", () => {
    expect(isMintPrefixSymbol("STONK", STONK_MINT)).toBe(false);
    expect(isMintPrefixSymbol("SOL", STONK_MINT)).toBe(false);
    expect(isMintPrefixSymbol("", STONK_MINT)).toBe(false);
    expect(isMintPrefixSymbol("6GmB", STONK_MINT)).toBe(false);
  });

  it("pins the shared adapter cache namespace", () => {
    expect(TOKEN_META_CACHE_NAMESPACE).toBe("adapter");
    expect(metaCacheKey(TOKEN_META_CACHE_NAMESPACE)).toBe("token_meta_cache:adapter");
  });
});
