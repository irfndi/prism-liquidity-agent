import { describe, expect, it } from "vitest";
import { INSPECTABLE_VENUES, inspectVenuePool, type FetchLike } from "../engine/venue-inspect.js";
import { venueById } from "../engine/venue.js";

const POOL = "PoolInspect111111111111111111111111111111111";

function jsonResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return input;
}

function orcaBody() {
  return {
    data: [
      {
        address: POOL,
        tokenMintA: "MintA",
        tokenMintB: "MintB",
        tokenA: { address: "MintA", symbol: "A", decimals: 9 },
        tokenB: { address: "MintB", symbol: "B", decimals: 6 },
        tvlUsdc: "100000",
        feeRate: 3000,
        tickSpacing: 64,
        tickCurrentIndex: 100,
        sqrtPrice: "18446744073709551616",
        liquidity: "1000000000",
        adaptiveFeeEnabled: false,
        hasWarning: false,
        stats: {
          "24h": { volume: "50000", fees: "500" },
        },
      },
    ],
  };
}

describe("read-only venue inspector", () => {
  it("exposes the inspectable venue list including all Raydium products, Orca, and DAMM v2", () => {
    expect(INSPECTABLE_VENUES).toEqual([
      "raydium-amm-v4",
      "raydium-cpmm",
      "raydium-clmm",
      "orca-whirlpool",
      "meteora-damm-v2",
    ]);
  });

  it("probes APIs and returns the first found venue snapshot plus triage", async () => {
    const fetchImpl: FetchLike = async (input) => {
      const url = requestUrl(input);
      if (url.includes("api.orca.so")) return jsonResponse(JSON.stringify(orcaBody()));
      return jsonResponse(JSON.stringify({ success: false, msg: "not found" }), 404);
    };
    const result = await inspectVenuePool(POOL, { fetchImpl });
    expect(result.found).toBe(true);
    if (!result.found) return;
    expect(result.snapshot.venue).toBe("orca-whirlpool");
    expect(result.snapshot.poolAddress).toBe(POOL);
    expect(result.triage.venue).toBe("orca-whirlpool");
    expect(result.triage.liquidityKind).toBe("ticks");
    expect(result.triage.warnings.length).toBeGreaterThan(0);
  });

  it("honors an explicit venue request without probing others", async () => {
    const seen: string[] = [];
    const fetchImpl: FetchLike = async (input) => {
      seen.push(requestUrl(input));
      return jsonResponse(JSON.stringify({ success: false, msg: "not found" }), 404);
    };
    const result = await inspectVenuePool(POOL, {
      venue: "raydium-clmm",
      fetchImpl,
    });
    expect(result).toEqual({
      found: false,
      poolAddress: POOL,
      attempted: ["raydium-clmm"],
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("api-v3.raydium.io");
  });

  it("returns not found for DLMM (handled by prism pool) and blank addresses", async () => {
    const noFetch: FetchLike = async () => {
      throw new Error("fetch must not be called");
    };
    expect(await inspectVenuePool(POOL, { venue: "meteora-dlmm", fetchImpl: noFetch })).toEqual({
      found: false,
      poolAddress: POOL,
      attempted: [],
    });
    expect(await inspectVenuePool("   ", { fetchImpl: noFetch })).toEqual({
      found: false,
      poolAddress: "",
      attempted: INSPECTABLE_VENUES,
    });
  });

  it("collapses the Raydium product family to one API probe", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return jsonResponse(JSON.stringify({ success: false, msg: "not found" }), 404);
    };
    const result = await inspectVenuePool(POOL, { fetchImpl });
    expect(result).toEqual({
      found: false,
      poolAddress: POOL,
      attempted: INSPECTABLE_VENUES,
    });
    // One Raydium probe + Orca + DAMM v2 = 3 HTTP requests, not 5.
    expect(calls).toBe(3);
  });

  it("rejects a snapshot whose venue does not match an explicit Raydium selection", async () => {
    const cpmmRow = {
      id: POOL,
      type: "Standard",
      programId: venueById("raydium-cpmm").programId,
      mintA: { address: "MintA", symbol: "A", decimals: 6 },
      mintB: { address: "MintB", symbol: "B", decimals: 9 },
      tvl: 1_000,
      feeRate: 0.0025,
      day: { volume: 10, volumeFee: 1 },
    };
    const fetchImpl: FetchLike = async () =>
      jsonResponse(JSON.stringify({ success: true, data: [cpmmRow] }));
    const mismatched = await inspectVenuePool(POOL, {
      venue: "raydium-clmm",
      fetchImpl,
    });
    expect(mismatched).toEqual({
      found: false,
      poolAddress: POOL,
      attempted: ["raydium-clmm"],
    });
    const detected = await inspectVenuePool(POOL, { fetchImpl });
    expect(detected.found).toBe(true);
    if (detected.found) expect(detected.snapshot.venue).toBe("raydium-cpmm");
  });

  it("finds a DAMM v2 pool when requested", async () => {
    const fetchImpl: FetchLike = async () =>
      jsonResponse(
        JSON.stringify({
          address: POOL,
          token_x: { address: "MintX", symbol: "X", decimals: 9, price: 1 },
          token_y: { address: "MintY", symbol: "Y", decimals: 6, price: 1 },
          tvl: 100000,
          volume: { "24h": 50000 },
          fees: { "24h": 500 },
          pool_config: { base_fee_pct: 0.01 },
        }),
      );
    const result = await inspectVenuePool(POOL, {
      venue: "meteora-damm-v2",
      fetchImpl,
    });
    if (!result.found) {
      expect.fail("expected found");
    }
    expect(result.snapshot.venue).toBe("meteora-damm-v2");
    expect(result.triage.mechanics.feeAccounting).toBe("claimable-fees");
    expect(result.triage.mechanics.supportsLockOrVesting).toBe(true);
  });
});
