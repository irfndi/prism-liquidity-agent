import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { DlmmProMarketLive } from "../engine/dlmm-pro-market-service.js";
import { DlmmProMarketService } from "../engine/contracts/market-and-external.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig } from "./helpers.js";

const POOL = "DlmmProPool111111111111111111111111111111";
const MINT_X = "DlmmProMintX11111111111111111111111111111";
const MINT_Y = "DlmmProMintY11111111111111111111111111111";
const OBSERVED_AT = Date.parse("2026-12-15T00:00:00Z");
const PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";

// Trimmed live-shaped DLMM Pro pool payload (see bench/dlmm-pro-readonly.test.ts).
const poolBody = {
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
};

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body) ?? "null", { status });
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function getPool(address: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* DlmmProMarketService;
      return yield* svc.getPool(address);
    }).pipe(
      Effect.provide(
        Layer.provide(DlmmProMarketLive, Layer.succeed(ConfigService, defaultAppConfig())),
      ),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("DlmmProMarketLive breaker denial caching", () => {
  it("does not cache a breaker denial as a provider result for the request-cache TTL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let fakeNow = OBSERVED_AT;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    try {
      const failingFetch = vi.fn<FetchFn>(() =>
        Promise.resolve(new Response("down", { status: 500 })),
      );
      vi.stubGlobal("fetch", failingFetch);
      for (const address of ["TripPool1", "TripPool2", "TripPool3"]) {
        expect(await getPool(address)).toBeNull();
      }
      expect(failingFetch).toHaveBeenCalledTimes(3);

      // Cooldown elapsed: this pool reserves the single half-open trial and
      // its fetch stays pending.
      fakeNow += 30_001;
      let releaseTrial: (response: Response) => void = () => {};
      const trialFetch = vi.fn<FetchFn>(
        () =>
          new Promise<Response>((resolve) => {
            releaseTrial = resolve;
          }),
      );
      vi.stubGlobal("fetch", trialFetch);
      const pendingTrial = getPool(POOL);
      for (let tick = 0; tick < 10; tick++) await new Promise((r) => setTimeout(r, 0));
      expect(trialFetch).toHaveBeenCalled();

      // Another pool is denied while the trial is in flight and must not
      // cache that denial as its provider result.
      const deniedFetch = vi.fn<FetchFn>(() =>
        Promise.resolve(jsonResponse({ ...poolBody, address: "DeniedPoolB" })),
      );
      vi.stubGlobal("fetch", deniedFetch);
      expect(await getPool("DeniedPoolB")).toBeNull();
      expect(deniedFetch).not.toHaveBeenCalled();

      // The trial succeeds and closes the breaker; the denied pool must
      // fetch now instead of serving the cached denial.
      releaseTrial(jsonResponse(poolBody));
      expect(await pendingTrial).not.toBeNull();

      const after = await getPool("DeniedPoolB");
      expect(deniedFetch).toHaveBeenCalled();
      expect(after).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
