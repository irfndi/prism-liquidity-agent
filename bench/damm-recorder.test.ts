import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";
import {
  dedupeGeckoPools,
  initializeDatabase,
  parseDexPairs,
  parseGeckoPool,
  parseGeckoPoolPage,
  parseOhlcvBars,
  upsertDiscoveredPools,
} from "../ops/damm-recorder.js";

const GECKO_POOL = {
  id: "solana_PoolAddress123",
  type: "pool",
  attributes: {
    address: "PoolAddress123",
    name: "TOKEN / SOL",
    pool_created_at: "2026-12-01T12:00:00Z",
    reserve_in_usd: "125000",
    volume_usd: { h24: "6543.21" },
  },
  relationships: {
    dex: { data: { id: "meteora-damm-v2", type: "dex" } },
    base_token: { data: { id: "solana_TokenMint123", type: "token" } },
    quote_token: { data: { id: "solana_SolMint123", type: "token" } },
  },
};

describe("parseGeckoPool", () => {
  it("parses DAMM v2 metadata and token relationship ids from a page resource", () => {
    const pool = parseGeckoPool(GECKO_POOL);
    expect(pool).toEqual({
      address: "PoolAddress123",
      name: "TOKEN / SOL",
      createdAtMs: Date.parse("2026-12-01T12:00:00Z"),
      token0Mint: "TokenMint123",
      token1Mint: "SolMint123",
      geckoReserveUsd: 125_000,
      geckoVolume24hUsd: 6_543.21,
    });
  });

  it("rejects pools from other dexes and malformed resources", () => {
    expect(parseGeckoPool(null)).toBeNull();
    expect(
      parseGeckoPool({ ...GECKO_POOL, relationships: { dex: { data: { id: "meteora-dlmm" } } } }),
    ).toBeNull();
  });

  it("parses the Gecko new_pools page envelope and filters other dex resources", () => {
    expect(
      parseGeckoPoolPage({
        data: [
          GECKO_POOL,
          { ...GECKO_POOL, relationships: { dex: { data: { id: "meteora-dlmm" } } } },
        ],
      }),
    ).toEqual([parseGeckoPool(GECKO_POOL)]);
  });

  it("uses the Gecko resource id when the address attribute is absent", () => {
    const { attributes, ...resource } = GECKO_POOL;
    expect(
      parseGeckoPool({
        ...resource,
        attributes: { ...attributes, address: undefined },
      })?.address,
    ).toBe("PoolAddress123");
  });

  it("allows the dex-scoped pool route to omit dex but rejects a conflicting id", () => {
    const resourceWithoutDex = {
      ...GECKO_POOL,
      relationships: { base_token: GECKO_POOL.relationships.base_token },
    };
    expect(parseGeckoPool(resourceWithoutDex)).toBeNull();
    expect(parseGeckoPool(resourceWithoutDex, true)?.address).toBe("PoolAddress123");
    expect(
      parseGeckoPool(
        { ...GECKO_POOL, relationships: { dex: { data: { id: "meteora-dlmm" } } } },
        true,
      ),
    ).toBeNull();
  });
});

describe("parseOhlcvBars", () => {
  it("parses newest-first hourly rows and deduplicates timestamps", () => {
    const payload = {
      data: {
        attributes: {
          ohlcv_list: [
            [1_800_000_000, 2, 3, 1, 2.5, 100],
            [1_799_996_400, 1.5, 2.5, 1, 2, 75],
            [1_800_000_000, 9, 9, 9, 9, 9],
            [1_799_992_800, 1, 2, 0, 1.25, 50],
          ],
        },
      },
    };
    expect(parseOhlcvBars(payload)).toEqual([
      { tsSec: 1_800_000_000, open: 2, high: 3, low: 1, close: 2.5, volumeUsd: 100 },
      { tsSec: 1_799_996_400, open: 1.5, high: 2.5, low: 1, close: 2, volumeUsd: 75 },
    ]);
  });

  it("returns an empty list for malformed data", () => {
    expect(parseOhlcvBars(null)).toEqual([]);
    expect(parseOhlcvBars({ data: { attributes: { ohlcv_list: "invalid" } } })).toEqual([]);
  });
});

describe("parseDexPairs", () => {
  it("reads Solana DYN2 liquidity and price observations", () => {
    const pairs = parseDexPairs({
      pairs: [
        {
          chainId: "solana",
          pairAddress: "PoolAddress123",
          labels: ["DYN2"],
          liquidity: { usd: 42_000 },
          priceUsd: "0.00042",
        },
        {
          chainId: "ethereum",
          pairAddress: "wrong-chain",
          liquidity: { usd: 1 },
          priceUsd: "1",
        },
        {
          chainId: "solana",
          pairAddress: "wrong-dex",
          labels: ["DLMM"],
          liquidity: { usd: 1 },
          priceUsd: "1",
        },
      ],
    });
    expect(pairs).toEqual([{ address: "PoolAddress123", liquidityUsd: 42_000, priceUsd: 0.00042 }]);
  });

  it("returns an empty list for missing or unusable pairs", () => {
    expect(parseDexPairs(null)).toEqual([]);
    expect(parseDexPairs({ pairs: [{ chainId: "solana", pairAddress: "no-liquidity" }] })).toEqual(
      [],
    );
  });
});

describe("pool dedupe and SQLite upsert", () => {
  it("merges duplicate metadata and preserves first-seen time across upserts", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      const first = parseGeckoPool(GECKO_POOL);
      expect(first).not.toBeNull();
      if (first === null) return;
      const enriched = { ...first, name: "", token1Mint: null, geckoReserveUsd: null };
      const merged = dedupeGeckoPools([enriched, first]);
      expect(merged).toHaveLength(1);
      expect(upsertDiscoveredPools(db, merged, 10_000)).toBe(1);
      expect(upsertDiscoveredPools(db, [enriched], 20_000)).toBe(1);

      const row = db
        .query<
          {
            readonly name: string;
            readonly first_seen_ms: number;
            readonly last_seen_ms: number;
            readonly token1_mint: string | null;
            readonly gecko_reserve_usd: number | null;
          },
          []
        >(`
        SELECT name, first_seen_ms, last_seen_ms, token1_mint, gecko_reserve_usd
        FROM pools WHERE address = 'PoolAddress123'
      `)
        .get();
      expect(row).toEqual({
        name: "TOKEN / SOL",
        first_seen_ms: 10_000,
        last_seen_ms: 20_000,
        token1_mint: "SolMint123",
        gecko_reserve_usd: 125_000,
      });
    } finally {
      db.close();
    }
  });
});
