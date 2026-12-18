import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
  DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
  DEFAULT_HOURLY_OHLCV_LIMIT,
  DEFAULT_MINUTE_OHLCV_LIMIT,
  DEFAULT_OHLCV_LIMIT,
  aggregateGeckoOhlcvBars,
  defaultOhlcvLimitForTimeframe,
  parseGeckoOhlcv,
  parseGeckoOhlcvMeta,
  summarizeGeckoOhlcv,
  normalizeGeckoOhlcvToPoolPrice,
  getGeckoPoolOhlcv,
  resetGeckoOhlcvCache,
  type GeckoOhlcvBar,
  type GeckoOhlcvSignals,
} from "../engine/gecko-ohlcv-service.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import { computeSupertrendState } from "../engine/ta-signals.js";

beforeEach(() => {
  resetGeckoOhlcvCache();
  setGeckoRequestIntervalMsForTest(0);
});
afterEach(() => {
  setGeckoRequestIntervalMsForTest(2_100);
});
// Live-verified payload fragment (2026-08-05, pool 54Vp27uLaw4wNLo5n7r4fcC6zLamoQc28xBARjss4EUJ).
// ohlcv_list rows are [unixSeconds, open, high, low, close, volume].
const LIVE_OHLCV = {
  data: {
    id: "7e41c2b9",
    type: "ohlcv_request_response",
    attributes: {
      ohlcv_list: [
        [
          1785888000, 0.043808700040646194, 0.04391338004930444, 0.04306529366056049,
          0.0432089334915276, 1890678.0106959,
        ],
        [
          1785801600, 0.043717860331926095, 0.044177497806156624, 0.042507952190013,
          0.043808700040646194, 4053303.447853192,
        ],
        [
          1785715200, 0.04381447647326329, 0.044499417223687054, 0.0435799522462199,
          0.043717860331926095, 3105739.8974361727,
        ],
        [
          1785628800, 0.04390281345369361, 0.0443945111172234, 0.04358413202194858,
          0.04381447647326329, 2554437.233137032,
        ],
        [
          1785542400, 0.0438431320912166, 0.04432228939524769, 0.042785618516131274,
          0.04390281345369361, 3912004.941657897,
        ],
      ],
    },
  },
  meta: { base: { symbol: "ANTFUN" }, quote: { symbol: "USDT" } },
};

describe("parseGeckoOhlcv", () => {
  it("parses the live-verified payload", () => {
    const bars = parseGeckoOhlcv(LIVE_OHLCV);
    expect(bars.length).toBe(5);
    expect(bars[0]!.timestampSec).toBe(1785888000);
    expect(bars[0]!.open).toBeCloseTo(0.0438087, 6);
    expect(bars[0]!.close).toBeCloseTo(0.0432089, 6);
    expect(bars[0]!.volumeQuote).toBeCloseTo(1890678.01, 1);
  });

  it("preserves the API's newest-first row order in the parsed bars", () => {
    const bars = parseGeckoOhlcv(LIVE_OHLCV);
    // GeckoTerminal returns ohlcv_list newest-first; parsing must preserve
    // that (summarizeGeckoOhlcv normalizes to ascending internally).
    expect(bars[bars.length - 1]!.timestampSec).toBeLessThan(bars[0]!.timestampSec);
    expect(bars[bars.length - 1]!.close).toBeCloseTo(0.0439028, 6);
  });

  it("computes drawdown from the LATEST close even when input is newest-first", () => {
    // Newest bar first (timestamp 3, close 1.25); oldest last (timestamp 1).
    const newestFirst: GeckoOhlcvBar[] = [
      { timestampSec: 3, open: 1.2, high: 1.5, low: 1.1, close: 1.25, volumeQuote: 100 },
      { timestampSec: 2, open: 1.0, high: 1.6, low: 0.9, close: 1.4, volumeQuote: 100 },
      { timestampSec: 1, open: 1.0, high: 2.0, low: 0.8, close: 1.5, volumeQuote: 100 },
    ];
    const s = summarizeGeckoOhlcv(newestFirst);
    // ATH = 2.0 (all highs); latest = the NEWEST close 1.25 → drawdown = 1 - 1.25/2.
    expect(s.latestClose).toBeCloseTo(1.25, 6);
    expect(s.drawdownFromAth).toBeCloseTo(1 - 1.25 / 2, 6);
  });

  it("returns [] for malformed / empty payloads", () => {
    expect(parseGeckoOhlcv(null)).toEqual([]);
    expect(parseGeckoOhlcv({})).toEqual([]);
    expect(parseGeckoOhlcv({ data: {} })).toEqual([]);
    expect(parseGeckoOhlcv({ data: { attributes: {} } })).toEqual([]);
    expect(parseGeckoOhlcv({ data: { attributes: { ohlcv_list: "nope" } } })).toEqual([]);
    expect(parseGeckoOhlcv({ data: { attributes: { ohlcv_list: [] } } })).toEqual([]);
  });

  it("parses response meta base/quote mint addresses (null when absent)", () => {
    expect(parseGeckoOhlcvMeta(LIVE_OHLCV)).toEqual({
      baseTokenAddress: null,
      quoteTokenAddress: null,
    });
    const withMints = {
      ...LIVE_OHLCV,
      meta: {
        base: { symbol: "ANTFUN", address: "BaseMint111" },
        quote: { symbol: "USDT", address: "QuoteMint111" },
      },
    };
    expect(parseGeckoOhlcvMeta(withMints)).toEqual({
      baseTokenAddress: "BaseMint111",
      quoteTokenAddress: "QuoteMint111",
    });
    expect(parseGeckoOhlcvMeta(null)).toEqual({
      baseTokenAddress: null,
      quoteTokenAddress: null,
    });
  });

  it("normalizes token-denominated bars to tokenY-per-tokenX orientation", () => {
    const baseSignals: GeckoOhlcvSignals = {
      ...summarizeGeckoOhlcv([
        { timestampSec: 1, open: 2, high: 5, low: 1, close: 4, volumeQuote: 10 },
        { timestampSec: 2, open: 4, high: 8, low: 2, close: 4, volumeQuote: 20 },
      ]),
      baseTokenAddress: "TOKEN_X",
      quoteTokenAddress: "TOKEN_Y",
    };
    expect(normalizeGeckoOhlcvToPoolPrice(baseSignals, "TOKEN_X", "TOKEN_Y")).toBe(baseSignals);

    const reversed: GeckoOhlcvSignals = {
      bars: [
        { timestampSec: 1, open: 0.5, high: 1, low: 0.2, close: 0.25, volumeQuote: 10 },
        { timestampSec: 2, open: 0.25, high: 0.5, low: 0.125, close: 0.25, volumeQuote: 20 },
      ],
      atlHigh: 1,
      latestClose: 0.25,
      drawdownFromAth: 0.75,
      dailyReturnStddev: 0,
      totalVolumeQuote: 30,
      barCount: 2,
      baseTokenAddress: "TOKEN_Y",
      quoteTokenAddress: "TOKEN_X",
    };
    const normalized = normalizeGeckoOhlcvToPoolPrice(reversed, "TOKEN_X", "TOKEN_Y");
    expect(normalized).not.toBeNull();
    expect(normalized!.baseTokenAddress).toBe("TOKEN_X");
    expect(normalized!.quoteTokenAddress).toBe("TOKEN_Y");
    // Inverse of 0.25 is 4; inverted high 1/0.125 = 8, low 1/0.5 = 2,
    // open 1/0.5 = 2; latest close = 4.
    expect(normalized!.latestClose).toBeCloseTo(4, 10);
    expect(normalized!.atlHigh).toBeCloseTo(8, 10);
    expect(normalized!.bars[0]).toMatchObject({
      timestampSec: 1,
      close: 4,
      high: 5,
      low: 1,
    });
    expect(normalized!.bars[0]!.open).toBeCloseTo(2, 10);
  });

  it("treats mismatched or missing returned mints as unknown (fail-closed)", () => {
    const baseSignals: GeckoOhlcvSignals = {
      ...summarizeGeckoOhlcv([
        { timestampSec: 1, open: 2, high: 5, low: 1, close: 4, volumeQuote: 10 },
      ]),
      baseTokenAddress: "TOKEN_X",
      quoteTokenAddress: "OTHER",
    };
    expect(normalizeGeckoOhlcvToPoolPrice(baseSignals, "TOKEN_X", "TOKEN_Y")).toBeNull();
    expect(normalizeGeckoOhlcvToPoolPrice(baseSignals, "TOKEN_Y", "TOKEN_X")).toBeNull();
    const noMeta: GeckoOhlcvSignals = {
      ...summarizeGeckoOhlcv([
        { timestampSec: 1, open: 2, high: 5, low: 1, close: 4, volumeQuote: 10 },
      ]),
    };
    expect(normalizeGeckoOhlcvToPoolPrice(noMeta, "TOKEN_X", "TOKEN_Y")).toBeNull();
    expect(normalizeGeckoOhlcvToPoolPrice(baseSignals, "", "TOKEN_Y")).toBeNull();
    expect(normalizeGeckoOhlcvToPoolPrice(baseSignals, "TOKEN_X", "TOKEN_X")).toBeNull();
  });

  it("drops bars with non-positive close", () => {
    const raw = {
      data: {
        attributes: {
          ohlcv_list: [
            [1, 1, 2, 0, 0, 100],
            [2, 1, 2, 0.5, 1.5, 100],
          ],
        },
      },
    };
    const bars = parseGeckoOhlcv(raw);
    expect(bars.length).toBe(1);
    expect(bars[0]!.close).toBe(1.5);
  });
});

describe("summarizeGeckoOhlcv", () => {
  const bars: GeckoOhlcvBar[] = [
    { timestampSec: 1, open: 1, high: 2, low: 0.8, close: 1.5, volumeQuote: 100 },
    { timestampSec: 2, open: 1.5, high: 1.6, low: 1.0, close: 1.2, volumeQuote: 200 },
    { timestampSec: 3, open: 1.2, high: 1.3, low: 1.1, close: 1.25, volumeQuote: 300 },
  ];

  it("computes ATH, latest close, and drawdown", () => {
    const s = summarizeGeckoOhlcv(bars);
    expect(s.atlHigh).toBe(2);
    expect(s.latestClose).toBe(1.25);
    expect(s.drawdownFromAth).toBeCloseTo(1 - 1.25 / 2, 6);
  });

  it("computes daily-return stddev and total volume", () => {
    const s = summarizeGeckoOhlcv(bars);
    expect(s.totalVolumeQuote).toBe(600);
    expect(s.barCount).toBe(3);
    expect(s.dailyReturnStddev).toBeGreaterThan(0);
  });

  it("returns zeros for empty series", () => {
    const s = summarizeGeckoOhlcv([]);
    expect(s.atlHigh).toBe(0);
    expect(s.latestClose).toBe(0);
    expect(s.drawdownFromAth).toBe(0);
    expect(s.dailyReturnStddev).toBe(0);
    expect(s.totalVolumeQuote).toBe(0);
    expect(s.barCount).toBe(0);
  });

  it("clamps drawdown to >= 0 (never negative from a weird ATH/close)", () => {
    const s = summarizeGeckoOhlcv([
      { timestampSec: 1, open: 1, high: 1, low: 1, close: 2, volumeQuote: 1 },
    ]);
    expect(s.drawdownFromAth).toBe(0);
  });
});

describe("getGeckoPoolOhlcv", () => {
  it("returns null on HTTP error (fail-open)", async () => {
    const fetchImpl = async () => new Response("{}", { status: 404 });
    const result = await getGeckoPoolOhlcv("pool", { fetchImpl });
    expect(result).toBeNull();
  });

  it("returns null on unparseable body", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ data: {} }), { status: 200 });
    const result = await getGeckoPoolOhlcv("pool", { fetchImpl });
    expect(result).toBeNull();
  });

  it("returns derived signals on a valid payload", async () => {
    const fetchImpl = async () => new Response(JSON.stringify(LIVE_OHLCV), { status: 200 });
    const result = await getGeckoPoolOhlcv("pool", { fetchImpl });
    expect(result).not.toBeNull();
    expect(result!.barCount).toBe(5);
    expect(result!.atlHigh).toBeCloseTo(0.044499417223687054, 6);
  });

  it("hits the day?limit endpoint", async () => {
    let calledUrl = "";
    const fetchImpl = async (input: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      calledUrl = String(input as unknown);
      return new Response(
        JSON.stringify({ data: { attributes: { ohlcv_list: [[1, 1, 2, 0.5, 1.5, 10]] } } }),
        { status: 200 },
      );
    };
    await getGeckoPoolOhlcv("abc", { fetchImpl, baseUrl: "https://x.example/api/v2", limit: 60 });
    expect(calledUrl).toContain("/networks/solana/pools/abc/ohlcv/day?limit=60");
  });

  it("requests token-denominated candles with currency=token and carries mint meta", async () => {
    const urls: string[] = [];
    const payload = {
      data: { attributes: { ohlcv_list: [[1, 1, 2, 0.5, 1.5, 10]] } },
      meta: {
        base: { address: "TOKEN_X_MINT" },
        quote: { address: "TOKEN_Y_MINT" },
      },
    };
    const fetchImpl = async (input: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      urls.push(String(input as unknown));
      return new Response(JSON.stringify(payload), { status: 200 });
    };
    const result = await getGeckoPoolOhlcv("pool-meta", {
      fetchImpl,
      baseUrl: "https://x.example/api/v2",
      timeframe: "hour",
      limit: 60,
      currency: "token",
    });
    expect(result).not.toBeNull();
    expect(result!.baseTokenAddress).toBe("TOKEN_X_MINT");
    expect(result!.quoteTokenAddress).toBe("TOKEN_Y_MINT");
    expect(urls[0]).toContain("/ohlcv/hour?limit=60&currency=token");
  });

  it("BR25b trims intraday defaults to the Supertrend warm-up lookbacks", () => {
    expect(DEFAULT_OHLCV_LIMIT).toBe(180);
    expect(DEFAULT_HOURLY_OHLCV_LIMIT).toBe(36);
    expect(DEFAULT_MINUTE_OHLCV_LIMIT).toBe(180);
    expect(defaultOhlcvLimitForTimeframe("day")).toBe(180);
    expect(defaultOhlcvLimitForTimeframe("hour")).toBe(36);
    expect(defaultOhlcvLimitForTimeframe("minute")).toBe(180);
  });

  it("BR28 requests native 15m aggregate candles with aggregate before limit and distinct cache slots", async () => {
    const urls: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      urls.push(String(input as unknown));
      return new Response(JSON.stringify(LIVE_OHLCV), { status: 200 });
    };
    const fifteenMin = await getGeckoPoolOhlcv("agg-pool", {
      fetchImpl,
      baseUrl: "https://x.example/api/v2",
      timeframe: "minute",
      aggregate: DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
      limit: DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
      currency: "token",
    });
    const hourly = await getGeckoPoolOhlcv("agg-pool", {
      fetchImpl,
      baseUrl: "https://x.example/api/v2",
      timeframe: "hour",
      limit: DEFAULT_HOURLY_OHLCV_LIMIT,
    });
    const cached = await getGeckoPoolOhlcv("agg-pool", {
      fetchImpl,
      baseUrl: "https://x.example/api/v2",
      timeframe: "minute",
      aggregate: DEFAULT_FIFTEEN_MIN_OHLCV_AGGREGATE,
      limit: DEFAULT_FIFTEEN_MIN_OHLCV_LIMIT,
      currency: "token",
    });
    expect(fifteenMin).not.toBeNull();
    expect(hourly).not.toBeNull();
    expect(cached).toBe(fifteenMin);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("/ohlcv/minute?aggregate=15&limit=36&currency=token");
    expect(urls[1]).toContain("/ohlcv/hour?limit=36");
  });

  it("BR25b hour/minute requests without an explicit limit use the trimmed counts", async () => {
    const urls: string[] = [];
    const fetchImpl = async (input: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      urls.push(String(input as unknown));
      return new Response(JSON.stringify(LIVE_OHLCV), { status: 200 });
    };
    await getGeckoPoolOhlcv("trim-hour", {
      fetchImpl,
      baseUrl: "https://x.example/api/v2",
      timeframe: "hour",
    });
    await getGeckoPoolOhlcv("trim-minute", {
      fetchImpl,
      baseUrl: "https://x.example/api/v2",
      timeframe: "minute",
    });
    expect(urls[0]).toContain("/ohlcv/hour?limit=36");
    expect(urls[1]).toContain("/ohlcv/minute?limit=180");
  });

  it("BR25b trimmed intraday series still satisfy every Supertrend timeframe warm-up", () => {
    const base = 1_800_000_000; // divisible by 900 and 7200
    function makeBars(count: number, stepSec: number): GeckoOhlcvBar[] {
      return Array.from({ length: count }, (_, i) => {
        const close = 100 + Math.sin(i / 3) * 2 + i * 0.05;
        return {
          timestampSec: base + i * stepSec,
          open: close - 0.1,
          high: close + 0.4,
          low: close - 0.5,
          close,
          volumeQuote: 1000 + i,
        };
      });
    }
    const minuteBars = makeBars(DEFAULT_MINUTE_OHLCV_LIMIT, 60);
    const fifteenMinute = aggregateGeckoOhlcvBars(minuteBars, 900);
    expect(fifteenMinute.length).toBeGreaterThanOrEqual(11);
    expect(
      computeSupertrendState(
        fifteenMinute.map((b) => b.close),
        fifteenMinute.map((b) => b.high),
        fifteenMinute.map((b) => b.low),
      ),
    ).not.toBeNull();

    const hourlyBars = makeBars(DEFAULT_HOURLY_OHLCV_LIMIT, 3600);
    const twoHour = aggregateGeckoOhlcvBars(hourlyBars, 7_200);
    expect(hourlyBars.length).toBeGreaterThanOrEqual(11);
    expect(twoHour.length).toBeGreaterThanOrEqual(11);
    expect(
      computeSupertrendState(
        hourlyBars.map((b) => b.close),
        hourlyBars.map((b) => b.high),
        hourlyBars.map((b) => b.low),
      ),
    ).not.toBeNull();
    expect(
      computeSupertrendState(
        twoHour.map((b) => b.close),
        twoHour.map((b) => b.high),
        twoHour.map((b) => b.low),
      ),
    ).not.toBeNull();
  });

  it("keeps USD and token-denominated cache entries separate", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify(LIVE_OHLCV), { status: 200 });
    };
    await getGeckoPoolOhlcv("mixed-cache-pool", { fetchImpl });
    await getGeckoPoolOhlcv("mixed-cache-pool", { fetchImpl, currency: "token" });
    await getGeckoPoolOhlcv("mixed-cache-pool", { fetchImpl });
    await getGeckoPoolOhlcv("mixed-cache-pool", { fetchImpl, currency: "token" });
    expect(calls).toBe(2);
  });

  it("serves a fresh last-good series from cache without re-fetching", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify(LIVE_OHLCV), { status: 200 });
    };
    await getGeckoPoolOhlcv("cached-pool", { fetchImpl });
    const second = await getGeckoPoolOhlcv("cached-pool", { fetchImpl });
    expect(second).not.toBeNull();
    expect(calls).toBe(1);
  });

  it("reuses the stale last-good series when a later fetch fails (#154)", async () => {
    const ok = async () => new Response(JSON.stringify(LIVE_OHLCV), { status: 200 });
    await getGeckoPoolOhlcv("stale-pool", { fetchImpl: ok });
    const failing = async () => new Response("{}", { status: 429 });
    const result = await getGeckoPoolOhlcv("stale-pool", {
      fetchImpl: failing,
      cacheTtlMs: 0, // force the cached series stale so the fetch runs
    });
    expect(result).not.toBeNull();
    expect(result!.barCount).toBe(5);
  });

  it("does not re-fetch a pool inside its backoff window", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response("{}", { status: 500 });
    };
    await getGeckoPoolOhlcv("backoff-pool", { fetchImpl });
    const second = await getGeckoPoolOhlcv("backoff-pool", { fetchImpl });
    expect(second).toBeNull();
    expect(calls).toBe(1);
  });

  it("opens a process-wide 429 cooldown so later pools fail fast", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response("{}", { status: 429 });
    };
    await getGeckoPoolOhlcv("first-429-pool", { fetchImpl });
    const second = await getGeckoPoolOhlcv("second-after-429-pool", { fetchImpl });
    expect(second).toBeNull();
    expect(calls).toBe(1);
  });

  it("rechecks the 429 cooldown after waiting for a pacing slot", async () => {
    setGeckoRequestIntervalMsForTest(40);
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response("{}", { status: 429 });
    };
    try {
      const [first, second] = await Promise.all([
        getGeckoPoolOhlcv("cooldown-first-pool", { fetchImpl, cacheTtlMs: 0 }),
        getGeckoPoolOhlcv("cooldown-second-pool", { fetchImpl, cacheTtlMs: 0 }),
      ]);
      expect(first).toBeNull();
      expect(second).toBeNull();
      expect(calls).toBe(1);
    } finally {
      setGeckoRequestIntervalMsForTest(0);
    }
  });
});
