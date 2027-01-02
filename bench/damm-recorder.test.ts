import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";
import {
  applyDammPoolObservations,
  closedBarTimestampForFee,
  createRateLimitedClient,
  dedupeGeckoPools,
  drainPendingBarFees,
  initializeDatabase,
  parseDammPoolObservation,
  parseDexPairs,
  parseGeckoPool,
  parseGeckoPoolPage,
  parseOhlcvBars,
  parseRetryAfterMs,
  pruneOldRecorderRows,
  upsertDiscoveredPools,
  type DammPoolObservation,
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

describe("DAMM v2 fee persistence", () => {
  const BAR_TS_SEC = 1_800_000_000;
  const BAR_CLOSE_MS = (BAR_TS_SEC + 3_600) * 1_000;
  const POOL = {
    address: "FeePool123",
    name: "FEE / SOL",
    createdAtMs: BAR_TS_SEC * 1_000,
    token0Mint: null,
    token1Mint: null,
    geckoReserveUsd: null,
    geckoVolume24hUsd: null,
  };

  it("parses published base fee rate and measured interval fees", () => {
    expect(
      parseDammPoolObservation(
        {
          address: "FeePool123",
          pool_config: { base_fee_pct: 0.25 },
          fees: { "1h": 12.5, "24h": 300 },
        },
        BAR_CLOSE_MS,
      ),
    ).toEqual({
      address: "FeePool123",
      programId: null,
      feeRatePpm: 2_500,
      feeRateSteadyStatePpm: 2_500,
      fees1hUsd: 12.5,
      observedAtMs: BAR_CLOSE_MS,
      feeSchedulerHas: null,
      feeSchedulerActive: null,
      feeSchedulerMode: null,
      feeSchedulerActivationType: null,
      feeSchedulerActivationPoint: null,
      feeSchedulerAgeSeconds: null,
      feeSchedulerSniperTax: null,
    });
  });

  it("keeps absent or malformed fee fields null instead of fabricating values", () => {
    expect(parseDammPoolObservation({ address: "FeePool123" }, BAR_CLOSE_MS)).toEqual({
      address: "FeePool123",
      programId: null,
      feeRatePpm: null,
      feeRateSteadyStatePpm: null,
      fees1hUsd: null,
      observedAtMs: BAR_CLOSE_MS,
      feeSchedulerHas: null,
      feeSchedulerActive: null,
      feeSchedulerMode: null,
      feeSchedulerActivationType: null,
      feeSchedulerActivationPoint: null,
      feeSchedulerAgeSeconds: null,
      feeSchedulerSniperTax: null,
    });
    expect(
      parseDammPoolObservation(
        {
          address: "FeePool123",
          pool_config: { base_fee_pct: "not-a-number" },
          fees: { "1h": -1 },
        },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: null, fees1hUsd: null });
    expect(
      parseDammPoolObservation(
        { address: "FeePool123", pool_config: { base_fee_pct: 150 } },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: null });
    expect(
      parseDammPoolObservation(
        { address: "FeePool123", programId: "SomeOtherProgram" },
        BAR_CLOSE_MS,
      ),
    ).toBeNull();
    expect(parseDammPoolObservation({ pool_config: { base_fee_pct: 1 } }, BAR_CLOSE_MS)).toBeNull();
    expect(
      parseDammPoolObservation(
        { address: "FeePool123", pool_config: { base_fee_pct: "" }, fees: { "1h": "   " } },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: null, fees1hUsd: null });
    expect(
      parseDammPoolObservation(
        { address: "FeePool123", pool_config: { base_fee_pct: "0" }, fees: { "1h": "0" } },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: 0, fees1hUsd: 0 });
  });

  it("normalizes the two fee fields independently", () => {
    expect(
      parseDammPoolObservation(
        { address: "FeePool123", pool_config: { base_fee_pct: 0.25 }, fees: { "1h": null } },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: 2_500, fees1hUsd: null });
    expect(
      parseDammPoolObservation(
        { address: "FeePool123", pool_config: { base_fee_pct: null }, fees: { "1h": 12.5 } },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: null, fees1hUsd: 12.5 });
    expect(
      parseDammPoolObservation(
        {
          address: "FeePool123",
          pool_config: { base_fee_pct: 0.25 },
          fees: { "1h": { amount: 5 } },
        },
        BAR_CLOSE_MS,
      ),
    ).toMatchObject({ feeRatePpm: 2_500, fees1hUsd: null });
  });

  it("maps an observation to the just-closed bar only inside the alignment window", () => {
    expect(closedBarTimestampForFee(BAR_CLOSE_MS)).toBe(BAR_TS_SEC);
    expect(closedBarTimestampForFee(BAR_CLOSE_MS + 15 * 60_000)).toBe(BAR_TS_SEC);
    expect(closedBarTimestampForFee(BAR_CLOSE_MS + 15 * 60_000 + 1)).toBeNull();
    expect(closedBarTimestampForFee(Number.NaN)).toBeNull();
    expect(closedBarTimestampForFee(0)).toBeNull();
  });

  it("migrates a legacy capture additively without touching existing rows", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE pools (
          address TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          created_at_ms INTEGER,
          token0_mint TEXT,
          token1_mint TEXT,
          first_seen_ms INTEGER NOT NULL,
          last_seen_ms INTEGER NOT NULL,
          gecko_reserve_usd REAL,
          gecko_volume24h_usd REAL,
          dex_liquidity_usd REAL,
          dex_price_usd REAL
        );
        CREATE TABLE bars (
          pool TEXT NOT NULL REFERENCES pools(address) ON DELETE CASCADE,
          ts_sec INTEGER NOT NULL,
          open REAL NOT NULL,
          high REAL NOT NULL,
          low REAL NOT NULL,
          close REAL NOT NULL,
          volume_usd REAL NOT NULL,
          PRIMARY KEY (pool, ts_sec)
        );
      `);
      db.query(
        "INSERT INTO pools (address, name, created_at_ms, first_seen_ms, last_seen_ms) VALUES (?, ?, ?, ?, ?)",
      ).run("LegacyPool", "OLD / SOL", 1_000, 1_000, 2_000);
      db.query(
        "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, 1, 2, 0.5, 1.5, 42)",
      ).run("LegacyPool", BAR_TS_SEC);

      initializeDatabase(db);
      initializeDatabase(db);

      const poolColumns = db
        .query<{ readonly name: string }, []>("PRAGMA table_info(pools)")
        .all()
        .map((row) => row.name);
      const barColumns = db
        .query<{ readonly name: string }, []>("PRAGMA table_info(bars)")
        .all()
        .map((row) => row.name);
      expect(poolColumns).toContain("fee_rate_ppm");
      expect(poolColumns).toEqual(
        expect.arrayContaining([
          "fee_rate_current_ppm",
          "fee_scheduler_has",
          "fee_scheduler_active",
          "fee_scheduler_mode",
          "fee_scheduler_activation_type",
          "fee_scheduler_activation_point",
          "fee_scheduler_age_seconds",
          "fee_scheduler_sniper_tax",
        ]),
      );
      expect(barColumns).toContain("fees_usd");
      const pool = db
        .query<
          {
            readonly name: string;
            readonly dex_liquidity_usd: number | null;
            readonly fee_rate_ppm: number | null;
          },
          []
        >("SELECT name, dex_liquidity_usd, fee_rate_ppm FROM pools WHERE address = 'LegacyPool'")
        .get();
      expect(pool).toEqual({ name: "OLD / SOL", dex_liquidity_usd: null, fee_rate_ppm: null });
      const bar = db
        .query<{ readonly volume_usd: number; readonly fees_usd: number | null }, []>(
          "SELECT volume_usd, fees_usd FROM bars WHERE pool = 'LegacyPool'",
        )
        .get();
      expect(bar).toEqual({ volume_usd: 42, fees_usd: null });
    } finally {
      db.close();
    }
  });

  it("persists fee_rate_ppm and aligned bar fees while leaving unknowns null", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      const secondPool = { ...POOL, address: "NoFeePool" };
      upsertDiscoveredPools(db, [POOL, secondPool], 5_000);
      const insertBar = db.query(
        "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, 1, 2, 0.5, 1.5, 100)",
      );
      insertBar.run(POOL.address, BAR_TS_SEC);
      insertBar.run(secondPool.address, BAR_TS_SEC);

      const observations: DammPoolObservation[] = [
        {
          address: POOL.address,
          programId: null,
          feeRatePpm: 2_500,
          fees1hUsd: 9.5,
          observedAtMs: BAR_CLOSE_MS + 60_000,
        },
        {
          address: secondPool.address,
          programId: null,
          feeRatePpm: null,
          fees1hUsd: null,
          observedAtMs: BAR_CLOSE_MS + 60_000,
        },
      ];
      expect(applyDammPoolObservations(db, observations)).toEqual({
        poolsRateMatched: 1,
        barsNewlyFilled: 1,
        barFeesPending: 0,
      });

      const poolRow = db
        .query<{ readonly fee_rate_ppm: number | null }, [string]>(
          "SELECT fee_rate_ppm FROM pools WHERE address = ?",
        )
        .get(POOL.address);
      expect(poolRow?.fee_rate_ppm).toBe(2_500);
      const barRow = db
        .query<{ readonly fees_usd: number | null }, [string, number]>(
          "SELECT fees_usd FROM bars WHERE pool = ? AND ts_sec = ?",
        )
        .get(POOL.address, BAR_TS_SEC);
      expect(barRow?.fees_usd).toBe(9.5);

      const unknownPoolRow = db
        .query<{ readonly fee_rate_ppm: number | null }, [string]>(
          "SELECT fee_rate_ppm FROM pools WHERE address = ?",
        )
        .get(secondPool.address);
      expect(unknownPoolRow?.fee_rate_ppm).toBeNull();
      const unknownBarRow = db
        .query<{ readonly fees_usd: number | null }, [string, number]>(
          "SELECT fees_usd FROM bars WHERE pool = ? AND ts_sec = ?",
        )
        .get(secondPool.address, BAR_TS_SEC);
      expect(unknownBarRow?.fees_usd).toBeNull();

      // A later observation updates the configured rate but never overwrites a
      // recorded bar fee; a late observation credits no bar.
      const latePool = { ...POOL, address: "LatePool" };
      upsertDiscoveredPools(db, [latePool], 5_000);
      insertBar.run(latePool.address, BAR_TS_SEC);
      expect(
        applyDammPoolObservations(db, [
          {
            address: POOL.address,
            programId: null,
            feeRatePpm: 3_000,
            fees1hUsd: 99,
            observedAtMs: BAR_CLOSE_MS + 60_000,
          },
          {
            address: latePool.address,
            programId: null,
            feeRatePpm: 500,
            fees1hUsd: 77,
            observedAtMs: BAR_CLOSE_MS + 20 * 60_000,
          },
        ]),
      ).toEqual({ poolsRateMatched: 2, barsNewlyFilled: 0, barFeesPending: 0 });
      const updatedPoolRow = db
        .query<{ readonly fee_rate_ppm: number | null }, [string]>(
          "SELECT fee_rate_ppm FROM pools WHERE address = ?",
        )
        .get(POOL.address);
      expect(updatedPoolRow?.fee_rate_ppm).toBe(3_000);
      const preservedBarRow = db
        .query<{ readonly fees_usd: number | null }, [string, number]>(
          "SELECT fees_usd FROM bars WHERE pool = ? AND ts_sec = ?",
        )
        .get(POOL.address, BAR_TS_SEC);
      expect(preservedBarRow?.fees_usd).toBe(9.5);
      const lateBarRow = db
        .query<{ readonly fees_usd: number | null }, [string, number]>(
          "SELECT fees_usd FROM bars WHERE pool = ? AND ts_sec = ?",
        )
        .get(latePool.address, BAR_TS_SEC);
      expect(lateBarRow?.fees_usd).toBeNull();
    } finally {
      db.close();
    }
  });

  it("queues aligned fees when the target bar is missing and drains them later", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      upsertDiscoveredPools(db, [POOL], 5_000);
      expect(
        applyDammPoolObservations(db, [
          {
            address: POOL.address,
            programId: null,
            feeRatePpm: 2_500,
            fees1hUsd: 9.5,
            observedAtMs: BAR_CLOSE_MS + 60_000,
          },
        ]),
      ).toEqual({ poolsRateMatched: 1, barsNewlyFilled: 0, barFeesPending: 1 });

      db.query(
        "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, 1, 2, 0.5, 1.5, 100)",
      ).run(POOL.address, BAR_TS_SEC);
      expect(drainPendingBarFees(db)).toBe(1);
      const barRow = db
        .query<{ readonly fees_usd: number | null }, [string, number]>(
          "SELECT fees_usd FROM bars WHERE pool = ? AND ts_sec = ?",
        )
        .get(POOL.address, BAR_TS_SEC);
      expect(barRow?.fees_usd).toBe(9.5);
      const pending = db
        .query<{ readonly count: number }, []>("SELECT COUNT(*) AS count FROM pending_bar_fees")
        .get();
      expect(pending?.count).toBe(0);
      expect(drainPendingBarFees(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("rejects out-of-range fee values at the write boundary", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      upsertDiscoveredPools(db, [POOL], 5_000);
      db.query(
        "INSERT INTO bars (pool, ts_sec, open, high, low, close, volume_usd) VALUES (?, ?, 1, 2, 0.5, 1.5, 100)",
      ).run(POOL.address, BAR_TS_SEC);
      expect(
        applyDammPoolObservations(db, [
          {
            address: POOL.address,
            programId: null,
            feeRatePpm: 2_000_000,
            fees1hUsd: -5,
            observedAtMs: BAR_CLOSE_MS + 60_000,
          },
          {
            address: POOL.address,
            programId: null,
            feeRatePpm: -1,
            fees1hUsd: Number.NaN,
            observedAtMs: BAR_CLOSE_MS + 60_000,
          },
        ]),
      ).toEqual({ poolsRateMatched: 0, barsNewlyFilled: 0, barFeesPending: 0 });
      const poolRow = db
        .query<{ readonly fee_rate_ppm: number | null }, [string]>(
          "SELECT fee_rate_ppm FROM pools WHERE address = ?",
        )
        .get(POOL.address);
      expect(poolRow?.fee_rate_ppm).toBeNull();
      const barRow = db
        .query<{ readonly fees_usd: number | null }, [string, number]>(
          "SELECT fees_usd FROM bars WHERE pool = ? AND ts_sec = ?",
        )
        .get(POOL.address, BAR_TS_SEC);
      expect(barRow?.fees_usd).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe("DAMM v2 fee-scheduler decay metadata", () => {
  const POOL = {
    address: "SchedulerPool123",
    name: "SNIPE / SOL",
    createdAtMs: 1_800_000_000_000,
    token0Mint: null,
    token1Mint: null,
    geckoReserveUsd: null,
    geckoVolume24hUsd: null,
  };

  function schedulerPayload() {
    return {
      address: POOL.address,
      pool_config: {
        base_fee_pct: 34.977107,
        has_fee_scheduler: true,
        is_fee_scheduler_active: true,
        base_fee_mode: 1,
        activation_type: 1,
        activation_point: 1_800_000_000,
      },
    } as const;
  }

  it("captures current vs steady-state bps and the active decay metadata", () => {
    const observation = parseDammPoolObservation(schedulerPayload(), 1_800_000_000_000 + 3_600_000);
    expect(observation).not.toBeNull();
    expect(observation).toMatchObject({
      feeRatePpm: 349_771,
      feeRateSteadyStatePpm: null,
      feeSchedulerHas: true,
      feeSchedulerActive: true,
      feeSchedulerMode: 1,
      feeSchedulerActivationType: 1,
      feeSchedulerActivationPoint: 1_800_000_000,
      feeSchedulerAgeSeconds: 3_600,
      feeSchedulerSniperTax: true,
    });
  });

  it("publishes a settled scheduler's current rate as the steady-state floor", () => {
    const observation = parseDammPoolObservation(
      {
        address: POOL.address,
        pool_config: {
          base_fee_pct: 1,
          has_fee_scheduler: true,
          is_fee_scheduler_active: false,
          base_fee_mode: 3,
          activation_type: 1,
          activation_point: 1_800_000_000,
        },
      },
      1_800_000_000_000 + 86_400_000,
    );
    expect(observation).toMatchObject({
      feeRatePpm: 10_000,
      feeRateSteadyStatePpm: 10_000,
      feeSchedulerActive: false,
      feeSchedulerMode: 3,
      feeSchedulerSniperTax: false,
    });
  });

  it("keeps a scheduler-enabled pool's steady-state rate unknown when activity is unknown", () => {
    const observation = parseDammPoolObservation(
      {
        address: POOL.address,
        pool_config: {
          base_fee_pct: 5,
          has_fee_scheduler: true,
          activation_type: 1,
          activation_point: 1_799_000_000,
        },
      },
      1_800_000_000_000,
    );
    expect(observation).toMatchObject({
      feeRatePpm: 50_000,
      feeRateSteadyStatePpm: null,
      feeSchedulerHas: true,
      feeSchedulerActive: null,
      feeSchedulerSniperTax: null,
    });
  });

  it("treats a fixed/no-scheduler pool as steady-state and never infers slot age", () => {
    const fixed = parseDammPoolObservation(
      {
        address: POOL.address,
        pool_config: {
          base_fee_pct: 0.25,
          has_fee_scheduler: false,
          is_fee_scheduler_active: false,
          base_fee_mode: 0,
          activation_type: 0,
          activation_point: 361_422_008,
        },
      },
      1_800_000_000_000,
    );
    expect(fixed).toMatchObject({
      feeRatePpm: 2_500,
      feeRateSteadyStatePpm: 2_500,
      feeSchedulerHas: false,
      feeSchedulerActive: false,
      feeSchedulerMode: 0,
      feeSchedulerSniperTax: false,
    });
    // Slot activation has no wall-clock age.
    expect(fixed?.feeSchedulerAgeSeconds ?? null).toBeNull();
  });

  it("persists transient sniper-tax metadata without promoting it to a steady-state rate", () => {
    const db = new Database(":memory:");
    try {
      initializeDatabase(db);
      upsertDiscoveredPools(db, [POOL], 5_000);
      const active = parseDammPoolObservation(schedulerPayload(), 1_800_000_000_000 + 60_000);
      expect(active).not.toBeNull();
      if (active === null) return;
      expect(applyDammPoolObservations(db, [active])).toEqual({
        poolsRateMatched: 1,
        barsNewlyFilled: 0,
        barFeesPending: 0,
      });
      const transient = db
        .query<
          {
            readonly fee_rate_ppm: number | null;
            readonly fee_rate_current_ppm: number | null;
            readonly fee_scheduler_has: number | null;
            readonly fee_scheduler_active: number | null;
            readonly fee_scheduler_mode: number | null;
            readonly fee_scheduler_activation_type: number | null;
            readonly fee_scheduler_activation_point: number | null;
            readonly fee_scheduler_age_seconds: number | null;
            readonly fee_scheduler_sniper_tax: number | null;
          },
          [string]
        >(
          `SELECT fee_rate_ppm, fee_rate_current_ppm, fee_scheduler_has,
             fee_scheduler_active, fee_scheduler_mode,
             fee_scheduler_activation_type, fee_scheduler_activation_point,
             fee_scheduler_age_seconds, fee_scheduler_sniper_tax
           FROM pools WHERE address = ?`,
        )
        .get(POOL.address);
      expect(transient).toEqual({
        fee_rate_ppm: null,
        fee_rate_current_ppm: 349_771,
        fee_scheduler_has: 1,
        fee_scheduler_active: 1,
        fee_scheduler_mode: 1,
        fee_scheduler_activation_type: 1,
        fee_scheduler_activation_point: 1_800_000_000,
        fee_scheduler_age_seconds: 60,
        fee_scheduler_sniper_tax: 1,
      });

      // The decay ends: the current (floor) rate is now steady-state.
      const settled = parseDammPoolObservation(
        {
          address: POOL.address,
          pool_config: {
            base_fee_pct: 1,
            has_fee_scheduler: true,
            is_fee_scheduler_active: false,
            base_fee_mode: 1,
            activation_type: 1,
            activation_point: 1_800_000_000,
          },
        },
        1_800_000_000_000 + 3_600_000,
      );
      expect(settled).not.toBeNull();
      if (settled === null) return;
      expect(applyDammPoolObservations(db, [settled]).poolsRateMatched).toBe(1);
      const settledRow = db
        .query<
          {
            readonly fee_rate_ppm: number | null;
            readonly fee_rate_current_ppm: number | null;
            readonly fee_scheduler_active: number | null;
            readonly fee_scheduler_sniper_tax: number | null;
          },
          [string]
        >(
          `SELECT fee_rate_ppm, fee_rate_current_ppm, fee_scheduler_active,
             fee_scheduler_sniper_tax FROM pools WHERE address = ?`,
        )
        .get(POOL.address);
      expect(settledRow).toEqual({
        fee_rate_ppm: 10_000,
        fee_rate_current_ppm: 10_000,
        fee_scheduler_active: 0,
        fee_scheduler_sniper_tax: 0,
      });

      // A later transient print never downgrades the recorded floor.
      const rearmed = parseDammPoolObservation(schedulerPayload(), 1_800_000_000_000 + 7_200_000);
      expect(rearmed).not.toBeNull();
      if (rearmed === null) return;
      expect(applyDammPoolObservations(db, [rearmed]).poolsRateMatched).toBe(1);
      const rearmedRow = db
        .query<
          {
            readonly fee_rate_ppm: number | null;
            readonly fee_rate_current_ppm: number | null;
          },
          [string]
        >("SELECT fee_rate_ppm, fee_rate_current_ppm FROM pools WHERE address = ?")
        .get(POOL.address);
      expect(rearmedRow).toEqual({ fee_rate_ppm: 10_000, fee_rate_current_ppm: 349_771 });

      // An absent observation erases nothing.
      expect(
        applyDammPoolObservations(db, [
          {
            address: POOL.address,
            programId: null,
            feeRatePpm: null,
            fees1hUsd: null,
            observedAtMs: 1_800_000_000_000 + 10_800_000,
          },
        ]),
      ).toEqual({ poolsRateMatched: 0, barsNewlyFilled: 0, barFeesPending: 0 });
      const unchanged = db
        .query<
          {
            readonly fee_rate_ppm: number | null;
            readonly fee_rate_current_ppm: number | null;
          },
          [string]
        >("SELECT fee_rate_ppm, fee_rate_current_ppm FROM pools WHERE address = ?")
        .get(POOL.address);
      expect(unchanged).toEqual({ fee_rate_ppm: 10_000, fee_rate_current_ppm: 349_771 });
    } finally {
      db.close();
    }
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
