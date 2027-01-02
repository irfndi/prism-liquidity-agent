import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Connection, Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import bs58 from "bs58";
import { AdapterService, type AdapterApi } from "../engine/services.js";
import { makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import {
  meteredFetchWithSignal,
  settleWireMeterResponses,
  setWireMeterEnabled,
  snapshotAndResetWireBytes,
} from "../engine/wire-meter.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";
import { BIN_ARRAY_BINS_OFFSET, BIN_SLOT_SIZE, deriveBinArrayPda } from "../engine/bin-layout.js";
import {
  DLMM_PROGRAM_ID,
  POSITION_LIQUIDITY_SHARES_OFFSET,
  POSITION_LOWER_BIN_OFFSET,
  POSITION_SHARES_SLICE,
  POSITION_TAIL_SLICE,
  POSITION_V2_DISCRIMINATOR,
} from "../engine/position-layout.js";

// ─── Mocked Meteora DLMM SDK ─────────────────────────────────────────────────
// getPositionValueUsd must price the position's REAL on-chain X/Y holdings at
// LIVE token prices (no static fallbacks), fail open to null when a leg is
// unpriced, and never serve a pre-mutation mark after a position mutation
// (rebalance preserves positionPubKey, so the shared invalidation path must
// clear the mark cache too).

const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const POSITION_ADDRESS = Keypair.generate().publicKey.toBase58();
const TOKEN_X = new PublicKey("So11111111111111111111111111111111111111112");
const TOKEN_Y = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 10;
const BIN_ARRAY_FEE_SOL = 0.07143744;
const BITMAP_FEE_SOL = 0.01180416;

function makeIx(): TransactionInstruction {
  return new TransactionInstruction({
    keys: [],
    programId: new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"),
    data: Buffer.from([1]),
  });
}

interface FakePositionData {
  totalXAmount: string;
  totalYAmount: string;
  lowerBinId: number;
  upperBinId: number;
  feeX: BN;
  feeY: BN;
  totalXAmountExcludeTransferFee: BN;
  totalYAmountExcludeTransferFee: BN;
  feeXExcludeTransferFee: BN;
  feeYExcludeTransferFee: BN;
  rewardOne: BN;
  rewardTwo: BN;
  rewardOneExcludeTransferFee: BN;
  rewardTwoExcludeTransferFee: BN;
  lastUpdatedAt: number;
}

function makePositionData(overrides: Partial<FakePositionData> = {}): FakePositionData {
  return {
    totalXAmount: "2000000000", // 2 SOL (9 decimals)
    totalYAmount: "300000000", // 300 USDC (6 decimals)
    lowerBinId: 4960,
    upperBinId: 4980,
    feeX: new BN(0),
    feeY: new BN(0),
    totalXAmountExcludeTransferFee: new BN(2_000_000_000),
    totalYAmountExcludeTransferFee: new BN(300_000_000),
    feeXExcludeTransferFee: new BN(0),
    feeYExcludeTransferFee: new BN(0),
    rewardOne: new BN(0),
    rewardTwo: new BN(0),
    rewardOneExcludeTransferFee: new BN(0),
    rewardTwoExcludeTransferFee: new BN(0),
    lastUpdatedAt: 0,
    ...overrides,
  };
}

interface FakeMarkTokens {
  readonly xMint: PublicKey;
  readonly yMint: PublicKey;
  readonly xDecimals: number;
  readonly yDecimals: number;
  /** Leg pin, when the client's mint objects no longer match lbPair. */
  readonly xPublicKey?: PublicKey;
  readonly yPublicKey?: PublicKey;
}

const DEFAULT_MARK_TOKENS: FakeMarkTokens = {
  xMint: TOKEN_X,
  yMint: TOKEN_Y,
  xDecimals: 9,
  yDecimals: 6,
};

function makeFakeDlmm(opts: { positionData: FakePositionData; tokens?: FakeMarkTokens }) {
  const tokens = opts.tokens ?? DEFAULT_MARK_TOKENS;
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: ACTIVE_BIN_ID,
      binStep: BIN_STEP,
      tokenXMint: tokens.xMint,
      tokenYMint: tokens.yMint,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: {
      publicKey: tokens.xPublicKey ?? tokens.xMint,
      mint: { decimals: tokens.xDecimals },
    },
    tokenY: {
      publicKey: tokens.yPublicKey ?? tokens.yMint,
      mint: { decimals: tokens.yDecimals },
    },
    refetchStates: vi.fn(async () => {}),
    getPosition: vi.fn(async (pubkey: PublicKey) => ({
      publicKey: pubkey,
      positionData: opts.positionData,
    })),
    simulateRebalancePosition: vi.fn(async () => ({
      rebalancePosition: { address: new PublicKey(POSITION_ADDRESS) },
      simulationResult: { actualAmountXDeposited: new BN(0) },
      binArrayCost: 2 * BIN_ARRAY_FEE_SOL,
      binArrayCount: 2,
      binArrayExistence: new Set<string>(),
      bitmapExtensionCost: BITMAP_FEE_SOL,
    })),
    rebalancePosition: vi.fn(async () => ({
      initBinArrayInstructions: [makeIx()],
      rebalancePositionInstruction: [makeIx(), makeIx()],
    })),
    removeLiquidity: vi.fn(async () => {
      throw new Error("removeLiquidity must not be called");
    }),
    initializePositionAndAddLiquidityByStrategy: vi.fn(async () => {
      throw new Error("initializePositionAndAddLiquidityByStrategy must not be called");
    }),
  } satisfies MeteoraDlmmClient;
}

const dlmmState = vi.hoisted(() => ({
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  current: null as ReturnType<typeof makeFakeDlmm> | null,
}));

const createFakeDlmm = async () => {
  if (!dlmmState.current) throw new Error("fake DLMM instance not set");
  const fake = dlmmState.current;
  if (!fake) throw new Error("fake DLMM instance not set");
  return fake;
};

// ─── Adapter layer wiring (mirrors bench/adapter-rebalance.test.ts) ─────────

const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);

function makeAdapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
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
      solPriceUsd: 150, // static fallback price — must NEVER be used by the mark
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

async function runWithAdapter<A, E>(effect: Effect.Effect<A, E, AdapterService>): Promise<A> {
  return Effect.runPromise(
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    Effect.provide(effect, makeAdapterLayer()) as Effect.Effect<A, E, never>,
  );
}

// getPositionValueUsd is optional in the service contract (program.ts guards
// it too); the adapter under test always provides it.
function readPositionValueUsd(
  adapter: AdapterApi,
  poolAddress: string,
  positionPubKey: string,
  options?: { readonly bypassCache?: boolean },
): Effect.Effect<number | null, never, never> {
  const read = adapter.getPositionValueUsd;
  if (read == null) return Effect.succeed(null);
  return read(poolAddress, positionPubKey, options);
}

function mockTokenPrices(prices: Record<string, number>): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    const u = String(url as unknown);
    if (u.includes("api.jup.ag/price/v3")) {
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, price] of Object.entries(prices)) body[mint] = { usdPrice: price };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (u.includes("example.com")) {
      // Slice reads are unavailable in these fallback-mark tests: return a
      // null account so the sliced path fails closed quickly to dlmm.getPosition.
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { context: { slot: 1 }, value: null },
        }),
        { status: 200 },
      );
    }
    return new Response("unexpected", { status: 500 });
  });
}

function mockRpcSendPipeline(): void {
  vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
    blockhash: bs58.encode(new Uint8Array(32).fill(7)),
    lastValidBlockHeight: 1_000_000,
  });
  let n = 0;
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(() => {
    n += 1;
    return Promise.resolve(`mock-sig-${n}`);
  });
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
    context: { slot: 1 },
    value: [
      {
        slot: 1,
        confirmations: 1,
        err: null,
        confirmationStatus: "confirmed",
      },
    ],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  dlmmState.current = null;
});

// ─── Real on-chain position mark ─────────────────────────────────────────────

describe("adapter.getPositionValueUsd (real on-chain mark)", () => {
  it("prices the position's on-chain X/Y holdings at live token prices", async () => {
    const positionData = makePositionData(); // 2 SOL + 300 USDC
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const value = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      // 2 SOL × $200 + 300 USDC × $1 = $700
      expect(value).toBeCloseTo(700, 5);
    } finally {
      restore();
    }
  });

  it("serves the cached mark within the TTL without re-reading the position", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const [first, second] = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const a = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          const b = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          return [a, b] as const;
        }),
      );
      expect(first).toBeCloseTo(700, 5);
      expect(second).toBeCloseTo(700, 5);
      expect(fake.getPosition).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("bypassCache skips the cached mark, reads fresh chain state, and refreshes the cache", async () => {
    const positionData = makePositionData(); // 2 SOL + 300 USDC → $700
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const [first, cached, bypassed, refreshed] = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const a = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          // The on-chain holdings shrink (what a drawdown/arb would do) while
          // the 60 s mark cache still holds the pre-move $700 mark.
          positionData.totalXAmount = "1000000000"; // 1 SOL + 300 USDC → $500
          positionData.totalYAmount = "300000000";
          const b = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          const c = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS, {
            bypassCache: true,
          });
          const d = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          return [a, b, c, d] as const;
        }),
      );
      expect(first).toBeCloseTo(700, 5);
      expect(cached).toBeCloseTo(700, 5); // default still serves the 60 s cache
      expect(bypassed).toBeCloseTo(500, 5); // bypass reads fresh chain state
      expect(refreshed).toBeCloseTo(500, 5); // fresh value replaced the cached mark
      // One read for first, one fresh bypass read; neither default read hit RPC.
      expect(fake.getPosition).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it("bypassCache also bypasses the 60s token-price cache so a falling price cannot inflate fresh holdings", async () => {
    // Crash scenario: price drops $10 → $7 while SOL converts into more base
    // tokens (10 → 12). Fresh holdings × fresh price = $84; fresh holdings ×
    // stale $10 price would fabricate $120 and hide the drawdown.
    const positionData = makePositionData({
      totalXAmount: "10000000000", // 10 SOL (9 decimals)
      totalYAmount: "0",
    });
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    const prices = {
      [TOKEN_X.toBase58()]: 10,
      [TOKEN_Y.toBase58()]: 1,
    };
    const restore = mockTokenPrices(prices);

    try {
      const [first, cached, bypassed, refreshed] = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const a = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          // Within 60 s: price falls to $7 and holdings grow to 12 SOL.
          prices[TOKEN_X.toBase58()] = 7;
          positionData.totalXAmount = "12000000000"; // 12 SOL
          const b = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          const c = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS, {
            bypassCache: true,
          });
          const d = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          return [a, b, c, d] as const;
        }),
      );
      expect(first).toBeCloseTo(100, 5);
      expect(cached).toBeCloseTo(100, 5); // default still serves the 60 s mark cache
      expect(bypassed).toBeCloseTo(84, 5); // fresh holdings × fresh $7 price
      expect(bypassed).not.toBeCloseTo(120, 5); // stale $10 × 12 would fabricate $120
      expect(refreshed).toBeCloseTo(84, 5); // fresh mark replaced the cached mark
      expect(fake.getPosition).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it("bypassCache fails closed to null when the fresh price fetch fails instead of serving the cached price", async () => {
    const positionData = makePositionData({
      totalXAmount: "10000000000", // 10 SOL
      totalYAmount: "0",
    });
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    let failPrices = false;
    const restore = mockFetch(async (url: string | URL | Request) => {
      const u = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
      if (u.includes("api.jup.ag/price/v3") || u.includes("lite-api.jup.ag/price/v3")) {
        if (failPrices) return new Response("down", { status: 500 });
        return new Response(
          JSON.stringify({
            [TOKEN_X.toBase58()]: { usdPrice: 10 },
            [TOKEN_Y.toBase58()]: { usdPrice: 1 },
          }),
          { status: 200 },
        );
      }
      if (u.includes("example.com")) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { context: { slot: 1 }, value: null },
          }),
          { status: 200 },
        );
      }
      return new Response("down", { status: 500 });
    });

    try {
      const [first, bypassed] = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const a = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          failPrices = true;
          const b = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS, {
            bypassCache: true,
          });
          return [a, b] as const;
        }),
      );
      expect(first).toBeCloseTo(100, 5);
      expect(bypassed).toBeNull(); // never falls back to the cached $10/$100 mark
    } finally {
      restore();
    }
  });

  it("returns null when a leg's live price is unavailable — never a static fallback mark", async () => {
    // Jupiter prices only USDC; SOL has no live price. The config carries a
    // static solPriceUsd=150 fallback — if the mark used fallback prices it
    // would fabricate 2×150 + 300×1 = $600 and skip the HODL-anchored
    // fallback. Fail-open null is the only correct answer.
    const positionData = makePositionData();
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices({ [TOKEN_Y.toBase58()]: 1 });

    try {
      const value = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(value).toBeNull();
    } finally {
      restore();
    }
  });

  it("returns null when a leg's live price is non-positive", async () => {
    const positionData = makePositionData();
    dlmmState.current = makeFakeDlmm({ positionData });
    // Jupiter reports a 0 price for SOL — treat as unpriced, fail open.
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 0, [TOKEN_Y.toBase58()]: 1 });

    try {
      const value = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(value).toBeNull();
    } finally {
      restore();
    }
  });

  it("clears the mark cache on the shared invalidation path after a position mutation", async () => {
    // A rebalance preserves positionPubKey; without cache invalidation the
    // next valuation would serve the pre-rebalance mark for up to 60s.
    const positionData = makePositionData(); // 2 SOL + 300 USDC → $700
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    mockRpcSendPipeline();
    const restore = mockTokenPrices({ [TOKEN_X.toBase58()]: 200, [TOKEN_Y.toBase58()]: 1 });

    try {
      const first = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(first).toBeCloseTo(700, 5);

      // Mutate the position's on-chain holdings (what a rebalance would do).
      positionData.totalXAmount = "1000000000"; // 1 SOL + 300 USDC → $500
      positionData.totalYAmount = "300000000";

      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
        }),
      );
      expect(result.positionPubKey).toBe(POSITION_ADDRESS);
      expect(fake.removeLiquidity).not.toHaveBeenCalled();
      expect(fake.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();

      // The mark after the mutation must be the FRESH read ($500), not the
      // stale pre-rebalance $700.
      const second = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(second).toBeCloseTo(500, 5);
      // 1 initial read + 1 rebalance read + 1 fill-proof read + 1
      // post-rebalance read — the last read must NOT have hit the cache.
      expect(fake.getPosition).toHaveBeenCalledTimes(4);
    } finally {
      restore();
    }
  });

  // ── 2026-12-27 TAPP/SOL post-rebalance 1,000× mark incident ───────────────
  //
  // Live: a $47 single-sided-y TAPP/SOL position was forced-rebalanced, then
  // two fresh valuation reads >61 s apart returned $26,444.77 and $21,747.13.
  // The raw amounts were real; the DLMM client's `tokenX`/`tokenY` mint
  // objects had been rebuilt (refetchStates) with the two mint accounts
  // desynced, so SOL's 9-decimal amount was divided by TAPP's 6 (1,000×) and
  // TAPP's 6-decimal amount by SOL's 9 (1/1,000). Total value ~$46.93.
  const TAPP_MINT = new PublicKey("2DJHA6raumg7j1t5GFxzyYLij3sGoEBBsvs1wSs3pump");
  const SOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");
  const TAPP_PRICE_USD = 0.0002447842963942235;
  const SOL_PRICE_USD = 60.55925875394286;
  const INCIDENT_POSITION = makePositionData({
    totalXAmount: "83700000000", // 83,700 TAPP (6 decimals) → $20.49
    totalYAmount: "436675846", // 0.436675846 SOL (9 decimals) → $26.44
  });
  const TRUE_INCIDENT_USD =
    (83_700_000_000 / 10 ** 6) * TAPP_PRICE_USD + (436_675_846 / 10 ** 9) * SOL_PRICE_USD;
  // What the broken client-decimal formula produced (the live glitch).
  const BROKEN_INCIDENT_USD =
    (83_700_000_000 / 10 ** 9) * TAPP_PRICE_USD + (436_675_846 / 10 ** 6) * SOL_PRICE_USD;

  async function readIncidentMark(
    tokens: FakeMarkTokens,
    hydrate: boolean,
  ): Promise<number | null> {
    dlmmState.current = makeFakeDlmm({ positionData: INCIDENT_POSITION, tokens });
    return runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (hydrate && adapter.hydrateTokenMetadata !== undefined) {
          yield* adapter.hydrateTokenMetadata([
            { mint: TAPP_MINT.toBase58(), symbol: "TAPP", decimals: 6 },
            { mint: SOL_MINT.toBase58(), symbol: "SOL", decimals: 9 },
          ]);
        }
        return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
      }),
    );
  }

  it("returns the true ~$47 mark for the swapped-decimal TAPP/SOL client (root cause)", async () => {
    // Swapped mint decimals on the cached client, but the leg pins still
    // point at the pool's canonical mints (exactly the post-refetch shape).
    const restore = mockTokenPrices({
      [TAPP_MINT.toBase58()]: TAPP_PRICE_USD,
      [SOL_MINT.toBase58()]: SOL_PRICE_USD,
    });
    try {
      const poisoned = await readIncidentMark(
        {
          xMint: TAPP_MINT,
          yMint: SOL_MINT,
          xDecimals: 9, // SOL's decimals on the TAPP object
          yDecimals: 6, // TAPP's decimals on the SOL object
        },
        true,
      );
      expect(poisoned).not.toBeNull();
      expect(poisoned).toBeCloseTo(TRUE_INCIDENT_USD, 6);
      // The old client-decimal formula produced the ~1,000× phantom.
      expect(BROKEN_INCIDENT_USD).toBeGreaterThan(26_000);
      expect(BROKEN_INCIDENT_USD / TRUE_INCIDENT_USD).toBeGreaterThan(500);
    } finally {
      restore();
    }
  });

  it("prices an unpoisoned TAPP/SOL client identically (provenance does not depend on the glitch)", async () => {
    const restore = mockTokenPrices({
      [TAPP_MINT.toBase58()]: TAPP_PRICE_USD,
      [SOL_MINT.toBase58()]: SOL_PRICE_USD,
    });
    try {
      const healthy = await readIncidentMark(
        { xMint: TAPP_MINT, yMint: SOL_MINT, xDecimals: 6, yDecimals: 9 },
        false,
      );
      expect(healthy).toBeCloseTo(TRUE_INCIDENT_USD, 6);
    } finally {
      restore();
    }
  });

  it("fails closed when a swapped leg has no address-keyed authority", async () => {
    const restore = mockTokenPrices({
      [TAPP_MINT.toBase58()]: TAPP_PRICE_USD,
      [SOL_MINT.toBase58()]: SOL_PRICE_USD,
    });
    try {
      // No hydration: SOL is known (9) but TAPP has no pinned decimals, so a
      // detected swap cannot be fully repaired — return an unknown mark.
      const unhydrated = await readIncidentMark(
        {
          xMint: TAPP_MINT,
          yMint: SOL_MINT,
          xDecimals: 9,
          yDecimals: 6,
        },
        false,
      );
      expect(unhydrated).toBeNull();
    } finally {
      restore();
    }
  });

  it("fails closed when a client leg no longer pins to the lbPair mint", async () => {
    const restore = mockTokenPrices({
      [TAPP_MINT.toBase58()]: TAPP_PRICE_USD,
      [SOL_MINT.toBase58()]: SOL_PRICE_USD,
    });
    try {
      const unpinned = await readIncidentMark(
        {
          xMint: TAPP_MINT,
          yMint: SOL_MINT,
          xDecimals: 6,
          yDecimals: 9,
          xPublicKey: SOL_MINT,
          yPublicKey: TAPP_MINT,
        },
        true,
      );
      expect(unpinned).toBeNull();
    } finally {
      restore();
    }
  });
});

// ─── BR23: sliced position-mark reads + SDK parity ────────────────────────────

interface MarkScenario {
  readonly name: string;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly shareForBin: (binId: number) => bigint;
  readonly bins: (binId: number) => { xAmount: bigint; yAmount: bigint; supply: bigint };
}

interface RpcRequestRecord {
  readonly method: string;
  readonly pubkey: string;
  readonly slice: { readonly offset: number; readonly length: number } | undefined;
}

const DEFAULT_MARK_BIN = (binId: number) => ({
  xAmount: BigInt((binId + 1000) * 7 + 3),
  yAmount: BigInt((binId + 2000) * 11 + 5),
  supply: BigInt((binId + 3000) * 17 + 9),
});

function encodeMarkShares(scenario: MarkScenario): Buffer {
  const head = Buffer.alloc(POSITION_LIQUIDITY_SHARES_OFFSET + 70 * 16);
  Buffer.from(POSITION_V2_DISCRIMINATOR).copy(head, 0);
  new PublicKey(POOL_ADDRESS).toBuffer().copy(head, 8);
  for (let index = 0; index <= scenario.upperBinId - scenario.lowerBinId; index += 1) {
    const share = scenario.shareForBin(scenario.lowerBinId + index);
    const offset = POSITION_LIQUIDITY_SHARES_OFFSET + index * 16;
    head.writeBigUInt64LE(share & ((1n << 64n) - 1n), offset);
    head.writeBigUInt64LE(share >> 64n, offset + 8);
  }
  return head;
}

function encodeMarkTail(scenario: MarkScenario): Buffer {
  const tail = Buffer.alloc(8);
  tail.writeInt32LE(scenario.lowerBinId, 0);
  tail.writeInt32LE(scenario.upperBinId, 4);
  return tail;
}

interface MarkTotals {
  readonly totalX: bigint;
  readonly totalY: bigint;
}

function expectedMarkTotals(scenario: MarkScenario): MarkTotals {
  let totalX = 0n;
  let totalY = 0n;
  for (let binId = scenario.lowerBinId; binId <= scenario.upperBinId; binId += 1) {
    const share = scenario.shareForBin(binId);
    if (share === 0n) continue;
    const bin = scenario.bins(binId);
    if (bin.supply === 0n) continue;
    totalX += (share * bin.xAmount) / bin.supply;
    totalY += (share * bin.yAmount) / bin.supply;
  }
  return { totalX, totalY };
}

function expectedMarkUsd(scenario: MarkScenario, priceX = 200, priceY = 1): number {
  const totals = expectedMarkTotals(scenario);
  return (Number(totals.totalX) / 10 ** 9) * priceX + (Number(totals.totalY) / 10 ** 6) * priceY;
}

function binArrayBuffer(arrayIndex: number, scenario: MarkScenario): Buffer {
  const buf = Buffer.alloc(70 * BIN_SLOT_SIZE);
  for (let slot = 0; slot < 70; slot += 1) {
    const binId = arrayIndex * 70 + slot;
    const bin = scenario.bins(binId);
    const offset = slot * BIN_SLOT_SIZE;
    buf.writeBigUInt64LE(bin.xAmount, offset);
    buf.writeBigUInt64LE(bin.yAmount, offset + 8);
    const price = 150n << 64n;
    buf.writeBigUInt64LE(price & ((1n << 64n) - 1n), offset + 16);
    buf.writeBigUInt64LE(price >> 64n, offset + 24);
    buf.writeBigUInt64LE(bin.supply, offset + 32);
  }
  return buf;
}

interface StubRpcAccountValue {
  readonly data: readonly [string, string];
  readonly executable: boolean;
  readonly lamports: number;
  readonly owner: string;
  readonly rentEpoch: number;
}

interface StubRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly result: {
    readonly context: { readonly slot: number };
    readonly value: StubRpcAccountValue | null;
  };
}

interface StubRpcRequestBody {
  readonly id?: string | number;
  readonly method?: string;
  readonly params?: readonly [
    string | undefined,
    { readonly dataSlice?: { readonly offset: number; readonly length: number } } | undefined,
  ];
}

function rpcAccountInfoBody(
  id: string | number | undefined,
  data: Buffer,
  owner: PublicKey = DLMM_PROGRAM_ID,
): StubRpcResponse {
  return {
    jsonrpc: "2.0",
    id: id ?? 1,
    result: {
      context: { slot: 1 },
      value: {
        data: [data.toString("base64"), "base64"],
        executable: false,
        lamports: 1,
        owner: owner.toBase58(),
        rentEpoch: 0,
      },
    },
  };
}

function rpcNullAccountBody(id: string | number | undefined): StubRpcResponse {
  return {
    jsonrpc: "2.0",
    id: id ?? 1,
    result: { context: { slot: 1 }, value: null },
  };
}

function mockMarkFetch(
  scenario: MarkScenario,
  opts: {
    readonly serveSlices: boolean;
    readonly headOverride?: Buffer;
    readonly record?: RpcRequestRecord[];
    readonly prices?: Record<string, number>;
  },
): () => void {
  const poolPk = new PublicKey(POOL_ADDRESS);
  const arrayPdas = new Map<string, number>();
  for (let arrayIndex = 60; arrayIndex <= 80; arrayIndex += 1) {
    arrayPdas.set(deriveBinArrayPda(poolPk, arrayIndex).toBase58(), arrayIndex);
  }
  const head = opts.headOverride ?? encodeMarkShares(scenario);
  const tail = encodeMarkTail(scenario);
  const arrayBuffers = new Map<number, Buffer>();
  const getArrayBuffer = (arrayIndex: number): Buffer => {
    let buf = arrayBuffers.get(arrayIndex);
    if (buf === undefined) {
      buf = binArrayBuffer(arrayIndex, scenario);
      arrayBuffers.set(arrayIndex, buf);
    }
    return buf;
  };
  // oxlint-disable-next-line complexity -- deterministic RPC fixture with slice routing branches.
  return mockFetch(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes("api.jup.ag/price/v3")) {
      const prices = opts.prices ?? {
        [TOKEN_X.toBase58()]: 200,
        [TOKEN_Y.toBase58()]: 1,
      };
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, price] of Object.entries(prices)) body[mint] = { usdPrice: price };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    const rawBody =
      init?.body === undefined
        ? "{}"
        : await new Request("http://rpc.invalid/", { method: "POST", body: init.body }).text();
    // SAFETY: stub parses only JSON-RPC request bodies sent by the adapter under test.
    const parsed = JSON.parse(rawBody) as StubRpcRequestBody | StubRpcRequestBody[];
    const requestBody = (body: StubRpcRequestBody) => {
      const params = body.params;
      return {
        id: body.id,
        method: body.method,
        pubkey: params?.[0] ?? "",
        slice: params?.[1]?.dataSlice,
      };
    };
    // oxlint-disable-next-line complexity -- deterministic RPC fixture with slice routing branches.
    const respondBody = (body: StubRpcRequestBody, recordRequests: boolean): StubRpcResponse => {
      const request = requestBody(body);
      if (recordRequests) {
        opts.record?.push({
          method: request.method ?? "",
          pubkey: request.pubkey,
          slice: request.slice,
        });
      }
      if (!opts.serveSlices) return rpcNullAccountBody(request.id);
      if (request.method !== "getAccountInfo") return rpcNullAccountBody(request.id);
      if (request.pubkey === positionAddressForMark()) {
        if (
          request.slice?.offset === POSITION_SHARES_SLICE.offset &&
          request.slice.length === POSITION_SHARES_SLICE.length
        ) {
          return rpcAccountInfoBody(request.id, head);
        }
        if (
          request.slice?.offset === POSITION_TAIL_SLICE.offset &&
          request.slice.length === POSITION_TAIL_SLICE.length
        ) {
          return rpcAccountInfoBody(request.id, tail);
        }
        return rpcNullAccountBody(request.id);
      }
      if (
        request.pubkey === POOL_ADDRESS &&
        request.slice?.offset === 76 &&
        request.slice.length === 6
      ) {
        const active = Buffer.alloc(6);
        active.writeInt32LE(5000, 0);
        active.writeUInt16LE(10, 4);
        return rpcAccountInfoBody(request.id, active);
      }
      const arrayIndex = arrayPdas.get(request.pubkey);
      if (arrayIndex !== undefined && request.slice !== undefined) {
        if (
          request.slice.offset < BIN_ARRAY_BINS_OFFSET ||
          request.slice.length % BIN_SLOT_SIZE !== 0 ||
          request.slice.offset + request.slice.length > 70 * BIN_SLOT_SIZE + BIN_ARRAY_BINS_OFFSET
        ) {
          return rpcNullAccountBody(request.id);
        }
        const array = getArrayBuffer(arrayIndex);
        const start = request.slice.offset - BIN_ARRAY_BINS_OFFSET;
        return rpcAccountInfoBody(request.id, array.subarray(start, start + request.slice.length));
      }
      return rpcNullAccountBody(request.id);
    };
    if (Array.isArray(parsed)) {
      return new Response(JSON.stringify(parsed.map((body) => respondBody(body, true))), {
        status: 200,
      });
    }
    return new Response(JSON.stringify(respondBody(parsed, true)), { status: 200 });
  });
}

function positionAddressForMark(): string {
  return POSITION_ADDRESS;
}

const MARK_SCENARIOS: ReadonlyArray<MarkScenario> = [
  {
    name: "in-range",
    lowerBinId: 4990,
    upperBinId: 5005,
    shareForBin: (binId) => BigInt((binId % 4) + 1) * 3n,
    bins: DEFAULT_MARK_BIN,
  },
  {
    name: "OOR-below",
    lowerBinId: 4900,
    upperBinId: 4920,
    shareForBin: (binId) => BigInt(binId - 4890),
    bins: DEFAULT_MARK_BIN,
  },
  {
    name: "OOR-above",
    lowerBinId: 5060,
    upperBinId: 5080,
    shareForBin: (binId) => BigInt(binId - 5050),
    bins: DEFAULT_MARK_BIN,
  },
  {
    name: "partial-bin lines across two bin arrays",
    lowerBinId: 4960,
    upperBinId: 5000,
    shareForBin: (binId) =>
      binId === 4962 || binId === 4965 || binId === 4980 || binId === 5000
        ? BigInt(binId - 4950)
        : 0n,
    bins: DEFAULT_MARK_BIN,
  },
];

async function runMarkScenario(
  scenario: MarkScenario,
  opts: {
    readonly serveSlices: boolean;
    readonly headOverride?: Buffer;
    readonly record?: RpcRequestRecord[];
  },
): Promise<{
  readonly value: number | null;
  readonly getPositionCalls: number;
}> {
  const totals = expectedMarkTotals(scenario);
  const fake = makeFakeDlmm({
    positionData: makePositionData({
      totalXAmount: totals.totalX.toString(),
      totalYAmount: totals.totalY.toString(),
    }),
  });
  dlmmState.current = fake;
  const restore = mockMarkFetch(scenario, opts);
  try {
    const value = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
      }),
    );
    return { value, getPositionCalls: fake.getPosition.mock.calls.length };
  } finally {
    restore();
  }
}

describe("BR23 sliced position-mark parity (via adapter.getPositionValueUsd)", () => {
  it.each(MARK_SCENARIOS)(
    "matches the SDK getPosition valuation for $name with slices and falls back identically when slices are unavailable",
    async (scenario) => {
      const expected = expectedMarkUsd(scenario);
      const sliced = await runMarkScenario(scenario, { serveSlices: true });
      expect(sliced.value).toBeCloseTo(expected, 6);
      expect(sliced.getPositionCalls, "sliced path must not call dlmm.getPosition").toBe(0);

      const fallback = await runMarkScenario(scenario, { serveSlices: false });
      expect(fallback.value).toBeCloseTo(expected, 6);
      expect(fallback.getPositionCalls).toBe(1);
      expect(fallback.value).toBe(sliced.value);
    },
  );

  it("reuses the cached ±20 bin window and fetches only the missing minimal slice", async () => {
    const scenario: MarkScenario = {
      name: "partial cached coverage",
      lowerBinId: 4975,
      upperBinId: 4990,
      shareForBin: (binId) => (binId === 4976 || binId === 4985 ? (binId === 4976 ? 9n : 14n) : 0n),
      bins: DEFAULT_MARK_BIN,
    };
    const totals = expectedMarkTotals(scenario);
    const fake = makeFakeDlmm({
      positionData: makePositionData({
        totalXAmount: totals.totalX.toString(),
        totalYAmount: totals.totalY.toString(),
      }),
    });
    dlmmState.current = fake;
    const calls: RpcRequestRecord[] = [];
    const restore = mockMarkFetch(scenario, { serveSlices: true, record: calls });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getBinArray(POOL_ADDRESS);
          calls.length = 0;
          const mark = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          return mark;
        }),
      );
      expect(result).toBeCloseTo(expectedMarkUsd(scenario), 6);
      expect(fake.getPosition).not.toHaveBeenCalled();
      // Cached ±20 window covers 4980..5020; only bins 4975-4979 need a
      // slice, and only bin 4976 carries position liquidity.
      const binArrayCalls = calls.filter((call) => call.pubkey !== POSITION_ADDRESS);
      expect(binArrayCalls).toHaveLength(1);
      expect(binArrayCalls[0]?.pubkey).toBe(
        deriveBinArrayPda(new PublicKey(POOL_ADDRESS), 71).toBase58(),
      );
      expect(binArrayCalls[0]?.slice).toEqual({
        offset: BIN_ARRAY_BINS_OFFSET + 6 * BIN_SLOT_SIZE,
        length: BIN_SLOT_SIZE,
      });
      // Two-slice mark read in one JSON-RPC batch: shares head (1,192 B) +
      // tail range (8 B), never the 7,920 B full-position slice.
      const positionCalls = calls.filter((call) => call.pubkey === POSITION_ADDRESS);
      expect(positionCalls).toHaveLength(2);
      expect(positionCalls[0]?.slice).toEqual({
        offset: POSITION_SHARES_SLICE.offset,
        length: POSITION_SHARES_SLICE.length,
      });
      expect(positionCalls[1]?.slice).toEqual({
        offset: POSITION_TAIL_SLICE.offset,
        length: POSITION_TAIL_SLICE.length,
      });
    } finally {
      restore();
    }
  });

  it("fails closed to dlmm.getPosition on a short/anomalous position slice", async () => {
    const scenario = MARK_SCENARIOS[0]!;
    const fallback = await runMarkScenario(scenario, {
      serveSlices: true,
      headOverride: Buffer.alloc(40),
    });
    expect(fallback.value).toBeCloseTo(expectedMarkUsd(scenario), 6);
    expect(fallback.getPositionCalls).toBe(1);
  });

  it("drops a stale cached bin window (share > supply), retries fresh slices, and marks exactly", async () => {
    // Live HELP/SOL desync (2026-12-26): the ±20 bins-around memo was captured
    // before the deposit (1 unit of supply per bin) while the position account
    // then carried 1,489 liquidity shares in bin 5000 — share > supply is
    // impossible on-chain, and dividing by the stale supply inflated the mark
    // 1,489×. The slice path must reject the snapshot, drop the poisoned memo
    // and mark from fresh bin slices.
    const staleWindow: MarkScenario = {
      name: "stale cached supply",
      lowerBinId: 4995,
      upperBinId: 5005,
      shareForBin: (binId) => (binId === 5000 ? 1_489n : 0n),
      bins: () => ({ xAmount: 1_000_000_000n, yAmount: 1_000_000_000n, supply: 1n }),
    };
    const freshWindow: MarkScenario = {
      name: "fresh supply",
      lowerBinId: 4995,
      upperBinId: 5005,
      shareForBin: (binId) => (binId === 5000 ? 1_489n : 0n),
      // The position holds exactly 100% of bin 5000's real supply.
      bins: () => ({ xAmount: 1_489_000_000n, yAmount: 1_489_000_000n, supply: 1_489n }),
    };
    const fake = makeFakeDlmm({
      positionData: makePositionData({ totalXAmount: "1", totalYAmount: "1" }),
    });
    dlmmState.current = fake;
    const restoreStale = mockMarkFetch(staleWindow, { serveSlices: true });
    try {
      const out = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          // Warm the long-TTL ±20 bins-around memo with the stale reserves.
          const warm = yield* adapter.getBinArray(POOL_ADDRESS);
          // Swap the RPC fixture: the chain now reports the real bin supply.
          restoreStale();
          const restoreFresh = mockMarkFetch(freshWindow, { serveSlices: true });
          try {
            const mark = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
            // The poisoned memo was dropped: the next bin read re-fetches and
            // serves the fresh supply instead of the stale window.
            const after = yield* adapter.getBinArray(POOL_ADDRESS);
            return {
              warmSupply: warm.bins.find((bin) => bin.binId === 5000)?.liquiditySupply ?? null,
              mark,
              afterSupply: after.bins.find((bin) => bin.binId === 5000)?.liquiditySupply ?? null,
            };
          } finally {
            restoreFresh();
          }
        }),
      );
      expect(out.warmSupply).toBe(1n);
      expect(out.mark).toBeCloseTo(expectedMarkUsd(freshWindow), 6);
      expect(out.afterSupply).toBe(1_489n);
      expect(
        fake.getPosition,
        "the fresh-slice retry must recover without the SDK read",
      ).not.toHaveBeenCalled();
    } finally {
      restoreStale();
    }
  });

  it("bypassCache runs the sliced-mark path with fresh bins and fresh prices (no SDK fallback)", async () => {
    // Old chain/market state: cached ±20 bin window + cached $200 price.
    const sharesForBin = (binId: number) => BigInt((binId % 4) + 1) * 3n;
    const oldScenario: MarkScenario = {
      name: "old bins",
      lowerBinId: 4990,
      upperBinId: 5005,
      shareForBin: sharesForBin,
      bins: () => ({ xAmount: 1_000_000_000n, yAmount: 1_000_000_000n, supply: 100n }),
    };
    const freshScenario: MarkScenario = {
      name: "fresh bins",
      lowerBinId: 4990,
      upperBinId: 5005,
      shareForBin: sharesForBin,
      bins: () => ({ xAmount: 500_000_000n, yAmount: 500_000_000n, supply: 100n }),
    };
    const oldTotals = expectedMarkTotals(oldScenario);
    const fake = makeFakeDlmm({
      positionData: makePositionData({
        totalXAmount: oldTotals.totalX.toString(),
        totalYAmount: oldTotals.totalY.toString(),
      }),
    });
    dlmmState.current = fake;
    const prices = {
      [TOKEN_X.toBase58()]: 200,
      [TOKEN_Y.toBase58()]: 1,
    };
    const calls: RpcRequestRecord[] = [];
    const restoreOld = mockMarkFetch(oldScenario, { serveSlices: true, record: calls, prices });
    try {
      const out = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          // Warm the ±20-bin mark window and the 60 s mark/price caches.
          yield* adapter.getBinArray(POOL_ADDRESS);
          const initial = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
          // Swap the RPC fixture: bins and price both drop while cached bins
          // and the cached price still describe the old state.
          restoreOld();
          const restoreFresh = mockMarkFetch(freshScenario, {
            serveSlices: true,
            record: calls,
            prices,
          });
          try {
            prices[TOKEN_X.toBase58()] = 100;
            const cached = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
            calls.length = 0;
            const bypassed = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS, {
              bypassCache: true,
            });
            return { initial, cached, bypassed, calls: [...calls] };
          } finally {
            restoreFresh();
          }
        }),
      );
      const oldMark = expectedMarkUsd(oldScenario, 200, 1);
      const freshMark = expectedMarkUsd(freshScenario, 100, 1);
      expect(out.initial).toBeCloseTo(oldMark, 6);
      expect(out.cached).toBeCloseTo(oldMark, 6); // default still serves the 60 s cache
      expect(out.bypassed).toBeCloseTo(freshMark, 6); // fresh sliced bins × fresh price
      // Reusing the stale cached bin window with the fresh price would report this.
      expect(out.bypassed).not.toBeCloseTo(expectedMarkUsd(oldScenario, 100, 1), 6);
      expect(
        fake.getPosition,
        "sliced path must not fall back to the SDK read",
      ).not.toHaveBeenCalled();
      const positionCalls = out.calls.filter((call) => call.pubkey === POSITION_ADDRESS);
      expect(positionCalls).toHaveLength(2);
      const binArrayPda = deriveBinArrayPda(new PublicKey(POOL_ADDRESS), 71).toBase58();
      const binArrayCalls = out.calls.filter((call) => call.pubkey !== POSITION_ADDRESS);
      expect(binArrayCalls.length).toBeGreaterThan(0);
      expect(binArrayCalls.every((call) => call.pubkey === binArrayPda)).toBe(true);
    } finally {
      restoreOld();
    }
  });

  it("falls back to the full SDK read when fresh bin slices still disagree with the position", async () => {
    // A persistent desync (both the cached window and the fresh slices show a
    // supply smaller than the position share) must return null from the slice
    // path so getPositionValueUsd takes the full SDK read — never the inflated
    // share/supply quotient.
    const desync: MarkScenario = {
      name: "persistent desync",
      lowerBinId: 4995,
      upperBinId: 5005,
      shareForBin: (binId) => (binId === 5000 ? 1_489n : 0n),
      bins: () => ({ xAmount: 1_000_000_000n, yAmount: 1_000_000_000n, supply: 1n }),
    };
    const fake = makeFakeDlmm({ positionData: makePositionData() }); // 2 SOL + 300 USDC → $700
    dlmmState.current = fake;
    const calls: RpcRequestRecord[] = [];
    const restore = mockMarkFetch(desync, { serveSlices: true, record: calls });
    try {
      const mark = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getBinArray(POOL_ADDRESS);
          calls.length = 0;
          return yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(mark).toBeCloseTo(700, 5);
      expect(fake.getPosition).toHaveBeenCalledTimes(1);
      // The slice path retried once with fresh bin-array slices before giving up.
      expect(calls.some((call) => call.pubkey !== POSITION_ADDRESS)).toBe(true);
    } finally {
      restore();
    }
  });

  it("measures the RPC wire drop: two-slice batch vs the old 7920 B full-slice read", async () => {
    const scenario = MARK_SCENARIOS[0]!;
    const metered = meteredFetchWithSignal(new AbortController().signal);
    const oldFullSlice = Buffer.alloc(7920);
    encodeMarkShares(scenario).copy(oldFullSlice, 0);
    encodeMarkTail(scenario).copy(oldFullSlice, POSITION_LOWER_BIN_OFFSET);

    // BEFORE: the pre-BR29 single getAccountInfo requesting the full 7,920 B
    // position slice (same stub payload framing as the adapter test).
    setWireMeterEnabled(true);
    snapshotAndResetWireBytes();
    const restoreBefore = mockFetch(
      async () =>
        new Response(JSON.stringify(rpcAccountInfoBody(1, oldFullSlice)), { status: 200 }),
    );
    try {
      await metered("https://example.com/", {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [
            POSITION_ADDRESS,
            {
              encoding: "base64",
              dataSlice: { offset: 0, length: 7920 },
            },
          ],
        }),
      });
      await settleWireMeterResponses(5_000);
      const before = snapshotAndResetWireBytes().byHost["example.com"];
      expect(before).toBeDefined();

      // AFTER: production getPositionValueUsd with the cached ±20 bin window
      // prewarmed so only the position-mark read hits RPC.
      const totals = expectedMarkTotals(scenario);
      const fake = makeFakeDlmm({
        positionData: makePositionData({
          totalXAmount: totals.totalX.toString(),
          totalYAmount: totals.totalY.toString(),
        }),
      });
      dlmmState.current = fake;
      const restoreAfter = mockMarkFetch(scenario, { serveSlices: true });
      try {
        await runWithAdapter(
          Effect.gen(function* () {
            const adapter = yield* AdapterService;
            yield* adapter.getBinArray(POOL_ADDRESS);
            snapshotAndResetWireBytes();
            const mark = yield* readPositionValueUsd(adapter, POOL_ADDRESS, POSITION_ADDRESS);
            expect(mark).toBeCloseTo(expectedMarkUsd(scenario), 6);
            return mark;
          }),
        );
        await settleWireMeterResponses(5_000);
        const after = snapshotAndResetWireBytes().byHost["example.com"];
        expect(after).toBeDefined();
        if (after === undefined || before === undefined) return;
        // One physical HTTP request (a 2-item JSON-RPC batch) and far fewer
        // bytes: 7,920 B slice -> 1,192 B + 8 B slices.
        expect(after.calls).toBe(1);
        expect(after.decodedResponseBytes).toBeLessThan(before.decodedResponseBytes);
        const beforeTotal = before.requestWireBytes + before.responseWireBytes;
        const afterTotal = after.requestWireBytes + after.responseWireBytes;
        expect(afterTotal).toBeLessThan(beforeTotal);
        console.info("BR29 position-mark wire bytes", {
          beforeRequest: before.requestWireBytes,
          beforeResponse: before.responseWireBytes,
          beforeTotal,
          afterRequest: after.requestWireBytes,
          afterResponse: after.responseWireBytes,
          afterTotal,
          reductionPct: ((1 - afterTotal / beforeTotal) * 100).toFixed(1),
        });
      } finally {
        restoreAfter();
      }
    } finally {
      restoreBefore();
      setWireMeterEnabled(true);
      snapshotAndResetWireBytes();
    }
  });
});
