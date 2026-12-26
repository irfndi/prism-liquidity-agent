import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import {
  AdapterLive,
  parseMajorSpotPrices,
  priceMissTtlForMint,
  resolveMetadataPriceLayer,
  resolveDlmmBaseFeeRate,
  MAJOR_PRICE_MISS_CACHE_TTL_MS,
  getUnpricedWalletMintCount,
} from "../engine/adapter-service.js";
import type { CacheEntry } from "../engine/token-metadata-cache.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch, asOwner } from "./helpers.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  clearDefillamaCoinCacheForTest,
  setDefillamaRequestIntervalMsForTest,
} from "../engine/defillama-service.js";
import {
  clearDexscreenerCacheForTest,
  setDexscreenerRequestIntervalMsForTest,
} from "../engine/dexscreener-service.js";

const EXOTIC_MINT = new PublicKey(new Uint8Array(32).fill(3)).toBase58();
const UNKNOWN_MINT_ONE = new PublicKey(new Uint8Array(32).fill(4)).toBase58();
const UNKNOWN_MINT_TWO = new PublicKey(new Uint8Array(32).fill(5)).toBase58();

interface FakeTokenAccount {
  readonly mint: string;
  readonly amount: string;
  readonly decimals: number;
}

function tokenAccount(account: FakeTokenAccount, programId: PublicKey) {
  const data = Buffer.alloc(165);
  new PublicKey(account.mint).toBuffer().copy(data, 0);
  Keypair.generate().publicKey.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(BigInt(account.amount), 64);
  data.writeUInt8(1, 108);
  return {
    pubkey: Keypair.generate().publicKey,
    account: {
      data,
      executable: false,
      lamports: 2_039_280,
      owner: programId,
      rentEpoch: 0,
    },
  };
}

type TokenAccountsResult = Awaited<ReturnType<Connection["getTokenAccountsByOwner"]>>;
type MultipleAccountsResult = Awaited<ReturnType<Connection["getMultipleAccountsInfo"]>>;

function mockTokenAccountsByProgram(
  tokenProgram: ReadonlyArray<FakeTokenAccount>,
  token2022: ReadonlyArray<FakeTokenAccount> = [],
): void {
  const decimalsByMint = new Map<string, number>();
  for (const account of [...tokenProgram, ...token2022]) {
    decimalsByMint.set(account.mint, account.decimals);
  }
  vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation(
    async (_owner, filter) => {
      // SAFETY: This test fixture passes the web3 token-account filter shape.
      const programId = (filter as { readonly programId?: PublicKey }).programId;
      const programKey = programId ?? TOKEN_PROGRAM_ID;
      const accounts = programKey.equals(TOKEN_2022_PROGRAM_ID) ? token2022 : tokenProgram;
      return asOwner<TokenAccountsResult>({
        context: { slot: 1 },
        value: accounts.map((entry) => tokenAccount(entry, programKey)),
      });
    },
  );
  vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(async (mints) => {
    const rows = mints.map((mint) => {
      const decimals = decimalsByMint.get(mint.toBase58());
      if (decimals === undefined) return null;
      return {
        data: Buffer.from([decimals]),
        executable: false,
        lamports: 1,
        owner: TOKEN_PROGRAM_ID,
        rentEpoch: 0,
      };
    });
    return asOwner<MultipleAccountsResult>(rows);
  });
}

interface HeliusRpcBodyFixture {
  readonly id?: string;
  readonly method?: string;
  readonly params?: { readonly id?: string; readonly ids?: ReadonlyArray<string> };
}

function parseFetchJsonBody(init: RequestInit | undefined): HeliusRpcBodyFixture {
  const body = init?.body;
  if (Object.prototype.toString.call(body) !== "[object String]") return {};
  // SAFETY: the String tag check above establishes a runtime string body.
  const text = body as string;
  // SAFETY: test fixture parses the JSON body constructed by the adapter under test.
  return JSON.parse(text) as HeliusRpcBodyFixture;
}

function mockJupiterPrices(prices: Record<string, number>): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    if (String(url as unknown).includes("api.jup.ag/price/v3")) {
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, price] of Object.entries(prices)) body[mint] = { usdPrice: price };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected", { status: 500 });
  });
}

async function readWalletBalance(): Promise<number> {
  const layer = buildAdapterLayerWithWallet();
  const program = Effect.gen(function* () {
    const adapter = yield* AdapterService;
    return yield* adapter.getWalletBalanceUsd();
  }).pipe(Effect.provide(layer));
  return Effect.runPromise(program);
}

function buildAdapterLayerWithWallet(
  overrides: Partial<AppConfig> = {},
): Layer.Layer<AdapterService, never, never> {
  const walletPrivateKey = bs58.encode(Keypair.generate().secretKey);
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      ...overrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

describe("DLMM local base fee resolution (BR28)", () => {
  it("reads exact base fee fraction from getFeeInfo without RPC", () => {
    expect(
      resolveDlmmBaseFeeRate({
        getFeeInfo: () => ({ baseFeeRatePercentage: { toNumber: () => 0.25 } }),
        lbPair: {
          activeId: 0,
          binStep: 100,
          tokenXMint: PublicKey.default,
          tokenYMint: PublicKey.default,
          reserveX: PublicKey.default,
          reserveY: PublicKey.default,
          rewardInfos: [],
        },
      }),
    ).toBeCloseTo(0.0025);
  });

  it("falls back to null when neither getFeeInfo nor lbPair.parameters exist", () => {
    expect(
      resolveDlmmBaseFeeRate({
        lbPair: {
          activeId: 0,
          binStep: 100,
          tokenXMint: PublicKey.default,
          tokenYMint: PublicKey.default,
          reserveX: PublicKey.default,
          reserveY: PublicKey.default,
          rewardInfos: [],
        },
      }),
    ).toBeNull();
  });
});

describe("major spot price helpers", () => {
  it("parses CoinGecko simple/price rows onto known mints", () => {
    const prices = parseMajorSpotPrices({ solana: { usd: 100.5 }, "usd-coin": { usd: 1.0 } }, [
      SOL_MINT,
      USDC_MINT,
      EXOTIC_MINT,
    ]);
    expect(prices[SOL_MINT]).toBe(100.5);
    expect(prices[USDC_MINT]).toBe(1.0);
    expect(prices[EXOTIC_MINT]).toBeUndefined();
  });

  it("uses a short miss TTL for majors and the exotic TTL otherwise", () => {
    expect(priceMissTtlForMint(SOL_MINT, 600_000)).toBe(MAJOR_PRICE_MISS_CACHE_TTL_MS);
    expect(priceMissTtlForMint(EXOTIC_MINT, 600_000)).toBe(600_000);
  });
});

describe("AdapterService wallet balance reconciliation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sums native SOL + wSOL + USDC + an exotic token across both token programs", async () => {
    // native SOL 1 (getBalance) + wSOL ATA 1 (mint SOL_MINT) at $200 = $400,
    // USDC 3 at $1 = $3, exotic 2 at $5 = $10 → $413.
    const restore = mockJupiterPrices({ [SOL_MINT]: 200, [USDC_MINT]: 1, [EXOTIC_MINT]: 5 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram(
      [
        { mint: SOL_MINT, amount: "1000000000", decimals: 9 }, // wSOL: 1 SOL
        { mint: USDC_MINT, amount: "3000000", decimals: 6 }, // 3 USDC
      ],
      [{ mint: EXOTIC_MINT, amount: "2000000", decimals: 6 }], // 2 exotic on Token-2022
    );

    try {
      expect(await readWalletBalance()).toBeCloseTo(413, 5);
    } finally {
      restore();
    }
  });

  it("reports the current snapshot's unpriced mint count", async () => {
    const restore = mockJupiterPrices({});
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
    mockTokenAccountsByProgram([
      { mint: UNKNOWN_MINT_ONE, amount: "1000000", decimals: 6 },
      { mint: UNKNOWN_MINT_TWO, amount: "2000000", decimals: 6 },
    ]);
    try {
      await readWalletBalance();
      expect(getUnpricedWalletMintCount()).toBe(2);

      mockTokenAccountsByProgram([]);
      await readWalletBalance();
      expect(getUnpricedWalletMintCount()).toBe(0);
    } finally {
      restore();
    }
  });

  it("keeps null and undecodable raw mint RPC responses unknown and caches the failure briefly", async () => {
    let calls = 0;
    let parsedCalls = 0;
    const mint = Keypair.generate().publicKey.toBase58();
    vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(async () => {
      calls += 1;
      return [null];
    });
    vi.spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async () => {
      parsedCalls += 1;
      // SAFETY: The fixture deliberately supplies an unparsed RPC value to exercise validation.
      return { context: { slot: parsedCalls }, value: null } as never;
    });

    const layer = buildAdapterLayerWithWallet();
    const program = Effect.gen(function* () {
      const adapter = yield* AdapterService;
      const first = yield* Effect.result(adapter.getMintAuthorities(mint));
      const second = yield* Effect.result(adapter.getMintAuthorities(mint));
      return { first, second };
    }).pipe(Effect.provide(layer));

    const { first, second } = await Effect.runPromise(program);
    expect(first._tag).toBe("Failure");
    expect(second._tag).toBe("Failure");
    // The 60s negative cache collapses the repeated safety read on the same
    // mint across pools/cycles while still surfacing the identical failure.
    expect(calls).toBe(1);
    // Raw-decode path only: jsonParsed fallback is never trusted/consulted.
    expect(parsedCalls).toBe(0);
  });

  it("resolves live prices for every token instead of any hardcoded fallback", async () => {
    // SOL price comes from the live feed ($200), and the USDC leg is the ATA
    // sum (1 + 2 = 3 USDC at $1) → $203.
    const restore = mockJupiterPrices({ [SOL_MINT]: 200, [USDC_MINT]: 1 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([
      { mint: USDC_MINT, amount: "1000000", decimals: 6 },
      { mint: USDC_MINT, amount: "2000000", decimals: 6 },
    ]);

    try {
      expect(await readWalletBalance()).toBeCloseTo(203, 5);
    } finally {
      restore();
    }
  });

  it("skips a token whose USD price cannot be resolved (fail-closed, no throw)", async () => {
    // SOL $200 + USDC $3 priced; the exotic has no price → excluded. Total =
    // $203 despite holding 2 exotic tokens.
    const restore = mockJupiterPrices({ [SOL_MINT]: 200, [USDC_MINT]: 1 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([
      { mint: USDC_MINT, amount: "3000000", decimals: 6 },
      { mint: EXOTIC_MINT, amount: "2000000", decimals: 6 },
    ]);

    try {
      expect(await readWalletBalance()).toBeCloseTo(203, 5);
    } finally {
      restore();
    }
  });

  it("preserves the original observation time when promoting a metadata price", () => {
    // Promotion must not restamp fetchedAt=now: the wallet last-known grace
    // window must measure from the live observation, not metadata promotion.
    const observedAt = Date.now() - 59_000;
    const entry: CacheEntry = {
      meta: { symbol: "EXOTIC", decimals: 6, priceUsd: 5, priceFetchedAt: observedAt },
      fetchedAt: observedAt,
    };
    const tokenMetaCache = new Map<string, CacheEntry>([[EXOTIC_MINT, entry]]);
    const prices: Record<string, number> = {};
    const promotions: Array<{ mint: string; price: number; fetchedAt: number | undefined }> = [];
    const promoted = resolveMetadataPriceLayer(
      EXOTIC_MINT,
      entry,
      prices,
      tokenMetaCache,
      (mint, price, fetchedAt) => promotions.push({ mint, price, fetchedAt }),
      60_000,
    );
    expect(promoted).toBe(true);
    expect(prices[EXOTIC_MINT]).toBe(5);
    expect(promotions).toEqual([{ mint: EXOTIC_MINT, price: 5, fetchedAt: observedAt }]);
  });

  it("rejects a metadata price with a missing or future observation timestamp", () => {
    const now = Date.now();
    for (const priceFetchedAt of [undefined, now + 30_000]) {
      const meta: CacheEntry["meta"] = { symbol: "EXOTIC", decimals: 6, priceUsd: 5 };
      if (priceFetchedAt !== undefined) meta.priceFetchedAt = priceFetchedAt;
      const entry: CacheEntry = { meta, fetchedAt: now };
      const tokenMetaCache = new Map<string, CacheEntry>([[EXOTIC_MINT, entry]]);
      const prices: Record<string, number> = {};
      const promotions: Array<{ mint: string; price: number; fetchedAt: number | undefined }> = [];
      const promoted = resolveMetadataPriceLayer(
        EXOTIC_MINT,
        entry,
        prices,
        tokenMetaCache,
        (mint, price, fetchedAt) => promotions.push({ mint, price, fetchedAt }),
        60_000,
      );
      expect(promoted).toBe(false);
      expect(prices[EXOTIC_MINT]).toBeUndefined();
      expect(promotions).toEqual([]);
      expect(tokenMetaCache.has(EXOTIC_MINT)).toBe(false);
    }
  });

  it("bridges a transient provider miss with the last known price, then fails closed after 1h", async () => {
    // 2026-12-15 field incident: a wallet-held token priced every cycle for
    // 24m then vanished from all providers for one cache refresh; equity fell
    // ~40% and (after an empty-reap removed the position mark) falsely armed
    // daily_drawdown. Within 1h the last observed live price keeps valuation;
    // after 1h it stays fail-closed/excluded.
    let phase = 1;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: the value is intentionally opaque at this boundary and validated by the enclosing parser.
      if (String(url as unknown).includes("api.jup.ag/price/v3")) {
        const body: Record<string, { usdPrice: number }> =
          phase === 1
            ? { [SOL_MINT]: { usdPrice: 200 }, [EXOTIC_MINT]: { usdPrice: 5 } }
            : { [SOL_MINT]: { usdPrice: 200 } };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("provider unavailable", { status: 503 });
    });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([{ mint: EXOTIC_MINT, amount: "2000000", decimals: 6 }]);
    const realNow = Date.now.bind(Date);
    let fakeNow = realNow();
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    try {
      const layer = buildAdapterLayerWithWallet();
      const result = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        const first = yield* adapter.getWalletBalanceUsd();
        phase = 2;
        fakeNow += 61_000; // expire price cache (60s) and snapshot TTL (30s)
        const second = yield* adapter.getWalletBalanceUsd();
        const secondUnpriced = getUnpricedWalletMintCount();
        fakeNow += 3_600_001; // exceed the 1h last-known grace window
        const third = yield* adapter.getWalletBalanceUsd();
        const thirdUnpriced = getUnpricedWalletMintCount();
        return { first, second, secondUnpriced, third, thirdUnpriced };
      }).pipe(Effect.provide(layer));
      const balances = await Effect.runPromise(result);

      // 1 native SOL @ $200 + 2 exotic @ $5 = $210.
      expect(balances.first).toBeCloseTo(210, 5);
      // Provider miss (exotic absent, other providers 503) within grace:
      // last-known $5 keeps equity at $210 and the mint is not "unpriced".
      expect(balances.second).toBeCloseTo(210, 5);
      expect(balances.secondUnpriced).toBe(0);
      // Beyond 1h the stale price is refused: only SOL counts, exotic is
      // excluded fail-closed and reported unpriced.
      expect(balances.third).toBeCloseTo(200, 5);
      expect(balances.thirdUnpriced).toBe(1);
    } finally {
      restore();
    }
  });

  it("never values SOL with the $165 fallback when its price is unresolved", async () => {
    // No SOL price anywhere → SOL is skipped (NOT valued at $165). Only the 3
    // USDC at $1 count → $3, explicitly not $168.
    const restore = mockJupiterPrices({ [USDC_MINT]: 1 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([{ mint: USDC_MINT, amount: "3000000", decimals: 6 }]);

    try {
      const balance = await readWalletBalance();
      expect(balance).toBeCloseTo(3, 5);
      expect(balance).not.toBeCloseTo(168, 0);
    } finally {
      restore();
    }
  });

  it("prices SOL via CoinGecko spot when Jupiter is rate-limited (majors rescue)", async () => {
    // Jupiter blank (429/empty) must not zero the wallet: CoinGecko /simple/price
    // for solana still quotes a live USD price. Native 1 SOL @ $99 + 0 ATA = $99.
    const restore = mockFetch(async (url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response(JSON.stringify({ code: 429, message: "Too many requests" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (href.includes("/simple/price") && href.includes("solana")) {
        return new Response(JSON.stringify({ solana: { usd: 99 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (href.includes("token_price/solana")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([]);

    try {
      expect(await readWalletBalance()).toBeCloseTo(99, 5);
    } finally {
      restore();
    }
  });

  it("skips zero-amount token accounts", async () => {
    // A zero-amount USDC ATA must not change the sum. SOL $200 + USDC $1 = $201.
    const restore = mockJupiterPrices({ [SOL_MINT]: 200, [USDC_MINT]: 1 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([
      { mint: USDC_MINT, amount: "0", decimals: 6 },
      { mint: USDC_MINT, amount: "1000000", decimals: 6 },
    ]);

    try {
      expect(await readWalletBalance()).toBeCloseTo(201, 5);
    } finally {
      restore();
    }
  });

  it("shares concurrent wallet balance reads", async () => {
    const restore = mockJupiterPrices({ [SOL_MINT]: 200 });
    let balanceCalls = 0;

    vi.spyOn(Connection.prototype, "getBalance").mockImplementation(async () => {
      balanceCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return 1_000_000_000;
    });
    mockTokenAccountsByProgram([]);

    try {
      const layer = buildAdapterLayerWithWallet();
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* Effect.all([adapter.getWalletBalanceUsd(), adapter.getWalletBalanceUsd()]);
      }).pipe(Effect.provide(layer));

      const [first, second] = await Effect.runPromise(program);
      expect(first).toBe(200);
      expect(second).toBe(200);
      expect(balanceCalls).toBe(1);
    } finally {
      restore();
    }
  });

  it("prefers keyless Jupiter/CoinGecko over Helius getAsset (keyless-first ordering)", async () => {
    // Regression: the hot price path must NOT burn the shared Helius key when
    // a keyless provider (Jupiter) can resolve the mint. Helius is the last
    // resort, so it must never be called when Jupiter succeeds.
    let heliusCalls = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("api.jup.ag/price/v3")) {
        return new Response(JSON.stringify({ [USDC_MINT]: { usdPrice: 1 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.includes("helius") && u.includes("getAsset")) {
        heliusCalls += 1;
        return new Response("{}", { status: 429 });
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
    mockTokenAccountsByProgram([{ mint: USDC_MINT, amount: "3000000", decimals: 6 }]);

    try {
      const balance = await readWalletBalance();
      expect(balance).toBeCloseTo(3, 5);
      expect(heliusCalls).toBe(0); // keyless-first: Helius never consulted
    } finally {
      restore();
    }
  });
});

describe("AdapterService wallet holdings seam (getWalletHoldings)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function readWalletHoldings() {
    const layer = buildAdapterLayerWithWallet();
    const program = Effect.gen(function* () {
      const adapter = yield* AdapterService;
      return yield* adapter.getWalletHoldings();
    }).pipe(Effect.provide(layer));
    return Effect.runPromise(program);
  }

  it("returns per-mint holdings with accumulated atomics across both token programs", async () => {
    const restore = mockJupiterPrices({ [USDC_MINT]: 1, [EXOTIC_MINT]: 5 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
    mockTokenAccountsByProgram(
      [
        { mint: USDC_MINT, amount: "1000000", decimals: 6 },
        { mint: USDC_MINT, amount: "2000000", decimals: 6 },
      ],
      [{ mint: EXOTIC_MINT, amount: "2000000", decimals: 6 }],
    );

    try {
      const holdings = await readWalletHoldings();
      expect(holdings.size).toBe(2);
      expect(holdings.get(USDC_MINT)).toEqual({ amountAtomic: 3_000_000n, decimals: 6 });
      expect(holdings.get(EXOTIC_MINT)).toEqual({ amountAtomic: 2_000_000n, decimals: 6 });
    } finally {
      restore();
    }
  });

  it("omits zero-amount token accounts from the holdings map", async () => {
    const restore = mockJupiterPrices({ [USDC_MINT]: 1 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
    mockTokenAccountsByProgram([
      { mint: USDC_MINT, amount: "0", decimals: 6 },
      { mint: USDC_MINT, amount: "1000000", decimals: 6 },
    ]);

    try {
      const holdings = await readWalletHoldings();
      expect(holdings.get(USDC_MINT)).toEqual({ amountAtomic: 1_000_000n, decimals: 6 });
    } finally {
      restore();
    }
  });

  it("serves the balance AND the holdings from one cached snapshot read", async () => {
    // One snapshot = two token-account reads (Token Program + Token-2022);
    // the same mint reported under both programs accumulates to 2 USDC.
    // Balance + holdings + a repeat holdings read all share that snapshot.
    const restore = mockJupiterPrices({ [USDC_MINT]: 1 });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(0);
    let tokenAccountReads = 0;
    vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation(
      async (_owner, filter) => {
        tokenAccountReads += 1;
        // SAFETY: This test fixture passes the web3 token-account filter shape.
        const programId = (filter as { readonly programId?: PublicKey }).programId;
        const programKey = programId ?? TOKEN_PROGRAM_ID;
        return asOwner<TokenAccountsResult>({
          context: { slot: 1 },
          value: [tokenAccount({ mint: USDC_MINT, amount: "1000000", decimals: 6 }, programKey)],
        });
      },
    );

    try {
      const layer = buildAdapterLayerWithWallet();
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* Effect.all([
          adapter.getWalletBalanceUsd(),
          adapter.getWalletHoldings(),
          adapter.getWalletHoldings(),
        ]);
      }).pipe(Effect.provide(layer));

      const [balance, holdings, repeatHoldings] = await Effect.runPromise(program);
      expect(balance).toBeCloseTo(2, 5);
      expect(holdings.get(USDC_MINT)).toEqual({ amountAtomic: 2_000_000n, decimals: 6 });
      expect(repeatHoldings.get(USDC_MINT)).toEqual({ amountAtomic: 2_000_000n, decimals: 6 });
      expect(tokenAccountReads).toBe(2);
    } finally {
      restore();
    }
  });

  it("returns an empty map when no wallet is configured (paper mode)", async () => {
    const configLayer = Layer.succeed(
      ConfigService,
      defaultAppConfig({
        walletPrivateKey: "",
        solanaRpcUrl: "https://example.com",
        solanaRpcFallbackUrl: "",
        sqliteDbPath: ":memory:",
        autoUpdate: false,
      }),
    );
    const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const layer = Layer.provide(
      AdapterLive,
      Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
    ) as Layer.Layer<AdapterService, never, never>;

    const holdings = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getWalletHoldings();
      }).pipe(Effect.provide(layer)),
    );
    expect(holdings.size).toBe(0);
  });
});

describe("AdapterService getTokenPrices fallback behavior", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearDefillamaCoinCacheForTest();
    clearDexscreenerCacheForTest();
    setDefillamaRequestIntervalMsForTest(1_000);
    setDexscreenerRequestIntervalMsForTest(250);
  });

  async function readTokenPrices(
    mints: readonly string[],
    useFallback: boolean,
    overrides: Partial<AppConfig> = {},
  ): Promise<Record<string, number>> {
    const layer = buildAdapterLayerWithWallet(overrides);
    const program = Effect.gen(function* () {
      const adapter = yield* AdapterService;
      return yield* adapter.getTokenPrices([...mints], { useFallback });
    }).pipe(Effect.provide(layer));
    return Effect.runPromise(program);
  }

  it("uses DefiLlama's keyless batch price API before CoinGecko or Helius", async () => {
    setDefillamaRequestIntervalMsForTest(0);
    const timestamp = Math.floor(Date.now() / 1_000);
    const restore = mockFetch(async (url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response("{}", { status: 200 });
      }
      if (href.includes("coins.llama.fi/prices/current/")) {
        return new Response(
          JSON.stringify({
            coins: {
              [`solana:${EXOTIC_MINT}`]: {
                price: 5,
                confidence: 0.99,
                timestamp,
                decimals: 6,
                symbol: "EXOTIC",
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    try {
      const prices = await readTokenPrices([EXOTIC_MINT], false, {
        defillamaEnabled: true,
        dexscreenerEnabled: true,
      });
      expect(prices[EXOTIC_MINT]).toBe(5);
    } finally {
      restore();
    }
  });

  it("uses DexScreener's batch token-pair prices when higher-tier sources miss", async () => {
    setDexscreenerRequestIntervalMsForTest(0);
    const restore = mockFetch(async (url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response("{}", { status: 200 });
      }
      if (href.includes("api.dexscreener.com/tokens/v1/solana/")) {
        return new Response(
          JSON.stringify([
            {
              baseToken: { address: EXOTIC_MINT },
              quoteToken: { address: SOL_MINT },
              priceUsd: "5",
              priceNative: "0.07",
              liquidity: { usd: 10_000 },
            },
          ]),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    try {
      const prices = await readTokenPrices([EXOTIC_MINT], false, {
        defillamaEnabled: false,
        dexscreenerEnabled: true,
      });
      expect(prices[EXOTIC_MINT]).toBe(5);
    } finally {
      restore();
    }
  });

  it("uses the configured DefiLlama base URL from AppConfig, not process.env", async () => {
    setDefillamaRequestIntervalMsForTest(0);
    vi.stubEnv("DEFILLAMA_COINS_API_URL", "https://env-defillama.example");
    const timestamp = Math.floor(Date.now() / 1_000);
    const requestedUrls: string[] = [];
    const restore = mockFetch(async (url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      requestedUrls.push(href);
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response("{}", { status: 200 });
      }
      if (href.includes("defillama-config.example/prices/current/")) {
        return new Response(
          JSON.stringify({
            coins: {
              [`solana:${EXOTIC_MINT}`]: {
                price: 5,
                confidence: 0.99,
                timestamp,
                decimals: 6,
                symbol: "EXOTIC",
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    try {
      const prices = await readTokenPrices([EXOTIC_MINT], false, {
        defillamaEnabled: true,
        defillamaCoinsApiUrl: "https://defillama-config.example",
      });
      expect(prices[EXOTIC_MINT]).toBe(5);
      expect(requestedUrls.some((u) => u.includes("env-defillama.example"))).toBe(false);
    } finally {
      restore();
      vi.unstubAllEnvs();
    }
  });

  it("sends the configured CoinGecko API key, not process.env", async () => {
    vi.stubEnv("COINGECKO_API_KEY", "env-cg-key");
    const coinGeckoKeys: Array<string | null> = [];
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response(JSON.stringify({ code: 429, message: "Too many requests" }), {
          status: 429,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (href.includes("/simple/price") && href.includes("solana")) {
        // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
        const headers = new Headers(init?.headers as Record<string, string> | undefined);
        coinGeckoKeys.push(headers.get("x-cg-pro-api-key"));
        return new Response(JSON.stringify({ solana: { usd: 99 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (href.includes("token_price/solana")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("unexpected", { status: 500 });
    });
    vi.spyOn(Connection.prototype, "getBalance").mockResolvedValue(1_000_000_000);
    mockTokenAccountsByProgram([]);
    try {
      const layer = buildAdapterLayerWithWallet({ coingeckoApiKey: "config-cg-key" });
      const balance = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.getWalletBalanceUsd();
        }).pipe(Effect.provide(layer)),
      );
      expect(balance).toBeCloseTo(99, 5);
      expect(coinGeckoKeys.length).toBeGreaterThan(0);
      expect(coinGeckoKeys.every((k) => k === "config-cg-key")).toBe(true);
    } finally {
      restore();
      vi.unstubAllEnvs();
    }
  });

  it("BR28 chunks Jupiter Price v3 requests at 50 ids (75 mints → 50 + 25, zero truncation)", async () => {
    const mints = Array.from({ length: 75 }, (_, index) => `JupChunkMint${index}`);
    const jupiterRequests: Array<ReadonlyArray<string>> = [];
    const restore = mockFetch(async (url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3")) {
        const ids = (new URL(href).searchParams.get("ids") ?? "")
          .split(",")
          .filter((id) => id.length > 0);
        jupiterRequests.push(ids);
        const body: Record<string, { usdPrice: number }> = {};
        for (const id of ids) body[id] = { usdPrice: Number(id.replace("JupChunkMint", "")) + 1 };
        return new Response(JSON.stringify(body), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });
    try {
      const prices = await readTokenPrices(mints, false, {
        defillamaEnabled: false,
        dexscreenerEnabled: false,
        heliusApiKey: "",
      });
      expect(jupiterRequests).toHaveLength(2);
      expect(jupiterRequests[0]).toHaveLength(50);
      expect(jupiterRequests[1]).toHaveLength(25);
      expect(jupiterRequests[0]![0]).toBe("JupChunkMint0");
      expect(jupiterRequests[1]![24]).toBe("JupChunkMint74");
      for (const mint of mints) {
        expect(prices[mint]).toBeGreaterThan(0);
      }
    } finally {
      restore();
    }
  });

  it("BR28 batches Helius price lookups through one getAssetBatch JSON-RPC call", async () => {
    const mints = [UNKNOWN_MINT_ONE, UNKNOWN_MINT_TWO, EXOTIC_MINT];
    const heliusBodies: HeliusRpcBodyFixture[] = [];
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response("{}", { status: 200 });
      }
      if (href.includes("helius-rpc.com")) {
        const body = parseFetchJsonBody(init);
        heliusBodies.push(body);
        const ids = body.params?.ids ?? [];
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: ids.map((id, index) => ({
              id,
              token_info: {
                decimals: 6,
                price_info: { price_per_token: 10 + index, currency: "USD" },
              },
            })),
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const prices = await readTokenPrices(mints, false, {
        heliusApiKey: "test-key",
        defillamaEnabled: false,
        dexscreenerEnabled: false,
      });
      expect(heliusBodies.filter((body) => body.method === "getAssetBatch")).toHaveLength(1);
      expect(heliusBodies.filter((body) => body.method === "getAsset")).toHaveLength(0);
      expect(heliusBodies[0]?.params?.ids).toEqual(mints);
      expect(prices[UNKNOWN_MINT_ONE]).toBe(10);
      expect(prices[UNKNOWN_MINT_TWO]).toBe(11);
      expect(prices[EXOTIC_MINT]).toBe(12);
    } finally {
      restore();
    }
  });

  it("BR28 rejects getAssetBatch rows that identify a mint outside the requested chunk", async () => {
    const mints = [UNKNOWN_MINT_ONE, UNKNOWN_MINT_TWO];
    const restore = mockFetch(async (url: string | URL | Request) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response("{}", { status: 200 });
      }
      if (href.includes("helius-rpc.com")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "get-asset-batch",
            result: [
              {
                id: EXOTIC_MINT,
                token_info: {
                  decimals: 6,
                  price_info: { price_per_token: 99, currency: "USD" },
                },
              },
              {
                id: UNKNOWN_MINT_TWO,
                token_info: {
                  decimals: 6,
                  price_info: { price_per_token: 11, currency: "USD" },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const prices = await readTokenPrices(mints, false, {
        heliusApiKey: "test-key",
        defillamaEnabled: false,
        dexscreenerEnabled: false,
      });
      expect(prices[UNKNOWN_MINT_ONE]).toBe(0);
      expect(prices[UNKNOWN_MINT_TWO]).toBe(11);
    } finally {
      restore();
    }
  });

  it("BR28 falls back to single getAsset when getAssetBatch errors", async () => {
    const mints = [UNKNOWN_MINT_ONE, UNKNOWN_MINT_TWO];
    const methods: string[] = [];
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      const href = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (href.includes("api.jup.ag/price/v3") || href.includes("lite-api.jup.ag/price/v3")) {
        return new Response("{}", { status: 200 });
      }
      if (href.includes("helius-rpc.com")) {
        const body = parseFetchJsonBody(init);
        methods.push(body.method ?? "");
        if (body.method === "getAssetBatch") {
          return new Response("batch down", { status: 500 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              token_info: {
                decimals: 6,
                price_info: { price_per_token: 7, currency: "USD" },
              },
            },
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    });
    try {
      const prices = await readTokenPrices(mints, false, {
        heliusApiKey: "test-key",
        defillamaEnabled: false,
        dexscreenerEnabled: false,
      });
      expect(methods.filter((method) => method === "getAssetBatch")).toHaveLength(1);
      expect(methods.filter((method) => method === "getAsset")).toHaveLength(2);
      expect(prices[UNKNOWN_MINT_ONE]).toBe(7);
      expect(prices[UNKNOWN_MINT_TWO]).toBe(7);
    } finally {
      restore();
    }
  });

  it("resolves unresolved volatile AND stable mints to 0 — no static fallback", async () => {
    // All price sources fail (mockFetch 500s): fetchTokenPrices never fails —
    // every source catches its own errors and returns {} — so an unresolved
    // mint resolves to 0. No mint has a static fallback (stables included):
    // a failed stablecoin fetch must NOT silently price at $1 par, so
    // money-critical callers fail closed instead of sizing at a fiction.
    const restore = mockFetch(async () => new Response("down", { status: 500 }));
    try {
      expect(await readTokenPrices([SOL_MINT], false)).toEqual({ [SOL_MINT]: 0 });
      expect(await readTokenPrices([SOL_MINT], true)).toEqual({ [SOL_MINT]: 0 });
      expect(await readTokenPrices([USDC_MINT], false)).toEqual({ [USDC_MINT]: 0 });
      expect(await readTokenPrices([USDC_MINT], true)).toEqual({ [USDC_MINT]: 0 });
      // Volatile non-SOL mints (JitoSOL, JUP) also get no $1 fiction.
      const jitoSol = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYk6U5Yf9sW";
      const jup = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
      expect(await readTokenPrices([jitoSol, jup], true)).toEqual({ [jitoSol]: 0, [jup]: 0 });
    } finally {
      restore();
    }
  });

  it("prices a stablecoin from the live provider print, not assumed par", async () => {
    // A depegged USDC print (0.998) must flow through verbatim: the price
    // chain has no $1 constant to override it.
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("api.jup.ag/price/v3")) {
        return new Response(JSON.stringify({ [USDC_MINT]: { usdPrice: 0.998 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });
    try {
      expect(await readTokenPrices([USDC_MINT], false)).toEqual({ [USDC_MINT]: 0.998 });
      expect(await readTokenPrices([USDC_MINT], true)).toEqual({ [USDC_MINT]: 0.998 });
    } finally {
      restore();
    }
  });
});
