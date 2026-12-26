/**
 * Token-symbol resolution order (AX-S): positions for the STONK mint were
 * stored with symbol "6GmA" (mint prefix) because the standard-RPC probe —
 * which exposes only decimals — returned a prefix symbol before the
 * symbol-bearing sources (DefiLlama, Helius DAS getAsset) were consulted,
 * and that prefix was then cached indefinitely. The resolver must consult
 * the real-symbol sources first; the prefix is a last resort and is cached
 * only as a negative result for the soft-refresh window.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Keypair, PublicKey, Connection } from "@solana/web3.js";
import bs58 from "bs58";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterService } from "../engine/services.js";
import {
  makeAdapterLive,
  firstRealSymbolMeta,
  firstDefinedDecimals,
  fallbackTokenMeta,
  type MeteoraDlmmClient,
} from "../engine/adapter-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, asOwner } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  clearDefillamaCoinCacheForTest,
  setDefillamaRequestIntervalMsForTest,
} from "../engine/defillama-service.js";

const STONK_MINT = "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx";
const STONK_PUBKEY = new PublicKey(STONK_MINT);
const SOL_PUBKEY = new PublicKey(SOL_MINT);
const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 10;

const walletPrivateKey = bs58.encode(Keypair.generate().secretKey);

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;

interface FetchState {
  handler: FetchHandler | null;
}

const fetchState: FetchState = { handler: null };
const heliusCalls = { count: 0 };

function makeFakeDlmm() {
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: ACTIVE_BIN_ID,
      binStep: BIN_STEP,
      tokenXMint: STONK_PUBKEY,
      tokenYMint: SOL_PUBKEY,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: STONK_PUBKEY, mint: { decimals: 6 } },
    tokenY: { publicKey: SOL_PUBKEY, mint: { decimals: 9 } },
    getActiveBin: vi.fn(async () => ({
      binId: ACTIVE_BIN_ID,
      price: "150",
      pricePerToken: "150",
    })),
    getBinsAroundActiveBin: vi.fn(async () => ({
      activeBin: ACTIVE_BIN_ID,
      bins: [
        {
          binId: ACTIVE_BIN_ID,
          price: "150",
          pricePerToken: "150",
          xAmount: 1n,
          yAmount: 1n,
          supply: 1n,
        },
      ],
    })),
  } satisfies MeteoraDlmmClient;
}

const dlmmState = vi.hoisted(() => ({
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  current: null as ReturnType<typeof makeFakeDlmm> | null,
}));

const createFakeDlmm = async () => {
  const fake = dlmmState.current;
  if (!fake) throw new Error("fake DLMM instance not set");
  return fake;
};

function makeAdapterLayer(
  overrides: Partial<AppConfig>,
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      solPriceUsd: 150,
      ...overrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    makeAdapterLive(createFakeDlmm),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function heliusAssetOk(symbol: string | null, decimals = 6): Response {
  return new Response(
    JSON.stringify({
      result: {
        content: { metadata: symbol === null ? {} : { symbol } },
        token_info: { decimals },
      },
    }),
    { status: 200 },
  );
}

function makeFetchHandler(helius: () => Response, defillamaSymbol: string | null): FetchHandler {
  return async (url: string) => {
    if (url.includes("helius-rpc.com")) {
      heliusCalls.count += 1;
      return helius();
    }
    if (url.includes("coins.llama.fi")) {
      const coins =
        defillamaSymbol === null
          ? {}
          : {
              [`solana:${STONK_MINT}`]: {
                price: 1.25,
                confidence: 0.99,
                timestamp: Math.floor(Date.now() / 1000),
                decimals: 6,
                symbol: defillamaSymbol,
              },
            };
      return new Response(JSON.stringify({ coins }), { status: 200 });
    }
    if (url.includes("api.jup.ag/price/v3")) {
      return new Response("{}", { status: 200 });
    }
    return new Response("unexpected", { status: 500 });
  };
}

/** One adapter lifetime (one provide): cache state must persist across reads. */
async function readPoolSymbols(
  layer: Layer.Layer<AdapterService, never, never>,
  times: number,
): Promise<string[]> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        const symbols: string[] = [];
        for (let i = 0; i < times; i += 1) {
          const pool = yield* adapter.getPoolState(POOL_ADDRESS, { skipStats: true });
          symbols.push(pool.tokenXSymbol);
        }
        return symbols;
      }),
      layer,
    ),
  );
}

beforeEach(() => {
  dlmmState.current = makeFakeDlmm();
  heliusCalls.count = 0;
  clearDefillamaCoinCacheForTest();
  setDefillamaRequestIntervalMsForTest(0);
  // RPC decimals are always resolvable (the standard parsed-account read) —
  // under the old order this alone produced the "6GmA" prefix symbol.
  vi.spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(() =>
    asOwner<never>(
      Promise.resolve({
        value: { data: { parsed: { info: { decimals: 6 } } } },
      }),
    ),
  );
  vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const handler = fetchState.handler;
      if (handler === null) return new Response("no handler", { status: 500 });
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      return handler(href, init);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearDefillamaCoinCacheForTest();
  setDefillamaRequestIntervalMsForTest(1_000);
});

describe("token symbol resolution order", () => {
  it("prefers the Helius DAS symbol over the RPC mint-prefix fallback", async () => {
    fetchState.handler = makeFetchHandler(() => heliusAssetOk("STONK"), null);
    const layer = makeAdapterLayer({ heliusApiKey: "test-key", defillamaEnabled: false });

    expect(await readPoolSymbols(layer, 2)).toEqual(["STONK", "STONK"]);
    // Real symbol is cached: the second read does not re-probe Helius.
    expect(heliusCalls.count).toBe(1);
  });

  it("prefers the DefiLlama symbol and never consults Helius", async () => {
    fetchState.handler = makeFetchHandler(() => heliusAssetOk("WRONG"), "STONK");
    const layer = makeAdapterLayer({ heliusApiKey: "test-key", defillamaEnabled: true });

    expect(await readPoolSymbols(layer, 1)).toEqual(["STONK"]);
    expect(heliusCalls.count).toBe(0);
  });

  it("falls back to the mint prefix only when no source carries a symbol", async () => {
    fetchState.handler = makeFetchHandler(() => heliusAssetOk(null), null);
    // No Helius key and DefiLlama disabled: only RPC decimals resolve.
    const layer = makeAdapterLayer({ heliusApiKey: "", defillamaEnabled: false });

    expect(await readPoolSymbols(layer, 1)).toEqual([STONK_MINT.slice(0, 4)]);
    expect(STONK_MINT.slice(0, 4)).toBe("6GmA");
  });

  it("negative-caches the prefix, then upgrades once metadata appears past the soft window", async () => {
    let heliusMode: "error" | "symbol" = "error";
    fetchState.handler = makeFetchHandler(
      () =>
        heliusMode === "error" ? new Response("down", { status: 500 }) : heliusAssetOk("STONK"),
      null,
    );
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const layer = makeAdapterLayer({ heliusApiKey: "test-key", defillamaEnabled: false });

    // All phases in ONE adapter lifetime: a fresh provide would rebuild the
    // in-memory cache (and the in-memory DB behind it) between reads.
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const read = () => adapter.getPoolState(POOL_ADDRESS, { skipStats: true });

          // Phase 1: Helius down -> RPC decimals only -> prefix fallback.
          const first = yield* read();
          expect(first.tokenXSymbol).toBe("6GmA");
          const callsAfterFirst = heliusCalls.count;
          expect(callsAfterFirst).toBeGreaterThan(0);

          // Phase 2: metadata now available, but inside the soft-refresh
          // window the negative result is served without re-probing.
          heliusMode = "symbol";
          const second = yield* read();
          expect(second.tokenXSymbol).toBe("6GmA");
          expect(heliusCalls.count).toBe(callsAfterFirst);

          // Phase 3: past the 1h soft window the resolver re-probes and
          // upgrades to the real symbol.
          fakeNow += 2 * 60 * 60 * 1000;
          const third = yield* read();
          expect(third.tokenXSymbol).toBe("STONK");
        }),
        layer,
      ),
    );
  });

  it("BR25b hydrated Data API metadata skips DefiLlama and RPC single-mint probes", async () => {
    const metadataFetchUrls: string[] = [];
    fetchState.handler = async (url) => {
      metadataFetchUrls.push(url);
      return new Response("unexpected metadata probe", { status: 500 });
    };
    const parsedSpy = vi
      .spyOn(Connection.prototype, "getParsedAccountInfo")
      .mockImplementation(() =>
        asOwner<never>(
          Promise.resolve({
            value: { data: { parsed: { info: { decimals: 6 } } } },
          }),
        ),
      );
    const layer = makeAdapterLayer({ heliusApiKey: "test-key", defillamaEnabled: true });

    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          expect(adapter.hydrateTokenMetadata).toBeDefined();
          yield* adapter.hydrateTokenMetadata!([
            { mint: STONK_MINT, symbol: "HYDRATED", decimals: 6 },
          ]);
          const pool = yield* adapter.getPoolState(POOL_ADDRESS, { skipStats: true });
          const decimals = yield* adapter.getTokenDecimals(STONK_MINT);
          return { symbol: pool.tokenXSymbol, decimals };
        }),
        layer,
      ),
    );

    expect(result).toEqual({ symbol: "HYDRATED", decimals: 6 });
    expect(
      metadataFetchUrls.filter(
        (url) => url.includes("coins.llama.fi") || url.includes("helius-rpc.com"),
      ),
    ).toEqual([]);
    expect(heliusCalls.count).toBe(0);
    expect(parsedSpy).not.toHaveBeenCalled();
  });
});

describe("symbol resolution helpers", () => {
  it("firstRealSymbolMeta skips null and prefix candidates in order", () => {
    const prefix = { symbol: "6GmA", decimals: 6 };
    const real = { symbol: "STONK", decimals: 6 };
    expect(firstRealSymbolMeta(STONK_MINT, [null, prefix, real])).toBe(real);
    expect(firstRealSymbolMeta(STONK_MINT, [prefix, null])).toBeNull();
    expect(firstRealSymbolMeta(STONK_MINT, [])).toBeNull();
  });

  it("firstDefinedDecimals returns the first candidate decimals, else the fallback", () => {
    expect(firstDefinedDecimals([null, { symbol: "X", decimals: 9 }], 6)).toBe(9);
    expect(firstDefinedDecimals([null, null], 6)).toBe(6);
    expect(firstDefinedDecimals([], undefined)).toBeUndefined();
  });

  it("fallbackTokenMeta builds the prefix symbol with the first defined price", () => {
    expect(fallbackTokenMeta(STONK_MINT, 6, [undefined, 1.5])).toEqual({
      symbol: "6GmA",
      decimals: 6,
      priceUsd: 1.5,
      priceFetchedAt: expect.any(Number),
    });
    expect(fallbackTokenMeta(STONK_MINT, 6, [])).toEqual({ symbol: "6GmA", decimals: 6 });
  });
});
