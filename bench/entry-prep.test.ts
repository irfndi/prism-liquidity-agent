import { describe, it, expect, vi, afterEach } from "vitest";
import { Effect, Layer } from "effect";
import {
  EntryPrepService,
  type PreparedSwap,
  type SwapQuote,
  type SwapRequest,
} from "../engine/services.js";
import {
  EntryPrepLive,
  computeRequiredAtomic,
  computeUsdcInputAtomic,
} from "../engine/entry-prep-service.js";
import {
  AdapterService,
  DbService,
  type AdapterApi,
  type DbApi,
  type JsonValue,
} from "../engine/services.js";
import { ConfigService } from "../engine/config-service.js";
import { defaultAppConfig, asOwner } from "./helpers.js";
type TokenBalanceMap = Record<string, bigint>;

import { SOL_MINT, USDC_MINT, SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS } from "../engine/constants.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { SwapQuoteError } from "../engine/errors.js";
import { bookedPrepCostUsd } from "../engine/program.js";

const TOKEN_X = SOL_MINT;
const TOKEN_Y = "FakeToken1111111111111111111111111111111111";
const POOL_ADDRESS = "TestPool111111111111111111111111111111111111";

function makeAdapter(mock: Partial<AdapterApi> = {}): AdapterApi {
  return {
    hasWallet: () => true,
    getWalletAddress: () => "mock-wallet",
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
    getPoolState: () =>
      Effect.succeed({
        address: POOL_ADDRESS,
        tokenX: TOKEN_X,
        tokenY: TOKEN_Y,
        tokenXSymbol: "SOL",
        tokenYSymbol: "FAKE",
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 60,
        activeBinId: 5000,
        binStep: 10,
        currentPrice: 150,
        timestamp: Date.now(),
      }),
    getBinArray: () => Effect.fail(new Error("not used")),
    getPositions: () => Effect.succeed([]),
    getAllWalletPositions: () => Effect.succeed([]),
    simulateRebalance: () =>
      Effect.succeed({
        estimatedFeesUsd: 0,
        estimatedCostUsd: 0,
        netBenefitUsd: 0,
        source: "pool-heuristic" as const,
      }),
    enterPosition: (
      _poolAddress: string,
      _lowerBinId: number,
      _upperBinId: number,
      positionSizeUsd: number,
    ) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: positionSizeUsd / 2,
        amountYUsd: positionSizeUsd / 2,
        entryOverheadUsd: 0,
      }),
    exitPosition: () => Effect.succeed({ txSignature: "mock-tx" }),
    rebalancePosition: () =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    claimFees: () =>
      Effect.succeed({
        txSignature: "mock-tx",
        feeX: 0,
        feeY: 0,
        platformFeeX: 0,
        platformFeeY: 0,
        netFeeX: 0,
        netFeeY: 0,
      }),
    claimRewards: () =>
      Effect.succeed({
        skipped: true,
        skipReason: "no pending rewards",
        txSignatures: [],
        rewards: [],
      }),
    discoverPools: () => Effect.succeed([]),
    reportFeeCollection: () => Effect.void,
    swapUSDCForSOL: () => Effect.void,
    getTokenBalance: (mint: string) => Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
    getTokenPrices: () => Effect.succeed({ [TOKEN_X]: 150, [TOKEN_Y]: 1 }),
    getTokenDecimals: () => Effect.succeed(9),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    quoteSwapUSDCForToken: () =>
      Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" }),
    swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
    ...mock,
  };
}

function buildLayer(
  adapterMock: Partial<AdapterApi> = {},
  autoSwapEntry = false,
  autonomousTokenMode: "off" | "shadow" | "canary" | "live" = "off",
  dbOverrides: Partial<DbApi> = {},
) {
  const adapter = makeAdapter(adapterMock);
  const adapterLayer = Layer.succeed(AdapterService, adapter);
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({ autoSwapEntry, autonomousTokenMode }),
  );
  const dbLayer = Layer.succeed(
    DbService,
    asOwner<DbApi>({
      listSettlementJobs: () => Effect.succeed([]),
      ...dbOverrides,
    }),
  );
  return Layer.provide(EntryPrepLive, Layer.merge(Layer.merge(adapterLayer, configLayer), dbLayer));
}

function makeQuote(request: SwapRequest): SwapQuote {
  return {
    request,
    outAmountAtomic: 1_000_000_000n,
    minimumOutAmountAtomic: 1_000_000_000n,
    priceImpactBps: 10,
    quotedAt: Date.now(),
    route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
    rawQuote: {},
  };
}

function makePrepared(quote: SwapQuote): PreparedSwap {
  return {
    quote,
    transactionBase64: Buffer.from(quote.request.outputMint).toString("base64"),
    transactionFormat: "versioned",
    preparedAt: Date.now(),
  };
}

describe("EntryPrepService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does nothing when balances are sufficient", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(mint === TOKEN_Y ? 500_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("skips swap when autoSwapEntry is false", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: () => Effect.succeed(0n),
        swapUSDCForToken: swapSpy,
      },
      false,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("does not fund or submit swaps in autonomous shadow mode", async () => {
    const quoteSpy = vi.fn((request: SwapRequest) => Effect.succeed(makeQuote(request)));
    const submitSpy = vi.fn(() => Effect.succeed("must-not-submit"));
    const layer = buildLayer(
      {
        quoteSwap: quoteSpy,
        prepareSwap: (quote) => Effect.succeed(makePrepared(quote)),
        simulateSwap: () => Effect.succeed({ successful: true, logs: [], unitsConsumed: null }),
        submitSwap: submitSpy,
      },
      false,
      "shadow",
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(quoteSpy).not.toHaveBeenCalled();
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("funds non-SOL pool legs from native SOL in autonomous mode", async () => {
    const otherToken = "OtherToken1111111111111111111111111111111";
    const balances: Record<string, bigint> = {};
    const quoteSpy = vi.fn((request: SwapRequest) => Effect.succeed(makeQuote(request)));
    const prepareSpy = vi.fn((quote: SwapQuote) => Effect.succeed(makePrepared(quote)));
    const simulateSpy = vi.fn(() =>
      Effect.succeed({ successful: true as const, logs: [], unitsConsumed: 1 }),
    );
    const submitSpy = vi.fn((prepared: PreparedSwap) => {
      balances[prepared.quote.request.outputMint] = 1_000_000_000n;
      return Effect.succeed(`sig-${prepared.quote.request.outputMint}`);
    });
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: otherToken,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(balances[mint] ?? 0n),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [TOKEN_Y]: 1, [otherToken]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: quoteSpy,
        prepareSwap: prepareSpy,
        simulateSwap: simulateSpy,
        submitSwap: submitSpy,
      },
      false,
      "live",
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(quoteSpy).toHaveBeenCalledTimes(2);
    expect(quoteSpy.mock.calls.every(([request]) => request.inputMint === SOL_MINT)).toBe(true);
    expect(prepareSpy).toHaveBeenCalledTimes(2);
    expect(simulateSpy).toHaveBeenCalledTimes(2);
    expect(submitSpy).toHaveBeenCalledTimes(2);
  });

  it("prices SOL-funded receipts (input/acquired USD + on-chain fee) for overhead booking", async () => {
    const otherToken = "OtherToken1111111111111111111111111111111";
    const balances: Record<string, bigint> = {};
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: otherToken,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(balances[mint] ?? 0n),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [TOKEN_Y]: 1, [otherToken]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: (request: SwapRequest) => Effect.succeed(makeQuote(request)),
        prepareSwap: (quote: SwapQuote) => Effect.succeed(makePrepared(quote)),
        simulateSwap: () =>
          Effect.succeed({ successful: true as const, logs: [], unitsConsumed: 1 }),
        submitSwap: (prepared: PreparedSwap) => {
          balances[prepared.quote.request.outputMint] = 1_000_000_000n;
          return Effect.succeed(`sig-${prepared.quote.request.outputMint}`);
        },
        // meta.fee evidence: 10,000 lamports × $150 SOL = $0.0015 per swap.
        getConfirmedSwapFee: () => Effect.succeed({ feeAtomic: 10_000n }),
      },
      false,
      "live",
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome?.status).toBe("complete");
    expect(outcome?.receipts).toHaveLength(2);
    for (const receipt of outcome?.receipts ?? []) {
      expect(receipt.inputMint).toBe(SOL_MINT);
      expect(receipt.inputUsd).not.toBeNull();
      // Acquired 1.0 token @ $1 (6 decimals → 1e9 atomic = 1000 units? the
      // fill is balance-delta 1e9 atomic at 6 decimals = 1000.0 units) —
      // just assert it priced positively and the fee converted.
      expect(receipt.acquiredUsd ?? 0).toBeGreaterThan(0);
      expect(receipt.feeUsd).toBeCloseTo(0.0015, 6);
    }
  });

  it("books the acquired fill for a Token-2022 output mint (CLAUDIA field numbers)", async () => {
    // Field evidence (2026-12-14): a SOL-funded prep for a Token-2022 mint
    // acquired 946.312333 tokens (wallet 2.754955 → 949.067288 @6dp) for
    // 0.217997203 SOL, but the receipt recorded acquired=0 because the
    // wallet delta reader missed Token-2022 accounts. The adapter-level
    // both-program read is covered in adapter-enter.test.ts; here the
    // balance-delta receipt math consumes that reader's holdings.
    const claudia = "ClaudiaToken20221111111111111111111111111111";
    const balances = new Map<string, bigint>([
      [claudia, 2_754_955n],
      [USDC_MINT, 32_470_076n],
    ]);
    const claudiaPrice = 0.034212617706;
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: claudia,
            tokenY: USDC_MINT,
            tokenXSymbol: "CLAUDIA",
            tokenYSymbol: "USDC",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(balances.get(mint) ?? 0n),
        getTokenPrices: () =>
          Effect.succeed({ [SOL_MINT]: 150, [claudia]: claudiaPrice, [USDC_MINT]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: (request: SwapRequest) => Effect.succeed(makeQuote(request)),
        prepareSwap: (quote: SwapQuote) => Effect.succeed(makePrepared(quote)),
        simulateSwap: () =>
          Effect.succeed({ successful: true as const, logs: [], unitsConsumed: 1 }),
        submitSwap: (prepared: PreparedSwap) => {
          balances.set(prepared.quote.request.outputMint, 949_067_288n);
          return Effect.succeed("5uYFQvMyPrepSig");
        },
        getConfirmedSwapFee: () => Effect.succeed({ feeAtomic: 10_000n }),
      },
      false,
      "live",
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 64.94015260323);
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome?.status).toBe("complete");
    expect(outcome?.receipts).toHaveLength(1);
    const receipt = outcome?.receipts[0];
    if (!receipt) throw new Error("expected exactly one prep receipt");
    expect(receipt.outputMint).toBe(claudia);
    expect(receipt.inputAmountAtomic).toBe(217_997_203n);
    expect(receipt.acquiredAmountAtomic).toBe(946_312_333n);
    expect(receipt.inputUsd).toBeCloseTo(0.217997203 * 150, 8);
    expect(receipt.acquiredUsd).toBeCloseTo(946.312333 * claudiaPrice, 8);
    expect(receipt.feeUsd).toBeCloseTo(0.0015, 8);
    // Slippage + fee book a positive, non-null prep cost (entry overhead
    // downstream must not poison to null for this entry shape).
    const prepCostUsd = bookedPrepCostUsd(outcome);
    expect(prepCostUsd).not.toBeNull();
    expect(prepCostUsd ?? 0).toBeCloseTo(0.217997203 * 150 - 946.312333 * claudiaPrice + 0.0015, 8);
  });

  it("prices USDC-phase receipts on a non-SOL pool (SOL always in price mints)", async () => {
    // Regression (#275 rescan B1): prepPriceMints omitted SOL_MINT in the
    // USDC-funded branch, so solPrice was 0 and EVERY receipt got
    // feeUsd=null → entryOverheadUsd=null → realized PnL permanently NULL
    // for plain-live entries on pools with no SOL leg.
    const otherToken = "OtherToken1111111111111111111111111111111";
    const balances: Record<string, bigint> = {};
    const priceMap = new Map<string, number>([
      [SOL_MINT, 150],
      [TOKEN_Y, 2],
      [otherToken, 3],
      // Depegged dynamic print: receipts must price USDC input at 0.998,
      // never an assumed $1 par.
      [USDC_MINT, 0.998],
    ]);
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: otherToken,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (balances[mint] ?? 0n)),
        // Strictly keyed by requested mints (like the real price service):
        // SOL is priced ONLY if prep asks for it.
        getTokenPrices: (mints: ReadonlyArray<string>) =>
          Effect.succeed(Object.fromEntries(mints.map((m) => [m, priceMap.get(m) ?? 1]))),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" }),
        swapUSDCForToken: (mint: string) => {
          balances[mint] = 10_000_000_000n;
          return Effect.succeed(`sig-${mint}`);
        },
        getConfirmedSwapFee: () => Effect.succeed({ feeAtomic: 10_000n }),
      },
      true,
    );

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(outcome?.status).toBe("complete");
    expect(outcome?.receipts).toHaveLength(2);
    for (const receipt of outcome?.receipts ?? []) {
      expect(receipt.inputMint).toBe(USDC_MINT);
      expect(receipt.feeUsd).not.toBeNull();
      expect(receipt.feeUsd ?? 0).toBeGreaterThan(0);
      expect(receipt.acquiredUsd ?? 0).toBeGreaterThan(0);
      // Input USD at the dynamic USDC print (0.998), not $1 par.
      expect(receipt.inputUsd).toBeCloseTo((Number(receipt.inputAmountAtomic) / 1e6) * 0.998, 8);
    }
  });

  it("prepares and simulates every SOL-funded route before submitting any transaction", async () => {
    const otherToken = "OtherToken1111111111111111111111111111111";
    const submitSpy = vi.fn(() => Effect.succeed("must-not-submit"));
    const quoteSpy = vi.fn((request: SwapRequest) =>
      request.outputMint === otherToken
        ? Effect.fail(new SwapQuoteError({ message: "invalid second route" }))
        : Effect.succeed(makeQuote(request)),
    );
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: otherToken,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: () => Effect.succeed(0n),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [TOKEN_Y]: 1, [otherToken]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: quoteSpy,
        prepareSwap: (quote) => Effect.succeed(makePrepared(quote)),
        simulateSwap: () => Effect.succeed({ successful: true, logs: [], unitsConsumed: null }),
        submitSwap: submitSpy,
      },
      false,
      "live",
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("reports the exact partial submission count when a SOL-funded route fails mid-operation", async () => {
    const otherToken = "OtherToken1111111111111111111111111111111";
    const balances: Record<string, bigint> = {};
    const submitSpy = vi.fn((prepared: PreparedSwap) => {
      if (prepared.quote.request.outputMint === otherToken) {
        return Effect.fail(new Error("second submission rejected"));
      }
      balances[prepared.quote.request.outputMint] = 1_000_000_000n;
      return Effect.succeed("first-sig");
    });
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: otherToken,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(balances[mint] ?? 0n),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [TOKEN_Y]: 1, [otherToken]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: (request) => Effect.succeed(makeQuote(request)),
        prepareSwap: (quote) => Effect.succeed(makePrepared(quote)),
        simulateSwap: () => Effect.succeed({ successful: true, logs: [], unitsConsumed: null }),
        submitSwap: submitSpy,
      },
      false,
      "live",
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/stopped after 1 of 2 submissions/);
    expect(submitSpy).toHaveBeenCalledTimes(2);
    expect(balances[TOKEN_Y]).toBe(1_000_000_000n);
    expect(balances[otherToken]).toBeUndefined();
  });

  it("swaps USDC for one missing leg when single-sided cannot cover the full size", async () => {
    // 4 SOL covers the $500 half but not the $1000 single-sided full size, so
    // the auto-swap path must still run.
    let solBalance = 4_000_000_000n;
    const tokenBalances: TokenBalanceMap = {};
    tokenBalances[TOKEN_Y] = 0n;
    const swapSpy = vi.fn((mint: string) => {
      if (mint === SOL_MINT) {
        solBalance = 10_000_000_000n;
      } else {
        tokenBalances[mint] = 10_000_000_000n;
      }
      return Effect.succeed("mock-swap-tx");
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(solBalance),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (tokenBalances[mint] ?? 0n)),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledTimes(1);
    expect(swapSpy).toHaveBeenCalledWith(TOKEN_Y, expect.any(BigInt), expect.anything());
  });

  it("prefers single-sided native deposit over auto-swap when the held leg covers the full size", async () => {
    // 10 SOL + 0 FAKE for a $1000 position: the SOL leg alone funds a
    // single-sided $1000 deposit, so no USDC swap may happen — the adapter's
    // enterPosition executes the native single-sided path instead.
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const quoteSpy = vi
      .fn()
      .mockReturnValue(
        Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" }),
      );
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: quoteSpy,
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(quoteSpy).not.toHaveBeenCalled();
    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("falls through to auto-swap when the held leg is a non-major meme token (AX-X)", async () => {
    // 1000 FAKE covers the full $1000 single-sided size and SOL is short its
    // half — the pre-guard behavior skipped the swap and deposited all-FAKE.
    // The funded leg is non-major (FAKE is not SOL/stablecoin-allowlisted),
    // so prep must fall through and top up the SOL leg via USDC instead.
    let solBalance = 1_000_000_000n; // 1 SOL < $500 half at $150
    const swapSpy = vi.fn((mint: string) => {
      if (mint === SOL_MINT) {
        solBalance = 10_000_000_000n;
      }
      return Effect.succeed("mock-swap-tx");
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(solBalance),
        getTokenBalance: (mint: string) =>
          Effect.succeed(
            mint === USDC_MINT
              ? 10_000_000_000n
              : mint === TOKEN_Y
                ? 1_000_000_000n // 1000 FAKE at 6dp
                : 0n,
          ),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledTimes(1);
    expect(swapSpy).toHaveBeenCalledWith(SOL_MINT, expect.any(BigInt), expect.anything());
  });

  it("single-sided precedence succeeds even when the missing leg is USDC itself", async () => {
    // SOL/USDC pool with 10 SOL and no USDC: the native single-sided SOL
    // deposit wins over the (impossible) USDC top-up — no swap, no error.
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_X,
            tokenY: USDC_MINT,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: () => Effect.succeed(0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_X]: 150, [USDC_MINT]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("reuses the preflighted quote when executing swaps", async () => {
    // 4 SOL: below the single-sided full-size threshold, so the swap path runs.
    let solBalance = 4_000_000_000n;
    const tokenBalances: TokenBalanceMap = {};
    tokenBalances[TOKEN_Y] = 0n;
    const quote = { routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" };
    const swapSpy = vi.fn((mint: string, _amount: bigint, quoteData?: JsonValue) => {
      if (mint === SOL_MINT) {
        solBalance = 10_000_000_000n;
      } else {
        tokenBalances[mint] = 10_000_000_000n;
      }
      expect(quoteData).toBe(quote);
      return Effect.succeed("mock-swap-tx");
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(solBalance),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (tokenBalances[mint] ?? 0n)),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () => Effect.succeed(quote),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledTimes(1);
  });

  it("swaps USDC for both missing legs", async () => {
    let solBalance = 0n;
    const tokenBalances: TokenBalanceMap = {};
    tokenBalances[TOKEN_Y] = 0n;
    const swapSpy = vi.fn((mint: string) => {
      if (mint === SOL_MINT) {
        solBalance = 10_000_000_000n;
      } else {
        tokenBalances[mint] = 10_000_000_000n;
      }
      return Effect.succeed("mock-swap-tx");
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(solBalance),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (tokenBalances[mint] ?? 0n)),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledTimes(2);
  });

  it("succeeds when swapped SOL exactly covers the buffered requirement", async () => {
    let solBalance = 0n;
    const tokenBalances: TokenBalanceMap = {};
    tokenBalances[TOKEN_Y] = 0n;
    const swapSpy = vi.fn((mint: string) => {
      if (mint === SOL_MINT) {
        // Exact buffered requirement for $500 of SOL at $150 plus the 50M
        // transaction buffer; prior code double-subtracted GAS_RESERVE_LAMPORTS
        // and rejected this valid case.
        solBalance = computeRequiredAtomic(500, 150, 9) + SOL_ENTRY_TRANSACTION_BUFFER_LAMPORTS;
      } else {
        tokenBalances[mint] = computeRequiredAtomic(500, 1, 6);
      }
      return Effect.succeed("mock-swap-tx");
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(solBalance),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (tokenBalances[mint] ?? 0n)),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledTimes(2);
  });

  it("fails when balance is still insufficient after swap", async () => {
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_BALANCE_AFTER_SWAP/);
  });

  it("reserves the SOL gas top-up in the USDC budget", async () => {
    const quoteSpy = vi
      .fn()
      .mockReturnValue(
        Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" }),
      );
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    // Wallet has exactly enough USDC for the two token swaps, but not the
    // additional 2 USDC gas top-up that executeLive performs before entry.
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: (mint: string) => Effect.succeed(mint === USDC_MINT ? 1_017_575_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: quoteSpy,
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);

    expect(quoteSpy).not.toHaveBeenCalled();
    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("does not reserve gas top-up when native SOL is already above the threshold", async () => {
    const OTHER_TOKEN = "OtherToken1111111111111111111111111111111";
    const tokenBalances: Record<string, bigint> = {};
    const swapSpy = vi.fn((mint: string) => {
      tokenBalances[mint] = 1_000_000_000n;
      return Effect.succeed("mock-swap-tx");
    });
    // Non-SOL pool with enough USDC for the two token swaps and no
    // gas top-up, because native SOL exceeds the 0.18 SOL entry reserve.
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: OTHER_TOKEN,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(200_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 1_015_000_000n : (tokenBalances[mint] ?? 0n)),
        getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [OTHER_TOKEN]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledTimes(2);
  });

  it("fails with SWAP_QUOTE_FAILED when Jupiter quote fails", async () => {
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.fail(
            new Error("quoteSwapUSDCForToken failed: Jupiter quote failed: 502", {
              cause: new SwapQuoteError({ message: "Jupiter quote failed: 502" }),
            }),
          ),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);
  });

  it("fails with SWAP_TRANSACTION_FAILED for non-quote swap failures", async () => {
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" }),
        swapUSDCForToken: () => Effect.fail(new Error("RPC timeout")),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_TRANSACTION_FAILED/);
  });

  it("preflights all quotes before executing any swap", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const quoteSpy = vi.fn((mint: string) => {
      if (mint === TOKEN_Y) {
        return Effect.fail(
          new Error("quoteSwapUSDCForToken failed: Jupiter quote returned no usable route", {
            cause: new SwapQuoteError({ message: "Jupiter quote returned no usable route" }),
          }),
        );
      }
      return Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "10000000000000" });
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: quoteSpy,
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);

    expect(quoteSpy).toHaveBeenCalledTimes(2);
    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with BALANCE_READ_FAILED when a balance read fails", async () => {
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => {
          if (mint === TOKEN_Y) return Effect.fail(new Error("RPC down"));
          if (mint === USDC_MINT) return Effect.succeed(10_000_000_000n);
          return Effect.succeed(0n);
        },
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: () => Effect.succeed("mock-swap-tx"),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/BALANCE_READ_FAILED/);
  });

  it("fails with PRICE_UNAVAILABLE when token prices are missing", async () => {
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: () => Effect.succeed(0n),
        getTokenPrices: () => Effect.succeed({}),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/PRICE_UNAVAILABLE/);
  });

  it("fails with INSUFFICIENT_USDC_BALANCE when wallet cannot cover swaps", async () => {
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(mint === USDC_MINT ? 100n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);
  });

  it("propagates getNativeSolBalance failure as BALANCE_READ_FAILED without swapping", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.fail(new Error("RPC down")),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/BALANCE_READ_FAILED/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with INSUFFICIENT_USDC_BALANCE when a pool leg is USDC and wallet lacks it", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_X,
            tokenY: USDC_MINT,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(mint === USDC_MINT ? 100n : 0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_X]: 150, [USDC_MINT]: 1 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("reserves pending settlement claims from the spendable balance (issue #201)", async () => {
    // Given a USDC pool leg and a wallet whose USDC is partially claimed by a
    // pending settlement job (an exit settlement about to sell it): the entry
    // must not spend the claimed funds — the field bug was an entry consuming
    // the exit settlement's USDC and stranding the exit ($41.91 expected,
    // $24.35 in wallet).
    const baseAdapter = {
      getPoolState: () =>
        Effect.succeed({
          address: POOL_ADDRESS,
          tokenX: TOKEN_Y,
          tokenY: USDC_MINT,
          tokenXSymbol: "FAKE",
          tokenYSymbol: "USDC",
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 60,
          activeBinId: 5000,
          binStep: 10,
          currentPrice: 1,
          timestamp: Date.now(),
        }),
      getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
      getTokenBalance: (mint: string) =>
        Effect.succeed(mint === USDC_MINT ? 600_000_000n : mint === TOKEN_Y ? 600_000_000n : 0n),
      getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [USDC_MINT]: 1 }),
      getTokenDecimals: () => Effect.succeed(6),
    };

    // Without a pending claim the $1,000 entry (half in each leg) is fully
    // fundable from the $600 USDC + $600 token balances.
    const noClaim = await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(buildLayer(baseAdapter, true))),
    );
    expect(noClaim).toBeUndefined();

    // With a pending USDC claim of $200, the spendable USDC drops below the
    // $500 leg requirement → INSUFFICIENT_USDC_BALANCE instead of silently
    // spending the exit settlement's funds.
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(
          Effect.provide(
            buildLayer(baseAdapter, true, "off", {
              listSettlementJobs: () =>
                Effect.succeed([
                  asOwner<SettlementJobRecord>({
                    tokenMint: USDC_MINT,
                    amountAtomic: "200000000",
                    status: "retryable",
                  }),
                ]),
            }),
          ),
        ),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);
  });

  it("reserves pending USDC claims when funding a token/token pool entry (issue #201)", async () => {
    // Neither pool leg is USDC — the funding swaps buy the missing leg with
    // wallet USDC. A pending USDC settlement claim must still be reserved,
    // or the entry would consume the exit settlement's funds (the P1 gap:
    // leg-only claims missed this path).
    const TOKEN_Z = "FakeToken2222222222222222222222222222222222";
    const tokenBalances: TokenBalanceMap = {};
    tokenBalances[TOKEN_Y] = 600_000_000n;
    const swapSpy = vi.fn((mint: string) => {
      // Simulate the swap landing so the post-swap balance reconciliation
      // passes in the no-claim scenario.
      tokenBalances[mint] = 10_000_000_000n;
      return Effect.succeed("mock-swap-tx");
    });
    const poolAdapter = {
      getPoolState: () =>
        Effect.succeed({
          address: POOL_ADDRESS,
          tokenX: TOKEN_Y,
          tokenY: TOKEN_Z,
          tokenXSymbol: "FAKE1",
          tokenYSymbol: "FAKE2",
          tvlUsd: 100_000,
          volume24hUsd: 30_000,
          fees24hUsd: 300,
          apr: 60,
          activeBinId: 5000,
          binStep: 10,
          currentPrice: 1,
          timestamp: Date.now(),
        }),
      getNativeSolBalance: () => Effect.succeed(1_000_000_000n),
      getTokenBalance: (mint: string) =>
        Effect.succeed(mint === USDC_MINT ? 800_000_000n : (tokenBalances[mint] ?? 0n)),
      getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [TOKEN_Z]: 1, [USDC_MINT]: 1 }),
      getTokenDecimals: () => Effect.succeed(6),
      swapUSDCForToken: swapSpy,
    };

    // Without a claim the missing FAKE2 leg is bought with wallet USDC.
    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(buildLayer(poolAdapter, true))),
    );
    expect(swapSpy).toHaveBeenCalledWith(TOKEN_Z, expect.any(BigInt), expect.anything());

    // With a pending USDC claim the entry cannot spend the exit's funds.
    // Fresh adapter: the no-claim scenario's swap mutated the token balances.
    const claimAdapter = {
      ...poolAdapter,
      getTokenBalance: (mint: string) =>
        Effect.succeed(mint === USDC_MINT ? 800_000_000n : mint === TOKEN_Y ? 600_000_000n : 0n),
    };
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(
          Effect.provide(
            buildLayer(claimAdapter, true, "off", {
              listSettlementJobs: () =>
                Effect.succeed([
                  asOwner<SettlementJobRecord>({
                    tokenMint: USDC_MINT,
                    amountAtomic: "400000000",
                    status: "retryable",
                  }),
                ]),
            }),
          ),
        ),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);
  });

  it("computes USDC input without precision loss for large amounts", () => {
    // 1 unit of a 9-decimal token at $1 with a 1% buffer -> 1.01 USDC atomic.
    expect(computeUsdcInputAtomic(1_000_000_000n, 9, 1)).toBe(1_010_000n);

    // Large amount that exceeds Number.MAX_SAFE_INTEGER; no precision loss.
    expect(computeUsdcInputAtomic(1_000_000_000_000_000_000_000n, 9, 1)).toBe(
      1_010_000_000_000_000_000n,
    );

    // Fractional case that requires ceiling.
    expect(computeUsdcInputAtomic(1n, 6, 1.234_567_89)).toBe(2n);
  });

  it("computes required token amounts without unsafe Number conversion", () => {
    // $0.000001 token with 9 decimals and a $100 position (halfUsd = 50).
    // The old Number path overflowed / was rejected by BN for this case.
    expect(computeRequiredAtomic(50, 0.000_001, 9)).toBe(50_000_000_000_000_000n);

    // Spot-check against the original formula for a normal-priced token.
    // $500 of SOL at $150 with 9 decimals -> floor(500/150 * 10^9) = 3_333_333_333.
    expect(computeRequiredAtomic(500, 150, 9)).toBe(3_333_333_333n);
  });

  it("returns zero for prices that round to zero at fixed-point scale", () => {
    // Sub-1e-12 prices round to 0n with FIXED_POINT_SCALE = 12, so the
    // required atomic amount cannot be computed safely.
    expect(computeRequiredAtomic(50, 1e-13, 9)).toBe(0n);
    expect(computeRequiredAtomic(50, 1e-15, 6)).toBe(0n);
  });

  it("fails without swapping when USDC pool leg leaves insufficient USDC for swaps", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: USDC_MINT,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "USDC",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: (mint: string) => Effect.succeed(mint === USDC_MINT ? 600_000_000n : 0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [USDC_MINT]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with PRICE_UNAVAILABLE when token price rounds to zero", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getTokenPrices: () => Effect.succeed({ [TOKEN_X]: 150, [TOKEN_Y]: 1e-13 }),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/PRICE_UNAVAILABLE/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with PRICE_UNAVAILABLE for infinite or negative token prices", async () => {
    const layer = buildLayer(
      {
        getTokenPrices: () =>
          Effect.succeed({ [TOKEN_X]: Number.POSITIVE_INFINITY, [TOKEN_Y]: -1 }),
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/PRICE_UNAVAILABLE/);
  });

  it("treats SOL below gas reserve as unavailable and swaps for it", async () => {
    let solBalance = 1_000_000n;
    // $600 of FAKE covers its $500 half but not the $1000 single-sided full
    // size, so the swap path runs for the SOL leg.
    const tokenBalances: TokenBalanceMap = {};
    tokenBalances[TOKEN_Y] = 600_000_000n;
    const swapSpy = vi.fn((mint: string) => {
      if (mint === SOL_MINT) {
        solBalance = 10_000_000_000n;
      } else {
        tokenBalances[mint] = 10_000_000_000n;
      }
      return Effect.succeed("mock-swap-tx");
    });
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(solBalance),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : (tokenBalances[mint] ?? 0n)),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).toHaveBeenCalledWith(SOL_MINT, expect.any(BigInt), expect.anything());
  });

  it("reads native SOL for the gas top-up decision even when the pool has no SOL leg", async () => {
    const OTHER_TOKEN = "OtherToken1111111111111111111111111111111";
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: OTHER_TOKEN,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(100_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === TOKEN_Y || mint === OTHER_TOKEN ? 10_000_000_000n : 0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [OTHER_TOKEN]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
      }).pipe(Effect.provide(layer)),
    );

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("reserves SOL transaction debits when computing the SOL deficit", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: (mint: string) => Effect.succeed(mint === USDC_MINT ? 1_013_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    // 1013 USDC is enough for the unbuffered SOL+FAKE swaps (~1010 USDC) but
    // not enough once the SOL transaction buffer is included (~1017 USDC).
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_USDC_BALANCE/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with SWAP_QUOTE_FAILED when quoted output cannot cover the deficit", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.succeed({ routePlan: [{ swapInfo: {} }], outAmount: "1000" }),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with SWAP_QUOTE_FAILED when guaranteed output is below the deficit", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.succeed({
            routePlan: [{ swapInfo: {} }],
            outAmount: "10000000000000",
            otherAmountThreshold: "1000",
          }),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with SWAP_QUOTE_FAILED when quote amount is non-numeric", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.succeed({
            routePlan: [{ swapInfo: {} }],
            outAmount: "not-a-number",
          }),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("fails with SWAP_QUOTE_FAILED when quote amount is negative", async () => {
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getNativeSolBalance: () => Effect.succeed(4_000_000_000n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === TOKEN_X ? 9 : 6),
        quoteSwapUSDCForToken: () =>
          Effect.succeed({
            routePlan: [{ swapInfo: {} }],
            outAmount: "-1000",
          }),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/SWAP_QUOTE_FAILED/);

    expect(swapSpy).not.toHaveBeenCalled();
  });

  it("swaps SOL into the X leg for an onlySide=x forced single-sided entry into a token never held", async () => {
    // Forced single-sided-X path (above-market sell band): pool.tokenX is a
    // brand-new memecoin the wallet has never held (0 balance), tokenY is
    // SOL. onlySide=x funds the full position size in X only.
    // $1000 at $0.0000429 with 6 decimals needs ~2.33e13 atomic units — the
    // quote's guaranteed output must clear that deficit.
    const SWAPPED_X_ATOMIC = 30_000_000_000_000n;
    const tokenBalances: TokenBalanceMap = {};
    const quoteSpy = vi.fn((request: SwapRequest) =>
      Effect.succeed({
        ...makeQuote(request),
        outAmountAtomic: SWAPPED_X_ATOMIC,
        minimumOutAmountAtomic: SWAPPED_X_ATOMIC,
      }),
    );
    const prepareSpy = vi.fn((quote: SwapQuote) => Effect.succeed(makePrepared(quote)));
    const simulateSpy = vi.fn(() =>
      Effect.succeed({ successful: true as const, logs: [], unitsConsumed: 1 }),
    );
    const submitSpy = vi.fn((prepared: PreparedSwap) => {
      // Mirrors every other SOL-funded test in this file: a submitted swap
      // must land in the wallet balance the subsequent reconciliation reads.
      tokenBalances[prepared.quote.request.outputMint] = SWAPPED_X_ATOMIC;
      return Effect.succeed("sig-x-leg");
    });
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y, // the brand-new memecoin
            tokenY: SOL_MINT,
            tokenXSymbol: "NEWCOIN",
            tokenYSymbol: "SOL",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 0.000_042_9,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n), // 10 SOL, plenty
        // Wallet has never held the new token until the swap lands.
        getTokenBalance: (mint: string) => Effect.succeed(tokenBalances[mint] ?? 0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 0.000_042_9, [SOL_MINT]: 150 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: quoteSpy,
        prepareSwap: prepareSpy,
        simulateSwap: simulateSpy,
        submitSwap: submitSpy,
      },
      false, // autoSwapEntry off — solFunded mode alone must still fund xOnly
      "live",
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000, { onlySide: "x" });
      }).pipe(Effect.provide(layer)),
    );

    expect(quoteSpy).toHaveBeenCalledTimes(1);
    const [request] = quoteSpy.mock.calls[0]!;
    expect(request.inputMint).toBe(SOL_MINT);
    expect(request.outputMint).toBe(TOKEN_Y);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(simulateSpy).toHaveBeenCalledTimes(1);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("swaps SOL into the Y (quote) leg for an onlySide=y below-market dip entry", async () => {
    // Below-market dip bands deposit quote Y. For a USDC-quoted pool the
    // wallet holds 0 USDC: onlySide=y must fund the FULL size in USDC via
    // one SOL->USDC swap (never acquire the memecoin X leg).
    const USDC_LOCAL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const SWAPPED_Y_ATOMIC = 1_010_000_000n; // 1000 USDC + 1% entry buffer (6 decimals)
    const tokenBalances: TokenBalanceMap = {};
    const quoteSpy = vi.fn((request: SwapRequest) =>
      Effect.succeed({
        ...makeQuote(request),
        outAmountAtomic: SWAPPED_Y_ATOMIC,
        minimumOutAmountAtomic: SWAPPED_Y_ATOMIC,
      }),
    );
    const prepareSpy = vi.fn((quote: SwapQuote) => Effect.succeed(makePrepared(quote)));
    const simulateSpy = vi.fn(() =>
      Effect.succeed({ successful: true as const, logs: [], unitsConsumed: 1 }),
    );
    const submitSpy = vi.fn((prepared: PreparedSwap) => {
      tokenBalances[prepared.quote.request.outputMint] = SWAPPED_Y_ATOMIC;
      return Effect.succeed("sig-y-leg");
    });
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y, // memecoin, must NOT be touched
            tokenY: USDC_LOCAL,
            tokenXSymbol: "NEWCOIN",
            tokenYSymbol: "USDC",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(10_000_000_000n),
        getTokenBalance: (mint: string) => Effect.succeed(tokenBalances[mint] ?? 0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [USDC_LOCAL]: 1, [SOL_MINT]: 150 }),
        getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
        quoteSwap: quoteSpy,
        prepareSwap: prepareSpy,
        simulateSwap: simulateSpy,
        submitSwap: submitSpy,
      },
      false,
      "live",
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const prep = yield* EntryPrepService;
        return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000, { onlySide: "y" });
      }).pipe(Effect.provide(layer)),
    );

    expect(quoteSpy).toHaveBeenCalledTimes(1);
    const [request] = quoteSpy.mock.calls[0]!;
    expect(request.inputMint).toBe(SOL_MINT);
    expect(request.outputMint).toBe(USDC_LOCAL);
    expect(prepareSpy).toHaveBeenCalledTimes(1);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("fails when native SOL drops below the live entry gate after swaps", async () => {
    const OTHER_TOKEN = "OtherToken1111111111111111111111111111111";
    const swapSpy = vi.fn().mockReturnValue(Effect.succeed("mock-swap-tx"));
    const layer = buildLayer(
      {
        getPoolState: () =>
          Effect.succeed({
            address: POOL_ADDRESS,
            tokenX: TOKEN_Y,
            tokenY: OTHER_TOKEN,
            tokenXSymbol: "FAKE",
            tokenYSymbol: "OTHER",
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: 300,
            apr: 60,
            activeBinId: 5000,
            binStep: 10,
            currentPrice: 1,
            timestamp: Date.now(),
          }),
        getNativeSolBalance: () => Effect.succeed(0n),
        getTokenBalance: (mint: string) =>
          Effect.succeed(mint === USDC_MINT ? 10_000_000_000n : 0n),
        getTokenPrices: () => Effect.succeed({ [TOKEN_Y]: 1, [OTHER_TOKEN]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        swapUSDCForToken: swapSpy,
      },
      true,
    );

    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const prep = yield* EntryPrepService;
          return yield* prep.prepareEntryTokens(POOL_ADDRESS, 1_000);
        }).pipe(Effect.provide(layer)),
      ),
    ).rejects.toThrow(/INSUFFICIENT_BALANCE_AFTER_SWAP/);

    expect(swapSpy).toHaveBeenCalledTimes(2);
  });
});
