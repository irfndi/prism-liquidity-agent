import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearDefillamaCoinCacheForTest,
  fetchDefillamaCoins,
  parseDefillamaCoinData,
  setDefillamaRequestIntervalMsForTest,
  type DefillamaFetchLike,
} from "../engine/defillama-service.js";

const MINT = "So11111111111111111111111111111111111111112";
const NOW_SECONDS = 1_790_000_000;
const NOW_MS = NOW_SECONDS * 1_000;

function response(price: number, confidence = 0.99, timestamp = NOW_SECONDS): Response {
  return new Response(
    JSON.stringify({
      coins: {
        [`solana:${MINT}`]: { price, confidence, timestamp, decimals: 9, symbol: "SOL" },
      },
    }),
    { status: 200 },
  );
}

describe("DefiLlama coin data", () => {
  beforeEach(() => {
    clearDefillamaCoinCacheForTest();
    setDefillamaRequestIntervalMsForTest(0);
  });

  afterEach(() => {
    clearDefillamaCoinCacheForTest();
    setDefillamaRequestIntervalMsForTest(1_000);
  });

  it("keeps fresh high-confidence price plus normalized metadata", () => {
    const parsed = parseDefillamaCoinData(
      {
        coins: {
          [`solana:${MINT}`]: {
            price: 71.5,
            confidence: 0.99,
            timestamp: NOW_SECONDS,
            decimals: 9,
            symbol: "SOL",
          },
        },
      },
      [MINT],
      NOW_MS,
    );
    expect(parsed.get(MINT)).toEqual({
      priceUsd: 71.5,
      decimals: 9,
      symbol: "SOL",
      timestamp: NOW_MS,
      confidence: 0.99,
    });
  });

  it("rejects stale or low-confidence prices but keeps immutable metadata", () => {
    for (const body of [
      {
        coins: {
          [`solana:${MINT}`]: {
            price: 71.5,
            confidence: 0.99,
            timestamp: NOW_SECONDS - 3_600,
            decimals: 9,
            symbol: "SOL",
          },
        },
      },
      {
        coins: {
          [`solana:${MINT}`]: {
            price: 71.5,
            confidence: 0.5,
            timestamp: NOW_SECONDS,
            decimals: 9,
            symbol: "SOL",
          },
        },
      },
    ]) {
      const parsed = parseDefillamaCoinData(body, [MINT], NOW_MS);
      expect(parsed.get(MINT)?.priceUsd).toBeNull();
      expect(parsed.get(MINT)?.decimals).toBe(9);
    }
  });

  it("batches 50 mints and caches the normalized result", async () => {
    const mints = Array.from({ length: 51 }, (_, index) => `Mint${index}`);
    const fetchImpl: DefillamaFetchLike = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            coins: Object.fromEntries(
              mints.map((mint) => [
                `solana:${mint}`,
                { price: 1, confidence: 1, timestamp: NOW_SECONDS, decimals: 6, symbol: mint },
              ]),
            ),
          }),
          { status: 200 },
        ),
      ),
    );
    const first = await fetchDefillamaCoins(mints, { fetchImpl });
    const second = await fetchDefillamaCoins(mints, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(first.size).toBe(51);
    expect(second.size).toBe(51);
  });

  it("coalesces concurrent identical coin lookups", async () => {
    const fetchImpl: DefillamaFetchLike = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return response(71.5);
    });
    const [first, second] = await Promise.all([
      fetchDefillamaCoins([MINT], { fetchImpl }),
      fetchDefillamaCoins([MINT], { fetchImpl }),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(first.get(MINT)?.decimals).toBe(9);
    expect(second.get(MINT)?.decimals).toBe(9);
  });

  it("bypassCache skips the 60 s coin cache, fetches fresh quotes, and refreshes the cache", async () => {
    let price = 10;
    const fetchImpl: DefillamaFetchLike = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            coins: {
              [`solana:${MINT}`]: {
                price,
                confidence: 0.99,
                timestamp: Math.floor(Date.now() / 1_000),
                decimals: 9,
                symbol: "SOL",
              },
            },
          }),
          { status: 200 },
        ),
      ),
    );
    const first = await fetchDefillamaCoins([MINT], { fetchImpl });
    expect(first.get(MINT)?.priceUsd).toBe(10);
    price = 7;
    // Default still serves the 60 s coin cache (and 5 s request cache).
    const cached = await fetchDefillamaCoins([MINT], { fetchImpl });
    expect(cached.get(MINT)?.priceUsd).toBe(10);
    const fresh = await fetchDefillamaCoins([MINT], { fetchImpl, bypassCache: true });
    expect(fresh.get(MINT)?.priceUsd).toBe(7);
    // The fresh quote refreshed the cache for subsequent normal calls.
    const refreshed = await fetchDefillamaCoins([MINT], { fetchImpl });
    expect(refreshed.get(MINT)?.priceUsd).toBe(7);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("fails open on HTTP errors", async () => {
    const fetchImpl: DefillamaFetchLike = () =>
      Promise.resolve(new Response("no", { status: 429 }));
    const parsed = await fetchDefillamaCoins([MINT], { fetchImpl });
    expect(parsed.size).toBe(0);
  });

  it("does not cache breaker-denied requests as provider results", async () => {
    let fakeNow = 1_790_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const failingFetch: DefillamaFetchLike = vi.fn(() =>
        Promise.resolve(new Response("no", { status: 429 })),
      );
      for (const mint of ["FailA", "FailB", "FailC"]) {
        await fetchDefillamaCoins([mint], { fetchImpl: failingFetch });
      }
      expect(failingFetch).toHaveBeenCalledTimes(3);

      // Cooldown elapsed: MintA reserves the single half-open trial.
      fakeNow += 60_001;
      let releaseA: (response: Response) => void = () => {};
      const pendingA = fetchDefillamaCoins(["MintA"], {
        fetchImpl: () =>
          new Promise<Response>((resolve) => {
            releaseA = resolve;
          }),
      });

      // MintB is denied while MintA's trial is in flight and must not cache
      // that denial as an empty provider result.
      const fetchB = vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              coins: {
                "solana:MintB": {
                  price: 2,
                  confidence: 1,
                  timestamp: Math.floor(fakeNow / 1_000),
                  decimals: 6,
                  symbol: "B",
                },
              },
            }),
            { status: 200 },
          ),
        ),
      );
      const deniedB = await fetchDefillamaCoins(["MintB"], { fetchImpl: fetchB });
      expect(deniedB.size).toBe(0);
      expect(fetchB).not.toHaveBeenCalled();

      // Once MintA's trial succeeds the breaker closes; MintB must fetch now.
      releaseA(
        new Response(
          JSON.stringify({
            coins: {
              "solana:MintA": {
                price: 1,
                confidence: 1,
                timestamp: Math.floor(fakeNow / 1_000),
                decimals: 6,
                symbol: "A",
              },
            },
          }),
          { status: 200 },
        ),
      );
      const resolvedA = await pendingA;
      expect(resolvedA.get("MintA")?.symbol).toBe("A");

      const afterB = await fetchDefillamaCoins(["MintB"], { fetchImpl: fetchB });
      expect(fetchB).toHaveBeenCalledTimes(1);
      expect(afterB.get("MintB")?.symbol).toBe("B");
    } finally {
      nowSpy.mockRestore();
    }
  });
});
