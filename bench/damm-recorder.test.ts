import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";
import {
  createRateLimitedClient,
  dedupeGeckoPools,
  initializeDatabase,
  parseDexPairs,
  parseGeckoPool,
  parseGeckoPoolPage,
  parseOhlcvBars,
  parseRetryAfterMs,
  pruneOldRecorderRows,
  upsertDiscoveredPools,
  type FetchLike,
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

describe("GeckoTerminal 429 handling", () => {
  it("parses Retry-After seconds and HTTP dates, rejecting unusable values", () => {
    expect(parseRetryAfterMs("2")).toBe(2_000);
    expect(parseRetryAfterMs("0")).toBe(0);
    expect(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", 0)).toBe(
      Date.parse("Wed, 21 Oct 2015 07:28:00 GMT"),
    );
    expect(parseRetryAfterMs("", 0)).toBeNull();
    expect(parseRetryAfterMs(null, 0)).toBeNull();
    expect(parseRetryAfterMs("not-a-date", 0)).toBeNull();
    expect(parseRetryAfterMs("-5", 0)).toBeNull();
  });

  it("honors Retry-After on 429 and succeeds on the retry", async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("{}", { status: 429, headers: { "retry-after": "2" } });
      }
      return new Response("{}", { status: 200 });
    };
    const client = createRateLimitedClient({
      name: "GeckoTerminal",
      minIntervalMs: 0,
      timeoutMs: 1_000,
      maxAttempts: 2,
      baseBackoffMs: 100,
      maxBackoffMs: 5_000,
      breakerThreshold: 3,
      breakerCooldownMs: 60_000,
      fetchImpl,
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      warn: () => {},
    });

    const response = await client.get("https://gecko.test/pools", "test");
    expect(response?.status).toBe(200);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([2_000]);
  });

  it("paces successive requests start-to-start", async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const client = createRateLimitedClient({
      name: "GeckoTerminal",
      minIntervalMs: 2_500,
      timeoutMs: 1_000,
      maxAttempts: 1,
      baseBackoffMs: 100,
      maxBackoffMs: 5_000,
      breakerThreshold: 3,
      breakerCooldownMs: 60_000,
      fetchImpl: async () => new Response("{}", { status: 200 }),
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      warn: () => {},
    });

    await client.get("https://gecko.test/a", "a");
    await client.get("https://gecko.test/b", "b");
    expect(sleeps).toEqual([2_500]);
  });

  it("trips the breaker after repeated 429s and fails fast without more network calls", async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    const warnings: string[] = [];
    let calls = 0;
    const client = createRateLimitedClient({
      name: "GeckoTerminal",
      minIntervalMs: 0,
      timeoutMs: 1_000,
      maxAttempts: 3,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      breakerThreshold: 2,
      breakerCooldownMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response("{}", { status: 429 });
      },
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      warn: (message) => warnings.push(message),
    });

    const first = await client.get("https://gecko.test/a", "first");
    expect(first?.status).toBe(429);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1_000]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("pausing requests for 60s");

    // Breaker is open: next call returns null immediately with no network traffic.
    const skipped = await client.get("https://gecko.test/b", "second");
    expect(skipped).toBeNull();
    expect(calls).toBe(2);
    expect(warnings).toHaveLength(1);

    // Once the breaker cooldown expires, traffic resumes.
    nowMs += 60_001;
    await client.get("https://gecko.test/c", "third");
    expect(calls).toBeGreaterThan(2);
  });

  it("uses capped exponential backoff when Retry-After is absent", async () => {
    let nowMs = 1_000_000;
    const sleeps: number[] = [];
    let calls = 0;
    const client = createRateLimitedClient({
      name: "GeckoTerminal",
      minIntervalMs: 0,
      timeoutMs: 1_000,
      maxAttempts: 3,
      baseBackoffMs: 15_000,
      maxBackoffMs: 20_000,
      breakerThreshold: 5,
      breakerCooldownMs: 60_000,
      fetchImpl: async () => {
        calls += 1;
        return new Response("{}", { status: calls === 3 ? 200 : 429 });
      },
      now: () => nowMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        nowMs += ms;
      },
      warn: () => {},
    });

    const response = await client.get("https://gecko.test/pools", "test");
    expect(response?.status).toBe(200);
    // attempt 0: 15s; attempt 1: min(30s, 20s cap) = 20s.
    expect(sleeps).toEqual([15_000, 20_000]);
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

  it("prunes old bars and stale pools in chunks while keeping recent rows", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      const nowMs = Date.parse("2026-12-21T00:00:00Z");
      const dayMs = 86_400_000;
      const oldPool = {
        address: "OldPool",
        name: "OLD / SOL",
        createdAtMs: nowMs - 100 * dayMs,
        token0Mint: null,
        token1Mint: null,
        geckoReserveUsd: null,
        geckoVolume24hUsd: null,
      };
      const recentPool = { ...oldPool, address: "RecentPool", createdAtMs: nowMs - dayMs };
      // Old pool last seen long ago; recent pool seen today.
      upsertDiscoveredPools(db, [oldPool], nowMs - 100 * dayMs);
      upsertDiscoveredPools(db, [recentPool], nowMs);
      const insertBar = db.query(
        "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, 1, 1, 1, 1, 1)",
      );
      // 2,500 old bars on the old pool exercise the 2,000-row chunk loop.
      for (let index = 0; index < 2_500; index += 1) {
        insertBar.run("OldPool", Math.floor((nowMs - 100 * dayMs) / 1_000) + index);
      }
      insertBar.run("RecentPool", Math.floor(nowMs / 1_000));

      const result = pruneOldRecorderRows(db, nowMs, 90);
      expect(result.prunedBars).toBe(2_500);
      expect(result.prunedPools).toBe(1);
      const pools = db.query<{ address: string }, []>("SELECT address FROM pools").all();
      expect(pools.map((row) => row.address)).toEqual(["RecentPool"]);
      const bars = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM bars").get();
      expect(bars?.count).toBe(1);
      // Idempotent: a second prune deletes nothing.
      expect(pruneOldRecorderRows(db, nowMs, 90)).toEqual({ prunedBars: 0, prunedPools: 0 });
    } finally {
      db.close();
    }
  });

  it("prunes old pools whose created_at_ms is NULL instead of keeping them forever", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      const nowMs = Date.parse("2026-12-21T00:00:00Z");
      const oldMs = nowMs - 100 * 86_400_000;
      db.query(
        "INSERT INTO pools (address, name, created_at_ms, first_seen_ms, last_seen_ms) VALUES ('NullPool', 'NULL / SOL', NULL, ?, ?)",
      ).run(oldMs, oldMs);
      expect(pruneOldRecorderRows(db, nowMs, 90)).toEqual({ prunedBars: 0, prunedPools: 1 });
      const remaining = db
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM pools")
        .get();
      expect(remaining?.count).toBe(0);
    } finally {
      db.close();
    }
  });
});
