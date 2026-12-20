import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDlmmProCacheForTest,
  getDlmmProObservation,
  getDlmmProTopObservations,
  setDlmmProRequestIntervalMsForTest,
} from "../engine/dlmm-pro-market-service.js";

const POOL = "DlmmProPool111111111111111111111111111111";
const MINT_X = "DlmmProMintX11111111111111111111111111111";
const MINT_Y = "DlmmProMintY11111111111111111111111111111";
const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";

const POOL_FIXTURE = {
  address: POOL,
  programId: PROGRAM_ID,
  tokenX: { mint: MINT_X, symbol: "SOL", decimals: 9, priceUsd: 100 },
  tokenY: { mint: MINT_Y, symbol: "USDC", decimals: 6, priceUsd: 1 },
  price: 100,
  currentTick: 0,
  tickSpacing: 4,
  sqrtPrice: "18446744073709551616",
  liquidity: "253850031014081",
  tvl: 500_000,
  volume: { "24h": 100_000 },
  fees: { "24h": 500 },
  feeSchedule: { mode: "fixed", cliffFeePct: 1, floorFeePct: 1 },
  activationTime: Math.floor((OBSERVED_AT - 60_000) / 1000),
  isActive: true,
  circuitBreakerTripped: false,
  actionsDisabled: false,
  createdAt: Math.floor((OBSERVED_AT - 96 * 3_600_000) / 1000),
} as const;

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
  clearDlmmProCacheForTest();
  setDlmmProRequestIntervalMsForTest(0);
});

afterEach(() => {
  setDlmmProRequestIntervalMsForTest(1_000);
  clearDlmmProCacheForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DLMM Pro market breaker denials (#603)", () => {
  it("does not cache a breaker denial: the same pool fetches again once the breaker closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date(OBSERVED_AT));
    let mode: "fail" | "ok" = "fail";
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      void urlOf(input);
      if (mode === "fail") return Promise.resolve(new Response("down", { status: 500 }));
      return Promise.resolve(jsonResponse(POOL_FIXTURE));
    });
    for (const address of ["DlmmDenyPool1", "DlmmDenyPool2", "DlmmDenyPool3"]) {
      expect(await getDlmmProObservation(address, { fetchImpl: fetchImpl })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // 1ms before cooldown ends: a denial for the target pool. It must not be
    // written to the 10s request cache.
    vi.setSystemTime(Date.now() + 29_999);
    expect(
      await getDlmmProObservation(POOL, { fetchImpl: fetchImpl, observedAtMs: Date.now() }),
    ).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    // Cooldown elapsed only 2ms later — still deep inside any 10s denial TTL.
    // The retry must fetch, not serve a denial.
    mode = "ok";
    vi.setSystemTime(Date.now() + 2);
    const observation = await getDlmmProObservation(POOL, {
      fetchImpl: fetchImpl,
      observedAtMs: Date.now(),
    });
    expect(observation).not.toBeNull();
    expect(observation?.poolAddress).toBe(POOL);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("does not cache a top-pools breaker denial: the list retries once the breaker closes", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date(OBSERVED_AT));
    let mode: "fail" | "ok" = "fail";
    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = urlOf(input);
      if (mode === "fail") return Promise.resolve(new Response("down", { status: 500 }));
      if (url.includes("limit=")) return Promise.resolve(jsonResponse({ data: [POOL_FIXTURE] }));
      return Promise.resolve(jsonResponse(POOL_FIXTURE));
    });
    for (const address of ["DlmmTopDeny1", "DlmmTopDeny2", "DlmmTopDeny3"]) {
      expect(await getDlmmProObservation(address, { fetchImpl: fetchImpl })).toBeNull();
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    vi.setSystemTime(Date.now() + 29_999);
    expect(
      await getDlmmProTopObservations(5, { fetchImpl: fetchImpl, observedAtMs: Date.now() }),
    ).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    mode = "ok";
    vi.setSystemTime(Date.now() + 2);
    const observations = await getDlmmProTopObservations(5, {
      fetchImpl: fetchImpl,
      observedAtMs: Date.now(),
    });
    expect(observations).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
