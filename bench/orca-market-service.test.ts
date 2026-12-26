import { afterEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import bs58 from "bs58";
import { OrcaMarketLive } from "../engine/orca-market-service.js";
import { OrcaMarketService } from "../engine/contracts/market-and-external.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig } from "./helpers.js";

// Deterministic fixture addresses (no literal high-entropy keys in source).
function testAddress(seed: number): string {
  const bytes = new Uint8Array(32);
  let state = (seed + 1) >>> 0;
  for (let i = 0; i < 32; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state & 0xff;
  }
  return bs58.encode(bytes);
}

const MINT_USDC = testAddress(12);
const MINT_WSOL = testAddress(13);
const TOKEN_PROGRAM = testAddress(14);
const ORCA_POOL_ID = testAddress(15);
const ORCA_CONFIG_ID = testAddress(16);
const ORCA_VAULT_A = testAddress(17);
const ORCA_VAULT_B = testAddress(18);

// Trimmed live-shaped Orca API v2 pool row (see bench/venue-readonly.test.ts).
const orcaPoolRow = {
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
  tokenVaultA: ORCA_VAULT_A,
  tokenMintB: MINT_USDC,
  tokenVaultB: ORCA_VAULT_B,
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
      volumeDelta: "0.5379944518382900",
      feesDelta: "0.53819585843617207199",
      rewardsDelta: null,
      yieldOverTvlDelta: "0.602473982682925555659003862723021068",
      tvlDelta: "-0.04085465961170437708",
      priceDelta: "-0.04461098640152616155840960775914",
    },
    "7d": {
      volume: "431083751.02494800",
      fees: "172420.23559803548262189900",
      rewards: "0",
      yieldOverTvl: "0.0126220546922310",
    },
  },
};

function jsonResponse<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function urlOf(input: string | URL | Request): string {
  if (input instanceof Request) return input.url;
  if (input instanceof URL) return input.href;
  return input;
}

function isOrcaUrl(url: string): boolean {
  return url.includes("api.orca.so");
}

type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function getPool(address: string) {
  return Effect.runPromise(
    Effect.gen(function* () {
      const svc = yield* OrcaMarketService;
      return yield* svc.getPool(address);
    }).pipe(
      Effect.provide(
        Layer.provide(OrcaMarketLive, Layer.succeed(ConfigService, defaultAppConfig())),
      ),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OrcaMarketLive breaker denial caching", () => {
  it("does not cache a breaker denial as a provider result for the request-cache TTL", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let fakeNow = 1_790_000_000_000;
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
      // its Orca fetch stays pending (DexScreener enrichment is immediate).
      fakeNow += 30_001;
      let releaseTrial: (response: Response) => void = () => {};
      const trialFetch = vi.fn<FetchFn>((input) => {
        if (isOrcaUrl(urlOf(input))) {
          return new Promise<Response>((resolve) => {
            releaseTrial = resolve;
          });
        }
        return Promise.resolve(jsonResponse({ pairs: [] }));
      });
      vi.stubGlobal("fetch", trialFetch);
      const pendingTrial = getPool(ORCA_POOL_ID);
      for (let tick = 0; tick < 10; tick++) await new Promise((r) => setTimeout(r, 0));
      expect(trialFetch).toHaveBeenCalled();

      // Another pool is denied while the trial is in flight and must not
      // cache that denial as its provider result.
      const deniedFetch = vi.fn<FetchFn>((input) => {
        if (isOrcaUrl(urlOf(input))) {
          return Promise.resolve(
            jsonResponse({
              data: [{ ...orcaPoolRow, address: "DeniedPoolB" }],
              meta: { cursor: { previous: null, next: null } },
            }),
          );
        }
        return Promise.resolve(jsonResponse({ pairs: [] }));
      });
      vi.stubGlobal("fetch", deniedFetch);
      expect(await getPool("DeniedPoolB")).toBeNull();
      expect(deniedFetch).not.toHaveBeenCalled();

      // The trial succeeds and closes the breaker; the denied pool must
      // fetch now instead of serving the cached denial.
      releaseTrial(
        jsonResponse({ data: [orcaPoolRow], meta: { cursor: { previous: null, next: null } } }),
      );
      expect(await pendingTrial).not.toBeNull();

      const after = await getPool("DeniedPoolB");
      expect(deniedFetch).toHaveBeenCalled();
      expect(after).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
