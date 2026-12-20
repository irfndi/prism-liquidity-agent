import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import bs58 from "bs58";
import {
  clearOrcaCacheForTest,
  getOrcaObservation,
  getOrcaTopObservations,
  setOrcaDexRequestIntervalMsForTest,
  setOrcaRequestIntervalMsForTest,
} from "../engine/orca-market-service.js";

// Deterministic fixture addresses (mirrors bench/venue-readonly.test.ts).
function testAddress(seed: number): string {
  const bytes = new Uint8Array(32);
  let state = (seed + 1) >>> 0;
  for (let i = 0; i < 32; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state & 0xff;
  }
  return bs58.encode(bytes);
}

const ORCA_POOL_ID = testAddress(15);
const ORCA_CONFIG_ID = testAddress(16);
const MINT_WSOL = testAddress(13);
const MINT_USDC = testAddress(12);
const TOKEN_PROGRAM = testAddress(14);

const ORCA_POOL_ROW = {
  address: ORCA_POOL_ID,
  whirlpoolsConfig: ORCA_CONFIG_ID,
  whirlpoolBump: [255],
  tickSpacing: 4,
  tickSpacingSeed: [4, 0],
  feeRate: 400,
  protocolFeeRate: 1300,
  liquidity: "253850031014081",
  sqrtPrice: "4330218751954987547",
  tickCurrentIndex: -28987,
  tokenMintA: MINT_WSOL,
  tokenVaultA: testAddress(17),
  tokenMintB: MINT_USDC,
  tokenVaultB: testAddress(18),
  tokenA: {
    address: MINT_WSOL,
    programId: TOKEN_PROGRAM,
    name: "Solana",
    symbol: "SOL",
    decimals: 9,
    tags: [],
  },
  tokenB: {
    address: MINT_USDC,
    programId: TOKEN_PROGRAM,
    name: "USD Coin",
    symbol: "USDC",
    decimals: 6,
    tags: [],
  },
  price: "55.10363234348604319000",
  tvlUsdc: "13659875.4989558643228900",
  yieldOverTvl: "0.0020695927169632",
  hasWarning: false,
  adaptiveFeeEnabled: false,
  adaptiveFee: null,
  feeTierIndex: 4,
  poolType: "whirlpool",
  stats: {
    "24h": {
      volume: "70675947.11815800",
      fees: "28271.77195227301592546000",
      rewards: "0",
      yieldOverTvl: "0.00206809297204742000",
    },
    "7d": {
      volume: "431083751.02494800",
      fees: "172420.23559803548262189900",
      rewards: "0",
      yieldOverTvl: "0.0126220546922310",
    },
  },
};

function urlOf(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.href;
  return input;
}

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  clearOrcaCacheForTest();
  setOrcaRequestIntervalMsForTest(0);
  setOrcaDexRequestIntervalMsForTest(0);
});

afterEach(() => {
  setOrcaRequestIntervalMsForTest(1_000);
  setOrcaDexRequestIntervalMsForTest(250);
  clearOrcaCacheForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Orca market breaker denials (#603)", () => {
  it("does not cache a breaker denial: the same pool fetches again once the breaker closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
    let mode: "fail" | "ok" = "fail";
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = urlOf(input);
      if (url.includes("dexscreener")) return Promise.resolve(jsonResponse({ pairs: [] }));
      if (mode === "fail") return Promise.resolve(new Response("down", { status: 500 }));
      return Promise.resolve(jsonResponse({ data: [ORCA_POOL_ROW] }));
    });
    for (const address of ["OrcaDenyPool1", "OrcaDenyPool2", "OrcaDenyPool3"]) {
      expect(await getOrcaObservation(address, { fetchImpl: fetchImpl })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // 1ms before cooldown ends: a denial for the target pool. It must not be
    // written to the 10s request cache.
    vi.setSystemTime(Date.now() + 29_999);
    expect(await getOrcaObservation(ORCA_POOL_ID, { fetchImpl: fetchImpl })).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // Cooldown elapsed only 2ms later — still deep inside any 10s denial TTL.
    // The retry must fetch (pool + dex enrichment), not serve a denial.
    mode = "ok";
    vi.setSystemTime(Date.now() + 2);
    const observation = await getOrcaObservation(ORCA_POOL_ID, { fetchImpl: fetchImpl });
    expect(observation).not.toBeNull();
    expect(observation?.poolAddress).toBe(ORCA_POOL_ID);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it("does not cache a top-pools breaker denial: the list retries once the breaker closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T00:00:00Z"));
    let mode: "fail" | "ok" = "fail";
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = urlOf(input);
      if (url.includes("dexscreener")) return Promise.resolve(jsonResponse({ pairs: [] }));
      if (mode === "fail") return Promise.resolve(new Response("down", { status: 500 }));
      return Promise.resolve(jsonResponse({ data: [ORCA_POOL_ROW] }));
    });
    for (const address of ["OrcaTopDeny1", "OrcaTopDeny2", "OrcaTopDeny3"]) {
      expect(await getOrcaObservation(address, { fetchImpl: fetchImpl })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    vi.setSystemTime(Date.now() + 29_999);
    expect(await getOrcaTopObservations(2, { fetchImpl: fetchImpl })).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    mode = "ok";
    vi.setSystemTime(Date.now() + 2);
    const observations = await getOrcaTopObservations(2, { fetchImpl: fetchImpl });
    expect(observations).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
});
