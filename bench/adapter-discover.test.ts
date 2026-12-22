import { describe, it, expect, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import {
  buildMeteoraDiscoveryPageUrl,
  selectRecurringDiscoveryPage,
} from "../engine/discovery-policy.js";
import type { DiscoverPoolsError } from "../engine/errors.js";

function buildAdapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://api.mainnet.helius-rpc.com",
      solanaRpcFallbackUrl: "",
      enablePoolDiscovery: true,
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      updateGithubRepo: "irfndi/prism-liquidity-agent",
      ...overrides,
    }),
  );
  // AuditLive requires DbService — use Layer.provide (not merge) so the dep
  // is wired transitively into the merged harness below.
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  const withDeps = Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  );
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return withDeps as Layer.Layer<AdapterService, never, never>;
}

async function runDiscover(layer: Layer.Layer<AdapterService, never, never>) {
  const program = Effect.gen(function* () {
    const adapter = yield* AdapterService;
    return yield* adapter.discoverPools();
  });
  return Effect.runPromise(Effect.provide(program, layer));
}

const DEFAULT_SERVER_BOUNDS =
  "fee_tvl_ratio_24h>=0.0678082192 && volume_tvl_ratio_24h>=1.98 && volume_tvl_ratio_24h<=5050";

async function runRecurringDiscover(layer: Layer.Layer<AdapterService, never, never>) {
  const program = Effect.gen(function* () {
    const adapter = yield* AdapterService;
    const first = yield* adapter.discoverPools(0);
    const second = yield* adapter.discoverPools(1);
    return { first, second };
  });
  return Effect.runPromise(Effect.provide(program, layer));
}

async function runOneShotThenRecurringDiscover(layer: Layer.Layer<AdapterService, never, never>) {
  const program = Effect.gen(function* () {
    const adapter = yield* AdapterService;
    yield* adapter.discoverPools();
    return yield* adapter.discoverPools(1);
  });
  return Effect.runPromise(Effect.provide(program, layer));
}

async function runDiscoverFlip(
  layer: Layer.Layer<AdapterService, never, never>,
): Promise<DiscoverPoolsError> {
  const program = Effect.gen(function* () {
    const adapter = yield* AdapterService;
    return yield* adapter.discoverPools();
  });
  return Effect.runPromise(Effect.flip(Effect.provide(program, layer)));
}
/** Normalize a fetch input to its string URL for assertions. */
function asFetchUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : input instanceof URL ? input.href : input;
}

describe("AdapterService.discoverPools", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns parsed pools when the API responds 200 with the official envelope shape", async () => {
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({
            total: 2,
            pages: 1,
            current_page: 1,
            page_size: 2,
            data: [
              {
                address: "Pool111111111111111111111111111111111111111",
                name: "SOL-USDC",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: 200_000,
                apr: 60,
                volume: { "24h": 50_000 },
                fees: { "24h": 500 },
                is_blacklisted: false,
              },
              {
                address: "Pool222222222222222222222222222222222222222",
                name: "USDC-USDT",
                token_x: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                token_y: { address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB" },
                pool_config: { bin_step: 20 },
                tvl: 1_000_000,
                apr: 120,
                volume: { "24h": 200_000 },
                fees: { "24h": 2_000 },
                is_blacklisted: false,
              },
              {
                address: "Pool333333333333333333333333333333333333333",
                name: "LAUNCHPAD-TOKEN",
                token_x: { address: "LaunchpadToken111111111111111111111111111111" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 20 },
                tvl: 2_000_000,
                apr: 120,
                volume: { "24h": 200_000 },
                fees: { "24h": 2_000 },
                is_blacklisted: false,
                launchpad: "pump.fun",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    try {
      const layer = buildAdapterLayer({ discoveryMinTvlUsd: 100_000 });
      const result = await runDiscover(layer);
      if (Array.isArray(result)) {
        // Launchpad pools are NOT blanket-dropped: the gates adjudicate them
        // downstream, so discovery returns all three valid rows.
        expect(result).toHaveLength(3);
        expect(result.map((p) => p.address)).toContain(
          "Pool333333333333333333333333333333333333333",
        );
        expect(result[0]?.address).toBe("Pool111111111111111111111111111111111111111");
        expect(result[0]?.binStep).toBe(10);
        expect(result[0]?.tokenX).toBe("So11111111111111111111111111111111111111112");
        expect(result[0]?.tokenY).toBe("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
        expect(result[0]?.volume24hUsd).toBe(50_000);
        expect(result[0]?.fees24hUsd).toBe(500);
        expect(result[0]?.tvlUsd).toBe(200_000);
        expect(result[0]?.apr).toBe(60);
      } else {
        expect.fail(`Expected array result, got tagged failure: ${JSON.stringify(result)}`);
      }
    } finally {
      restore();
    }
  });

  it("rejects a flat array response (the legacy /pair/all shape) as a non-envelope", async () => {
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify([
            {
              address: "Pool1",
              bin_step: 10,
              base_mint: "X",
              quote_mint: "Y",
              tvl: 1000,
              volume_24h: 1,
              fees_24h: 1,
              apr: 1,
            },
          ]),
          { status: 200 },
        ),
    );
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("envelope");
    } finally {
      restore();
    }
  });

  it("surfaces an explicit failure when the API responds 404 (not silently empty)", async () => {
    const restore = mockFetch(async () => new Response("not found", { status: 404 }));
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("404");
    } finally {
      restore();
    }
  });

  it("surfaces an explicit failure when the API responds 500 (not silently empty)", async () => {
    const restore = mockFetch(async () => new Response("server error", { status: 500 }));
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("500");
    } finally {
      restore();
    }
  });

  it("surfaces an explicit failure when the response body is not valid JSON", async () => {
    const restore = mockFetch(
      async () =>
        new Response("not json at all", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    );
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("json");
    } finally {
      restore();
    }
  });

  it("surfaces an explicit failure when the response body is JSON but not an array", async () => {
    const restore = mockFetch(
      async () =>
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 200,
        }),
    );
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("envelope");
    } finally {
      restore();
    }
  });

  it("surfaces an explicit failure when fetch throws a network error", async () => {
    const restore = mockFetch(async () => {
      throw new Error("ENOTFOUND dlmm-api.meteora.ag");
    });
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("network error");
    } finally {
      restore();
    }
  });

  it("the error carries a typed _tag field DiscoverPoolsError so callers can branch on it", async () => {
    const restore = mockFetch(async () => new Response("not found", { status: 404 }));
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message).toBeTypeOf("string");
      expect((err.message ?? "").toLowerCase()).toContain("404");
    } finally {
      restore();
    }
  });

  it("uses the URL from config.meteoraPoolsUrl (not a hardcoded process.env read)", async () => {
    let requestedUrl = "";
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrl = asFetchUrl(input);
      return new Response(
        JSON.stringify({ total: 0, pages: 0, current_page: 1, page_size: 0, data: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    try {
      const layer = buildAdapterLayer({
        meteoraPoolsUrl: "https://my-mock-api.example.com/pools",
      });
      await runDiscover(layer);
      expect(requestedUrl).toBe("https://my-mock-api.example.com/pools");
    } finally {
      restore();
    }
  });

  it("falls back to the default URL when config.meteoraPoolsUrl is an empty string", async () => {
    let requestedUrl = "";
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrl = asFetchUrl(input);
      return new Response(
        JSON.stringify({ total: 0, pages: 0, current_page: 1, page_size: 0, data: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    try {
      const layer = buildAdapterLayer({ meteoraPoolsUrl: "" });
      await runDiscover(layer);
      expect(requestedUrl).toBe(
        "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc",
      );
    } finally {
      restore();
    }
  });

  it("drops pool objects with invalid shape and returns the valid ones (with a logged warning)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({
            total: 3,
            pages: 1,
            current_page: 1,
            page_size: 3,
            data: [
              {
                address: "PoolValid11111111111111111111111111111111111",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: 200_000,
                apr: 60,
                volume: { "24h": 50_000 },
                fees: { "24h": 500 },
                is_blacklisted: false,
              },
              {
                address: "PoolMissingFields111111111111111111111111111111",
              },
              {
                address: "PoolWrongTypes11111111111111111111111111111111",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: "not a number",
                apr: 60,
                volume: { "24h": 50_000 },
                fees: { "24h": 500 },
                is_blacklisted: false,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    try {
      const layer = buildAdapterLayer();
      const result = await runDiscover(layer);
      expect(Array.isArray(result)).toBe(true);
      expect(result).toHaveLength(1);
      expect(result[0]?.address).toBe("PoolValid11111111111111111111111111111111111");
      const malformedPoolWarning = warnSpy.mock.calls.find((call) =>
        String(call[0]).includes("some pool objects had invalid shape"),
      );
      expect(malformedPoolWarning).toBeDefined();
      expect(malformedPoolWarning?.[1]).toMatchObject({ dropped: 2, kept: 1, total: 3, pages: 1 });
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it("fails with DiscoverPoolsError when the envelope is valid but ALL pool objects have invalid shape (P2 schema-error guard)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({
            total: 2,
            pages: 1,
            current_page: 1,
            page_size: 2,
            data: [{ address: "Bad1" }, { address: "Bad2" }],
          }),
          { status: 200 },
        ),
    );
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("none matched the expected shape");
      const malformedPoolWarning = warnSpy.mock.calls.find((call) =>
        String(call[0]).includes("ALL pool objects had invalid shape"),
      );
      expect(malformedPoolWarning).toBeDefined();
      expect(malformedPoolWarning?.[1]).toMatchObject({ dropped: 2, kept: 0, total: 2, pages: 1 });
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it("does NOT trigger the all-fail guard when the envelope has an empty data array (zero pools is fine)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({ total: 0, pages: 0, current_page: 1, page_size: 0, data: [] }),
          { status: 200 },
        ),
    );
    try {
      const layer = buildAdapterLayer();
      const result = await runDiscover(layer);
      expect(result).toEqual([]);
      const allFailWarn = warnSpy.mock.calls.find((call) =>
        String(call[0]).includes("ALL pool objects had invalid shape"),
      );
      expect(allFailWarn).toBeUndefined();
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it("drops pools where volume['24h'] is not a number (gap 1 regression)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({
            total: 2,
            pages: 1,
            current_page: 1,
            page_size: 2,
            data: [
              {
                address: "PoolValid11111111111111111111111111111111111",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: 200_000,
                apr: 60,
                volume: { "24h": 50_000 },
                fees: { "24h": 500 },
                is_blacklisted: false,
              },
              {
                address: "PoolBadVolume11111111111111111111111111111111",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: 200_000,
                apr: 60,
                volume: { "24h": "not a number" },
                fees: { "24h": 500 },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    try {
      const layer = buildAdapterLayer();
      const result = await runDiscover(layer);
      expect(result).toHaveLength(1);
      expect(result[0]?.address).toBe("PoolValid11111111111111111111111111111111111");
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it("drops pools where fees['24h'] is not a number (gap 1 regression)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({
            total: 2,
            pages: 1,
            current_page: 1,
            page_size: 2,
            data: [
              {
                address: "PoolValid11111111111111111111111111111111111",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: 200_000,
                apr: 60,
                volume: { "24h": 50_000 },
                fees: { "24h": 500 },
                is_blacklisted: false,
              },
              {
                address: "PoolBadFees111111111111111111111111111111111",
                token_x: { address: "So11111111111111111111111111111111111111112" },
                token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
                pool_config: { bin_step: 10 },
                tvl: 200_000,
                apr: 60,
                volume: { "24h": 50_000 },
                fees: { "24h": null },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    try {
      const layer = buildAdapterLayer();
      const result = await runDiscover(layer);
      expect(result).toHaveLength(1);
      expect(result[0]?.address).toBe("PoolValid11111111111111111111111111111111111");
    } finally {
      restore();
      warnSpy.mockRestore();
    }
  });

  it("requires a boolean Data API blacklist flag at the discovery boundary", async () => {
    const base = {
      token_x: { address: "So11111111111111111111111111111111111111112" },
      token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
      pool_config: { bin_step: 10 },
      tvl: 200_000,
      apr: 60,
      volume: { "24h": 50_000 },
      fees: { "24h": 500 },
    };
    const restore = mockFetch(
      async () =>
        new Response(
          JSON.stringify({
            total: 4,
            pages: 1,
            current_page: 1,
            page_size: 4,
            data: [
              {
                ...base,
                address: "BlacklistedTrue1111111111111111111111111111",
                is_blacklisted: true,
              },
              {
                ...base,
                address: "BlacklistedFalse111111111111111111111111111",
                is_blacklisted: false,
              },
              {
                ...base,
                address: "MalformedFlag11111111111111111111111111111",
                is_blacklisted: "true",
              },
              { ...base, address: "MissingFlag1111111111111111111111111111111" },
            ],
          }),
          { status: 200 },
        ),
    );

    try {
      const result = await runDiscover(buildAdapterLayer());
      expect(result.map((pool) => [pool.address, pool.isBlacklisted])).toEqual([
        ["BlacklistedTrue1111111111111111111111111111", true],
        ["BlacklistedFalse111111111111111111111111111", false],
      ]);
    } finally {
      restore();
    }
  });

  it("maps an AbortError from fetch to a DiscoverPoolsError (gap 2 fetch timeout)", async () => {
    const restore = mockFetch(async () => {
      const err = new Error("The operation was aborted");
      err.name = "AbortError";
      throw err;
    });
    try {
      const layer = buildAdapterLayer();
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const err = (await runDiscoverFlip(layer)) as { _tag?: string; message?: string };
      expect(err._tag).toBe("DiscoverPoolsError");
      expect(err.message?.toLowerCase()).toContain("network error");
    } finally {
      restore();
    }
  });
});

describe("Meteora discovery pagination", () => {
  it("uses the API page count to rotate AdapterLive discovery requests", async () => {
    // Given
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      const requested = new URL(asFetchUrl(input)).searchParams;
      return new Response(
        JSON.stringify({
          total: 3,
          pages: 3,
          current_page: Number(requested.get("page") ?? 1),
          page_size: Number(requested.get("page_size") ?? 1000),
          data: [],
        }),
        { status: 200 },
      );
    });

    try {
      await runRecurringDiscover(
        buildAdapterLayer({
          meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
        }),
      );
      // BR6: discovery pages capped at 100 rows (consumers keep ≤50).
      expect(requestedUrls).toEqual([
        "https://example.test/pools?filter_by=is_blacklisted%3Dfalse&page=1&page_size=100",
        "https://example.test/pools?filter_by=is_blacklisted%3Dfalse&page=2&page_size=100",
      ]);
    } finally {
      restore();
    }
  });

  it("discoverPoolsTopPages requests the BR1-derived page size on both axes", async () => {
    // Given: a large universe (total > page size) records every page URL.
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({ total: 500, pages: 5, current_page: 1, page_size: 150, data: [] }),
        { status: 200 },
      );
    });

    try {
      // When: 2 pages at the derived size for topK 30 (150).
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverPoolsTopPages!(2, 150);
      });
      await Effect.runPromise(
        Effect.provide(
          program,
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
          }),
        ),
      );

      // Then: 2 pages × 2 axes + 1 creation-axis page (AX-X), each page_size=150.
      expect(requestedUrls).toHaveLength(5);
      for (const url of requestedUrls) {
        expect(new URL(url).searchParams.get("page_size")).toBe("150");
        // R7/BR31: server-side TVL + market-gate fee/turnover bounds pushed
        // into filter_by (no dust/unqualified rows over wire).
        expect(new URL(url).searchParams.get("filter_by")).toBe(
          `is_blacklisted=false && tvl>=250000 && ${DEFAULT_SERVER_BOUNDS}`,
        );
      }
      const sorts = requestedUrls.map((u) => new URL(u).searchParams.get("sort_by"));
      expect(sorts.filter((s) => s === "tvl:desc")).toHaveLength(2);
      expect(sorts.filter((s) => s === "fee_tvl_ratio_24h:desc")).toHaveLength(2);
      expect(sorts.filter((s) => s === "pool_created_at:desc")).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("stops after page 1 when the envelope total fits one page (BR32)", async () => {
    const requestedUrls: string[] = [];
    const poolAddress = (index: number) =>
      `ShortCircuitPool${index}1111111111111111111111111111`.slice(0, 44);
    const poolRow = (index: number) => ({
      address: poolAddress(index),
      name: "SOL-USDC",
      token_x: { address: "So11111111111111111111111111111111111111112" },
      token_y: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" },
      pool_config: { bin_step: 10 },
      tvl: 200_000,
      apr: 60,
      volume: { "24h": 50_000 },
      fees: { "24h": 500 },
      is_blacklisted: false,
    });
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({
          total: 2,
          pages: 1,
          current_page: 1,
          page_size: 100,
          data: [poolRow(1), poolRow(2)],
        }),
        { status: 200 },
      );
    });
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverPoolsTopPages!(3, 100);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
          }),
        ),
      );
      expect(result.map((pool) => pool.address)).toEqual([poolAddress(1), poolAddress(2)]);
      // One HTTP page request — no fee/created/trailing pages.
      expect(requestedUrls).toHaveLength(1);
      expect(new URL(requestedUrls[0]!).searchParams.get("sort_by")).toBe("tvl:desc");
    } finally {
      restore();
    }
  });

  it("trims trailing pages to ceil(total / page_size) when total exceeds one page", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({
          total: 150,
          pages: 2,
          current_page: Number(new URL(asFetchUrl(input)).searchParams.get("page") ?? 1),
          page_size: 100,
          data: [],
        }),
        { status: 200 },
      );
    });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverPoolsTopPages!(3, 100);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
          }),
        ),
      );
      // tvl pages 1+2 (first page already fetched), fee pages 1+2, created
      // page 1 -> 5 requests (page 3 on both axes is empty and skipped).
      expect(requestedUrls).toHaveLength(5);
      const pages = requestedUrls.map((url) => new URL(url).searchParams.get("page"));
      expect(pages.filter((page) => page === "3")).toHaveLength(0);
      expect(pages.filter((page) => page === "2")).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("appends an explicit min-TVL floor while preserving operator filters", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({ total: 0, pages: 0, current_page: 1, page_size: 0, data: [] }),
        { status: 200 },
      );
    });
    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverPoolsTopPages!(1, 100, 30_000);
      });
      await Effect.runPromise(
        Effect.provide(
          program,
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
          }),
        ),
      );
      expect(requestedUrls).toHaveLength(1);
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        `is_blacklisted=false && tvl>=30000 && ${DEFAULT_SERVER_BOUNDS}`,
      );
    } finally {
      restore();
    }
  });

  it("does not duplicate or override an operator-supplied tvl filter", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({ total: 0, pages: 0, current_page: 1, page_size: 0, data: [] }),
        { status: 200 },
      );
    });
    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverPoolsTopPages!(1, 100, 30_000);
      });
      await Effect.runPromise(
        Effect.provide(
          program,
          buildAdapterLayer({
            meteoraPoolsUrl:
              "https://example.test/pools?filter_by=tvl>50000%20%26%26%20is_blacklisted=false",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
          }),
        ),
      );
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        `tvl>50000 && is_blacklisted=false && ${DEFAULT_SERVER_BOUNDS}`,
      );
    } finally {
      restore();
    }
  });

  it("emits the configured 250-row page size on both axes", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({ total: 500, pages: 2, current_page: 1, page_size: 250, data: [] }),
        { status: 200 },
      );
    });

    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverPoolsTopPages!(1, 250);
      });
      await Effect.runPromise(Effect.provide(program, buildAdapterLayer()));
      expect(requestedUrls).toHaveLength(3);
      for (const url of requestedUrls) {
        expect(new URL(url).searchParams.get("page_size")).toBe("250");
      }
    } finally {
      restore();
    }
  });

  it("clamps a fractional positive page size to one in emitted URLs", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(
        JSON.stringify({ total: 5, pages: 5, current_page: 1, page_size: 1, data: [] }),
        { status: 200 },
      );
    });

    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverPoolsTopPages!(1, 0.5);
      });
      await Effect.runPromise(Effect.provide(program, buildAdapterLayer()));
      expect(requestedUrls).toHaveLength(3);
      for (const url of requestedUrls) {
        expect(new URL(url).searchParams.get("page_size")).toBe("1");
      }
    } finally {
      restore();
    }
  });

  it("keeps one-shot 1000-row pagination out of recurring 100-row rotation state", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const urlText = asFetchUrl(input);
      requestedUrls.push(urlText);
      const params = new URL(urlText).searchParams;
      const pageSize = Number(params.get("page_size") ?? 1000);
      return new Response(
        JSON.stringify({
          total: 20_000,
          pages: pageSize === 1000 ? 20 : 200,
          current_page: Number(params.get("page") ?? 1),
          page_size: pageSize,
          data: [],
        }),
        { status: 200 },
      );
    });

    try {
      await runOneShotThenRecurringDiscover(
        buildAdapterLayer({ meteoraPoolsUrl: "https://example.test/pools?page_size=1000" }),
      );
      expect(requestedUrls).toHaveLength(2);
      expect(new URL(requestedUrls[0]!).searchParams.get("page_size")).toBe("1000");
      expect(new URL(requestedUrls[1]!).searchParams.get("page")).toBe("1");
      expect(new URL(requestedUrls[1]!).searchParams.get("page_size")).toBe("100");
    } finally {
      restore();
    }
  });

  it("rotates discovery pages deterministically across recurring scans", () => {
    // Given
    const pageCount = 3;

    // When
    const pages = [0, 1, 2, 3, 4].map((scanOrdinal) =>
      selectRecurringDiscoveryPage({ scanOrdinal, pageCount }),
    );

    // Then
    expect(pages).toEqual([1, 2, 3, 1, 2]);
  });

  it("preserves Meteora filters while replacing page pagination parameters", () => {
    // Given
    const baseUrl =
      "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";

    // When
    const pageUrl = buildMeteoraDiscoveryPageUrl({ baseUrl, page: 2, pageSize: 50 });

    // Then
    expect(pageUrl).toBe(
      "https://dlmm.datapi.meteora.ag/pools?page=2&page_size=50&filter_by=is_blacklisted%3Dfalse&sort_by=tvl%3Adesc",
    );
  });

  it("fails closed on malformed page metadata instead of inventing a page", () => {
    // Given
    const malformedPageCount = 0;

    // When
    const page = selectRecurringDiscoveryPage({ scanOrdinal: 0, pageCount: malformedPageCount });

    // Then
    expect(page).toBeNull();
  });
});

describe("BR28 server-side discovery filters with graceful filter_by fallback", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const emptyEnvelope = JSON.stringify({
    total: 0,
    pages: 0,
    current_page: 1,
    page_size: 0,
    data: [],
  });

  it("discoverHotPools pushes is_blacklisted+tvl+volume_1h into filter_by and retries unfiltered on 400", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = asFetchUrl(input);
      requestedUrls.push(url);
      if (new URL(url).searchParams.has("filter_by")) {
        return new Response("bad filter", { status: 400 });
      }
      return new Response(emptyEnvelope, { status: 200 });
    });
    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverHotPools!(200);
      });
      const result = await Effect.runPromise(
        Effect.provide(
          program,
          buildAdapterLayer({
            launchScanMinTvlUsd: 12_345,
            launchScanMinVolume1hUsd: 67_890,
          }),
        ),
      );
      expect(result).toEqual([]);
      expect(requestedUrls).toHaveLength(2);
      const filtered = new URL(requestedUrls[0]!).searchParams;
      expect(filtered.get("filter_by")).toBe(
        "is_blacklisted=false && tvl>=12345 && volume_1h>=67890",
      );
      expect(filtered.get("sort_by")).toBe("fee_tvl_ratio_24h:desc");
      const fallback = new URL(requestedUrls[1]!).searchParams;
      expect(fallback.has("filter_by")).toBe(false);
      expect(fallback.get("sort_by")).toBe("fee_tvl_ratio_24h:desc");
      expect(fallback.get("page_size")).toBe("200");
    } finally {
      restore();
    }
  });

  it("discoverPoolsTopPages retries without filter_by when the filtered request fails", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = asFetchUrl(input);
      requestedUrls.push(url);
      if (new URL(url).searchParams.has("filter_by")) {
        return new Response("bad filter", { status: 400 });
      }
      return new Response(emptyEnvelope, { status: 200 });
    });
    try {
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.discoverPoolsTopPages!(1, 100, 30_000);
      });
      const result = await Effect.runPromise(
        Effect.provide(
          program,
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
          }),
        ),
      );
      expect(result).toEqual([]);
      expect(requestedUrls).toHaveLength(2);
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        `is_blacklisted=false && tvl>=30000 && ${DEFAULT_SERVER_BOUNDS}`,
      );
      const fallback = new URL(requestedUrls[1]!).searchParams;
      expect(fallback.has("filter_by")).toBe(false);
      expect(fallback.get("page_size")).toBe("100");
      expect(fallback.get("sort_by")).toBe("fee_tvl_ratio_24h:desc");
    } finally {
      restore();
    }
  });

  it("discoverPoolsTopPages preserves an operator filter_by on fallback", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = asFetchUrl(input);
      requestedUrls.push(url);
      const filter = new URL(url).searchParams.get("filter_by") ?? "";
      if (filter.includes("tvl>=")) return new Response("bad filter", { status: 400 });
      return new Response(emptyEnvelope, { status: 200 });
    });
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverPoolsTopPages!(1, 100, 30_000);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=volume_1h%3E%3D1000",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
          }),
        ),
      );
      expect(result).toEqual([]);
      expect(requestedUrls).toHaveLength(2);
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        `volume_1h>=1000 && is_blacklisted=false && tvl>=30000 && ${DEFAULT_SERVER_BOUNDS}`,
      );
      expect(new URL(requestedUrls[1]!).searchParams.get("filter_by")).toBe("volume_1h>=1000");
    } finally {
      restore();
    }
  });

  it("retries with the operator-only filter_by when server bounds are rejected", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response("bad filter", { status: 400 });
    });
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverPoolsTopPages!(1, 100, 30_000);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl:
              "https://example.test/pools?filter_by=tvl>50000%20%26%26%20is_blacklisted=false",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
          }),
        ),
      );
      expect(result).toEqual([]);
      expect(requestedUrls).toHaveLength(2);
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        `tvl>50000 && is_blacklisted=false && ${DEFAULT_SERVER_BOUNDS}`,
      );
      expect(new URL(requestedUrls[1]!).searchParams.get("filter_by")).toBe(
        "tvl>50000 && is_blacklisted=false",
      );
    } finally {
      restore();
    }
  });

  it("pushes custom market-gate fee, turnover and volume floors into filter_by", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(emptyEnvelope, { status: 200 });
    });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverPoolsTopPages!(1, 100, 30_000);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
            marketScanMinFeeApr: 100,
            marketScanMinTurnover: 0.05,
            marketScanMaxTurnover: 20,
            marketScanMinVolume24hUsd: 5_000,
          }),
        ),
      );
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        "is_blacklisted=false && tvl>=30000 && fee_tvl_ratio_24h>=0.2712328767 && " +
          "volume_tvl_ratio_24h>=4.95 && volume_tvl_ratio_24h<=2020 && volume_24h>=4950",
      );
    } finally {
      restore();
    }
  });

  // The Data API's ratio fields are PERCENT-of-TVL, so a bound sent in 0-1 ratio units
  // silently deletes every pool above maxTurnover/100 x TVL. These two cases fail loudly
  // if anyone reverts the wire-boundary conversion: 100% annual fee APR is 0.27%/day (not
  // 0.0027), and a 50x turnover ceiling is 5,000 percent (not 50).
  it("converts gate units to the Data API's percent-of-TVL ratio fields", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      requestedUrls.push(asFetchUrl(input));
      return new Response(emptyEnvelope, { status: 200 });
    });
    try {
      await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverPoolsTopPages!(1, 100, 0);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=is_blacklisted=false",
            marketScanUniverseCreatedAxis: false,
            marketScanUniverseSort: "fee",
            marketScanMinFeeApr: 100,
            marketScanMinTurnover: 1,
            marketScanMaxTurnover: 50,
          }),
        ),
      );
      const filter = new URL(requestedUrls[0]!).searchParams.get("filter_by") ?? "";
      // 100 annual percent / 365 days = 0.2712328767 daily percent, floored 1% for safety.
      expect(filter).toContain("fee_tvl_ratio_24h>=0.2712328767");
      // 1x and 50x turnover are 99 and 5,050 percent of TVL.
      expect(filter).toContain("volume_tvl_ratio_24h>=99");
      expect(filter).toContain("volume_tvl_ratio_24h<=5050");
    } finally {
      restore();
    }
  });

  it("discoverHotPools preserves an operator filter_by on fallback", async () => {
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (input: string | URL | Request) => {
      const url = asFetchUrl(input);
      requestedUrls.push(url);
      const filter = new URL(url).searchParams.get("filter_by") ?? "";
      if (filter.includes("tvl>=")) return new Response("bad filter", { status: 400 });
      return new Response(emptyEnvelope, { status: 200 });
    });
    try {
      const result = await Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            return yield* adapter.discoverHotPools!(200);
          }),
          buildAdapterLayer({
            meteoraPoolsUrl: "https://example.test/pools?filter_by=volume_1h%3E%3D20000",
            launchScanMinTvlUsd: 12_345,
            launchScanMinVolume1hUsd: 67_890,
          }),
        ),
      );
      expect(result).toEqual([]);
      expect(requestedUrls).toHaveLength(2);
      expect(new URL(requestedUrls[0]!).searchParams.get("filter_by")).toBe(
        "volume_1h>=20000 && is_blacklisted=false && tvl>=12345",
      );
      expect(new URL(requestedUrls[1]!).searchParams.get("filter_by")).toBe("volume_1h>=20000");
    } finally {
      restore();
    }
  });
});
