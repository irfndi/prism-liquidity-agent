import { describe, it, expect, vi, afterEach } from "vitest";
import type { PositionData, RebalanceWithDeposit, RebalanceWithWithdraw } from "@meteora-ag/dlmm";
import DLMM, { MAX_ACTIVE_BIN_SLIPPAGE } from "@meteora-ag/dlmm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import {
  buildLiquidityStrategyParameters,
  getLiquidityStrategyParameterBuilder,
  StrategyType,
} from "@meteora-ag/dlmm";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import {
  makeAdapterLive,
  wrapSdkRebalancePosition,
  type DlmmCreate,
} from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";

// ─── Mocked Meteora DLMM SDK ─────────────────────────────────────────────────
// The adapter must drive the SDK's atomic rebalance path
// (simulateRebalancePosition → rebalancePosition) and must never fall back to
// removeLiquidity + initializePositionAndAddLiquidityByStrategy.

const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const POSITION_ADDRESS = Keypair.generate().publicKey.toBase58();
const TOKEN_X = new PublicKey("So11111111111111111111111111111111111111112");
const TOKEN_Y = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 10;
// SDK rent quote constants (SOL) mirrored from @meteora-ag/dlmm internals:
// BIN_ARRAY_FEE = 0.07143744, BIN_ARRAY_BITMAP_FEE = 0.01180416.
const BIN_ARRAY_FEE_SOL = 0.07143744;
const BITMAP_FEE_SOL = 0.01180416;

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
    feeX: new BN(1_000_000_000), // 1 SOL claimable
    feeY: new BN(50_000_000), // 50 USDC claimable
    totalXAmountExcludeTransferFee: new BN(2_000_000_000),
    totalYAmountExcludeTransferFee: new BN(300_000_000),
    feeXExcludeTransferFee: new BN(1_000_000_000),
    feeYExcludeTransferFee: new BN(50_000_000),
    rewardOne: new BN(0),
    rewardTwo: new BN(0),
    rewardOneExcludeTransferFee: new BN(0),
    rewardTwoExcludeTransferFee: new BN(0),
    lastUpdatedAt: 0,
    ...overrides,
  };
}

function makeIx(): TransactionInstruction {
  return new TransactionInstruction({
    keys: [],
    programId: new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"),
    data: Buffer.from([1]),
  });
}

const FORBIDDEN_CLOSE_REOPEN = {
  removeLiquidity: vi.fn(async () => {
    throw new Error("removeLiquidity must not be called — atomic rebalance only");
  }),
  initializePositionAndAddLiquidityByStrategy: vi.fn(async () => {
    throw new Error(
      "initializePositionAndAddLiquidityByStrategy must not be called — atomic rebalance only",
    );
  }),
};

function makeFakeDlmm(opts: {
  positionData: FakePositionData;
  // Amounts the post-rebalance fill-proof read observes (2nd+ getPosition
  // call). Defaults to the pre-rebalance amounts — a range move keeps the
  // same totals, but a funded entry/rebalance lands the grown amounts.
  postPositionData?: FakePositionData;
  binArrayCount?: number;
  bitmapExtensionCost?: number;
  simulateError?: Error;
  rebalanceError?: Error;
}) {
  const binArrayCount = opts.binArrayCount ?? 2;
  const simulation = {
    rebalancePosition: { address: new PublicKey(POSITION_ADDRESS) },
    simulationResult: { actualAmountXDeposited: new BN(0) },
    binArrayCost: binArrayCount * BIN_ARRAY_FEE_SOL,
    binArrayCount,
    binArrayExistence: new Set<string>(),
    bitmapExtensionCost: opts.bitmapExtensionCost ?? BITMAP_FEE_SOL,
  };
  let getPositionCalls = 0;
  return {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: ACTIVE_BIN_ID,
      binStep: BIN_STEP,
      tokenXMint: TOKEN_X,
      tokenYMint: TOKEN_Y,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: TOKEN_X, mint: { decimals: 9 } },
    tokenY: { publicKey: TOKEN_Y, mint: { decimals: 6 } },
    refetchStates: vi.fn(async () => {}),
    closePositionIfEmpty: vi.fn(async () => null),
    getPosition: vi.fn(async (pubkey: PublicKey) => {
      getPositionCalls += 1;
      const positionData =
        getPositionCalls > 1 && opts.postPositionData ? opts.postPositionData : opts.positionData;
      return { publicKey: pubkey, positionData };
    }),
    simulateRebalancePosition: opts.simulateError
      ? vi.fn(
          async (
            _positionAddress: PublicKey,
            _positionData: PositionData,
            _shouldClaimFee: boolean,
            _shouldClaimReward: boolean,
            _deposits: Array<RebalanceWithDeposit>,
            _withdraws: Array<RebalanceWithWithdraw>,
          ) => {
            throw opts.simulateError;
          },
        )
      : vi.fn(
          async (
            _positionAddress: PublicKey,
            _positionData: PositionData,
            _shouldClaimFee: boolean,
            _shouldClaimReward: boolean,
            _deposits: Array<RebalanceWithDeposit>,
            _withdraws: Array<RebalanceWithWithdraw>,
          ) => simulation,
        ),
    rebalancePosition: opts.rebalanceError
      ? vi.fn(async () => {
          throw opts.rebalanceError;
        })
      : vi.fn(async () => ({
          initBinArrayInstructions: [makeIx()],
          rebalancePositionInstruction: [makeIx(), makeIx()],
        })),
    ...FORBIDDEN_CLOSE_REOPEN,
  };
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

// ─── Adapter layer wiring (mirrors bench/adapter-swap.test.ts) ──────────────

const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);

function makeAdapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
  createDlmm: DlmmCreate = createFakeDlmm,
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
    makeAdapterLive(createDlmm),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

async function runWithAdapter<A, E>(effect: Effect.Effect<A, E, AdapterService>): Promise<A> {
  return Effect.runPromise(
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    Effect.provide(effect, makeAdapterLayer()) as Effect.Effect<A, E, never>,
  );
}

/** Mock the blockhash/send/confirm surface and capture every sent transaction. */
function mockRpcSendPipeline(): Transaction[] {
  const sent: Transaction[] = [];
  vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
    blockhash: bs58.encode(new Uint8Array(32).fill(7)),
    lastValidBlockHeight: 1_000_000,
  });
  let n = 0;
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation((raw) => {
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    sent.push(Transaction.from(Buffer.from(raw as Uint8Array)));
    n += 1;
    return Promise.resolve(`mock-sig-${n}`);
  });
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
    context: { slot: 1 },
    value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
  });
  return sent;
}

function mockTokenPrices(): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
    const u = String(url as unknown);
    if (u.includes("api.jup.ag/price/v3")) {
      return new Response(
        JSON.stringify({
          [TOKEN_X.toBase58()]: { usdPrice: 150 },
          [TOKEN_Y.toBase58()]: { usdPrice: 1 },
        }),
        { status: 200 },
      );
    }
    return new Response("unexpected", { status: 500 });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  dlmmState.current = null;
});

// ─── Atomic rebalance execution ──────────────────────────────────────────────

describe("adapter.rebalancePosition (atomic via SDK rebalancePosition)", () => {
  it("preserves the position pubkey and never closes+reopens the position", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    const sent = mockRpcSendPipeline();

    const result = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
      }),
    );

    // Identity preserved — the same position account, not a new keypair.
    expect(result.positionPubKey).toBe(POSITION_ADDRESS);
    // Close+reopen building blocks must never run.
    expect(fake.removeLiquidity).not.toHaveBeenCalled();
    expect(fake.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    // Simulation first, then instruction building.
    expect(fake.simulateRebalancePosition).toHaveBeenCalledTimes(1);
    expect(fake.rebalancePosition).toHaveBeenCalledTimes(1);
    // Fees/rewards are claimed by the engine's own claim path — the atomic
    // instruction must not double-claim them.
    const simArgs = fake.simulateRebalancePosition.mock.calls[0]!;
    expect(simArgs[0].toBase58()).toBe(POSITION_ADDRESS);
    expect(simArgs[2]).toBe(false); // shouldClaimFee
    expect(simArgs[3]).toBe(false); // shouldClaimReward
    // Init-bin-array tx is sent and confirmed before the rebalance tx.
    expect(sent).toHaveLength(2);
    expect(sent[0]!.instructions).toHaveLength(1);
    expect(sent[1]!.instructions).toHaveLength(2);
    expect(result.txSignatures).toEqual(["mock-sig-1", "mock-sig-2"]);
  });

  it("sends a single transaction when no bin arrays need initialization", async () => {
    dlmmState.current = makeFakeDlmm({ positionData: makePositionData(), binArrayCount: 0 });
    const noInitFake = dlmmState.current;
    noInitFake.rebalancePosition = vi.fn(async () => ({
      initBinArrayInstructions: [],
      rebalancePositionInstruction: [makeIx(), makeIx()],
    }));
    const sent = mockRpcSendPipeline();

    const result = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
      }),
    );

    expect(sent).toHaveLength(1);
    expect(result.positionPubKey).toBe(POSITION_ADDRESS);
    expect(result.txSignatures).toEqual(["mock-sig-1"]);
  });

  it("sizes the rebalance from the position's on-chain liquidity, not paper config", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    mockRpcSendPipeline();

    await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
      }),
    );

    const simArgs = fake.simulateRebalancePosition.mock.calls[0]!;
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const deposits = simArgs[4] as Array<Record<string, BN>>;
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const withdraws = simArgs[5] as Array<{ minBinId: BN; maxBinId: BN; bps: BN }>;

    // Withdraws 100% of the position's current range — the full on-chain
    // liquidity is reshaped, never a paperPortfolioUsd-derived amount.
    expect(withdraws).toHaveLength(1);
    expect(withdraws[0]!.minBinId.toNumber()).toBe(4960);
    expect(withdraws[0]!.maxBinId.toNumber()).toBe(4980);
    expect(withdraws[0]!.bps.toNumber()).toBe(10_000);

    // Deposit strategy params are derived from the position's real token
    // amounts around the fresh active bin.
    const expected = buildLiquidityStrategyParameters(
      new BN(positionData.totalXAmount),
      new BN(positionData.totalYAmount),
      new BN(4990 - ACTIVE_BIN_ID),
      new BN(5030 - ACTIVE_BIN_ID),
      new BN(BIN_STEP),
      false,
      new BN(ACTIVE_BIN_ID),
      getLiquidityStrategyParameterBuilder(StrategyType.Spot),
    );
    expect(deposits).toHaveLength(1);
    expect(deposits[0]!.minDeltaId.toNumber()).toBe(4990 - ACTIVE_BIN_ID);
    expect(deposits[0]!.maxDeltaId.toNumber()).toBe(5030 - ACTIVE_BIN_ID);
    expect(deposits[0]!.x0.toString()).toBe(expected.x0.toString());
    expect(deposits[0]!.y0.toString()).toBe(expected.y0.toString());
    expect(deposits[0]!.deltaX.toString()).toBe(expected.deltaX.toString());
    expect(deposits[0]!.deltaY.toString()).toBe(expected.deltaY.toString());
  });

  it("adds explicit top-up amounts to the reshaped liquidity (auto-compound)", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({
      positionData,
      // The fill-proof read observes the grown amounts (pre + topUp).
      postPositionData: makePositionData({
        totalXAmount: "3000000000",
        totalYAmount: "350000000",
        totalXAmountExcludeTransferFee: new BN(3_000_000_000),
        totalYAmountExcludeTransferFee: new BN(350_000_000),
      }),
    });
    dlmmState.current = fake;
    mockRpcSendPipeline();

    await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4960, 4980, {
          amountXAtomic: 1_000_000_000n,
          amountYAtomic: 50_000_000n,
        });
      }),
    );

    const simArgs = fake.simulateRebalancePosition.mock.calls[0]!;
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const deposits = simArgs[4] as Array<Record<string, BN>>;
    const expected = buildLiquidityStrategyParameters(
      new BN(positionData.totalXAmount).add(new BN(1_000_000_000)),
      new BN(positionData.totalYAmount).add(new BN(50_000_000)),
      new BN(4960 - ACTIVE_BIN_ID),
      new BN(4980 - ACTIVE_BIN_ID),
      new BN(BIN_STEP),
      false,
      new BN(ACTIVE_BIN_ID),
      getLiquidityStrategyParameterBuilder(StrategyType.Spot),
    );
    expect(deposits[0]!.x0.toString()).toBe(expected.x0.toString());
    expect(deposits[0]!.y0.toString()).toBe(expected.y0.toString());
    expect(deposits[0]!.deltaX.toString()).toBe(expected.deltaX.toString());
    expect(deposits[0]!.deltaY.toString()).toBe(expected.deltaY.toString());
  });

  // ─── Post-rebalance fill proof (zero-fill / missing topUp guard) ──────────

  it("reaps and fails a rebalance that landed 0/0, returning no state change", async () => {
    const fake = makeFakeDlmm({
      positionData: makePositionData(),
      postPositionData: makePositionData({
        totalXAmount: "0",
        totalYAmount: "0",
        totalXAmountExcludeTransferFee: new BN(0),
        totalYAmountExcludeTransferFee: new BN(0),
      }),
    });
    dlmmState.current = fake;
    mockRpcSendPipeline();

    const err = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter
          .rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
          .pipe(Effect.flip);
      }),
    );

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain("zero-fill rebalance reaped");
    // 1 pre-rebalance read + 6 spaced proven-zero post reads; empty position reaped.
    expect(fake.getPosition).toHaveBeenCalledTimes(7);
    expect(fake.closePositionIfEmpty).toHaveBeenCalledTimes(1);
  });

  it("fails when a topUp left both amounts exactly unchanged (topUp never landed)", async () => {
    // No postPositionData: the fill-proof read still shows the pre amounts.
    const fake = makeFakeDlmm({ positionData: makePositionData() });
    dlmmState.current = fake;
    mockRpcSendPipeline();

    const err = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter
          .rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030, {
            amountXAtomic: 1_000_000_000n,
            amountYAtomic: 50_000_000n,
          })
          .pipe(Effect.flip);
      }),
    );

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain("top-up did not land");
    // The position still holds its pre-rebalance funds — never reaped.
    expect(fake.closePositionIfEmpty).not.toHaveBeenCalled();
  });

  it("succeeds when amounts grow by the topUp, preserving pubkey continuity", async () => {
    const fake = makeFakeDlmm({
      positionData: makePositionData(),
      postPositionData: makePositionData({
        totalXAmount: "3000000000",
        totalYAmount: "350000000",
        totalXAmountExcludeTransferFee: new BN(3_000_000_000),
        totalYAmountExcludeTransferFee: new BN(350_000_000),
      }),
    });
    dlmmState.current = fake;
    mockRpcSendPipeline();

    const result = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030, {
          amountXAtomic: 1_000_000_000n,
          amountYAtomic: 50_000_000n,
        });
      }),
    );

    expect(result.positionPubKey).toBe(POSITION_ADDRESS);
    expect(result.txSignatures).toEqual(["mock-sig-1", "mock-sig-2"]);
    expect(fake.closePositionIfEmpty).not.toHaveBeenCalled();
  });

  it("fails without sending any transaction when the SDK simulation throws", async () => {
    const fake = makeFakeDlmm({
      positionData: makePositionData(),
      simulateError: new Error("simulation reverted"),
    });
    dlmmState.current = fake;
    const sent = mockRpcSendPipeline();

    const err = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter
          .rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
          .pipe(Effect.flip);
      }),
    );

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain("simulation reverted");
    expect(sent).toHaveLength(0);
    expect(fake.rebalancePosition).not.toHaveBeenCalled();
  });

  it("fails without sending any transaction when instruction building throws", async () => {
    const fake = makeFakeDlmm({
      positionData: makePositionData(),
      rebalanceError: new Error("account fetch failed"),
    });
    dlmmState.current = fake;
    const sent = mockRpcSendPipeline();

    const err = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter
          .rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
          .pipe(Effect.flip);
      }),
    );

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain("account fetch failed");
    expect(sent).toHaveLength(0);
  });

  it("fails closed when no wallet is configured", async () => {
    dlmmState.current = makeFakeDlmm({ positionData: makePositionData() });
    const configLayer = Layer.succeed(
      ConfigService,
      defaultAppConfig({
        walletPrivateKey: "",
        solanaRpcUrl: "https://example.com",
        sqliteDbPath: ":memory:",
        autoUpdate: false,
        paperTrading: false,
      }),
    );
    const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const layer = Layer.provide(
      makeAdapterLive(createFakeDlmm),
      Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
    ) as Layer.Layer<AdapterService, never, never>;

    const err = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter
            .rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
            .pipe(Effect.flip);
        }),
        layer,
      ),
    );

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain("No wallet");
  });
});

// ─── SDK rebalance wrapper (production wiring via wrapSdkRebalancePosition) ──
// Every test above injects `createFakeDlmm`, bypassing the wrapper the
// DEFAULT factory in makeAdapterLive applies around the real
// dlmm.rebalancePosition (wrapSdkRebalancePosition). These tests apply that
// same wrapper to the fake client — mirroring the production factory one
// line for one — so the wrapper itself is under test. It previously called
// client.rebalancePosition AFTER Object.assign had replaced that property
// with the wrapper, recursing until "Maximum call stack size exceeded" on
// 100% of live rebalances while every injected-fake test stayed green.

/** A simulation fixture built like the real SDK RebalancePositionResponse. */
function makeSdkRebalanceSimulation(positionData: FakePositionData) {
  return {
    rebalancePosition: {
      address: new PublicKey(POSITION_ADDRESS),
      lowerBinId: new BN(positionData.lowerBinId),
      upperBinId: new BN(positionData.upperBinId),
      lbPair: { activeId: ACTIVE_BIN_ID, binStep: BIN_STEP },
      owner: walletKeypair.publicKey,
      shouldClaimFee: false,
      shouldClaimReward: false,
      rebalancePositionBinData: [
        {
          binId: positionData.lowerBinId,
          price: "1",
          pricePerToken: "1",
          amountX: new BN(positionData.totalXAmount),
          amountY: new BN(positionData.totalYAmount),
          claimableRewardAmount: [new BN(0), new BN(0)],
          claimableFeeXAmount: new BN(0),
          claimableFeeYAmount: new BN(0),
        },
      ],
      activeBin: null,
      currentTimestamp: new BN(0),
    },
    simulationResult: {
      amountXDeposited: new BN(positionData.totalXAmount),
      amountYDeposited: new BN(positionData.totalYAmount),
      actualAmountXDeposited: new BN(positionData.totalXAmount),
      actualAmountYDeposited: new BN(positionData.totalYAmount),
      actualAmountXWithdrawn: new BN(0),
      actualAmountYWithdrawn: new BN(0),
      rewardAmountsClaimed: [new BN(0), new BN(0)],
      depositParams: [
        {
          minDeltaId: 4990 - ACTIVE_BIN_ID,
          maxDeltaId: 5030 - ACTIVE_BIN_ID,
          x0: new BN(0),
          y0: new BN(0),
          deltaX: new BN(0),
          deltaY: new BN(0),
          bitFlag: 0,
          padding: Array(16).fill(0),
          favorXInActiveId: false,
        },
      ],
      withdrawParams: [
        {
          minBinId: positionData.lowerBinId,
          maxBinId: positionData.upperBinId,
          bps: 10_000,
          padding: Array(16).fill(0),
        },
      ],
      rentalCostLamports: new BN(0),
    },
    binArrayCost: 2 * BIN_ARRAY_FEE_SOL,
    binArrayCount: 2,
    binArrayExistence: new Set<string>(),
    bitmapExtensionCost: BITMAP_FEE_SOL,
  };
}

describe("adapter.rebalancePosition through wrapSdkRebalancePosition", () => {
  it("delegates to the SDK rebalancePosition exactly once (no wrapper self-recursion)", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    const simulation = makeSdkRebalanceSimulation(positionData);
    fake.simulateRebalancePosition = vi.fn(async () => simulation);

    let sdkArgs: Parameters<InstanceType<typeof DLMM>["rebalancePosition"]> | null = null;
    // Hold the spy itself: the wrapper replaces client.rebalancePosition
    // with its wrapper, so asserting on fake.rebalancePosition afterwards
    // would inspect the wrapper, not the SDK method.
    const sdkRebalancePosition = vi.fn(async function (
      this: typeof fake,
      sim: Parameters<InstanceType<typeof DLMM>["rebalancePosition"]>[0],
      maxActiveBinSlippage: BN,
      rentPayer?: PublicKey,
      slippage?: number,
    ) {
      sdkArgs = [sim, maxActiveBinSlippage, rentPayer, slippage];
      return {
        initBinArrayInstructions: [makeIx()],
        rebalancePositionInstruction: [makeIx(), makeIx()],
      };
    });
    Object.assign(fake, { rebalancePosition: sdkRebalancePosition });
    // Mirrors the production default factory: wrapSdkRebalancePosition(client).
    const wrappedFactory: DlmmCreate = async () => wrapSdkRebalancePosition(fake);
    const sent = mockRpcSendPipeline();

    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
        }),
        makeAdapterLayer({}, wrappedFactory),
      ),
    );

    // The wrapper validated the simulation, then called the ORIGINAL SDK
    // method once — bound to the client, with the simulation passed through
    // by identity and the adapter's slippage/rent-payer arguments intact.
    expect(sdkRebalancePosition).toHaveBeenCalledTimes(1);
    expect(sdkRebalancePosition.mock.instances[0]).toBe(fake);
    expect(sdkArgs).not.toBeNull();
    const args = sdkArgs!;
    expect(args[0]).toBe(simulation);
    expect(args[1].toNumber()).toBe(MAX_ACTIVE_BIN_SLIPPAGE);
    expect(args[2]?.toBase58()).toBe(walletKeypair.publicKey.toBase58());
    expect(args[3]).toBe(10);
    // The SDK-built instructions are what actually get sent.
    expect(sent).toHaveLength(2);
    expect(result.positionPubKey).toBe(POSITION_ADDRESS);
    expect(result.txSignatures).toEqual(["mock-sig-1", "mock-sig-2"]);
  });

  it("rejects a simulation missing the SDK response shape without calling the SDK rebalance", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    const sdkRebalancePosition = fake.rebalancePosition;
    // Degenerate simulation: neither rebalancePosition nor simulationResult.
    Object.assign(fake, { simulateRebalancePosition: vi.fn(async () => ({})) });
    const wrappedFactory: DlmmCreate = async () => wrapSdkRebalancePosition(fake);
    mockRpcSendPipeline();

    const err = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter
            .rebalancePosition(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
            .pipe(Effect.flip);
        }),
        makeAdapterLayer({}, wrappedFactory),
      ),
    );

    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain(
      "Invalid SDK rebalance simulation response",
    );
    expect(sdkRebalancePosition).not.toHaveBeenCalled();
  });
});

// ─── Rebalance simulation (feeds the gas-aware gate) ─────────────────────────

describe("adapter.simulateRebalance (SDK simulation of the real position)", () => {
  it("reports real claimable fees and quoted bin-array rent, not fabricated constants", async () => {
    const positionData = makePositionData();
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices();

    try {
      const sim = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.simulateRebalance(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030);
        }),
      );

      expect(sim.source).toBe("sdk-simulation");
      // Real claimable fees: 1 SOL × $150 + 50 USDC × $1. These are PENDING
      // fee telemetry — never the rebalance benefit.
      expect(sim.estimatedFeesUsd).toBeCloseTo(200, 6);
      // Quoted rent: (2 bin arrays + bitmap extension) × $150/SOL.
      const expectedRentSol = 2 * BIN_ARRAY_FEE_SOL + BITMAP_FEE_SOL;
      expect(sim.estimatedCostUsd).toBeCloseTo(expectedRentSol * 150, 6);
      // Without forward context there is no forward capture, so pending fees
      // cannot manufacture a positive benefit: net = −rent.
      expect(sim.forwardFeesUsd).toBeUndefined();
      expect(sim.netBenefitUsd).toBeCloseTo(-expectedRentSol * 150, 6);
    } finally {
      restore();
    }
  });

  it("targets the requested range via full-withdraw + redeposit simulation", async () => {
    const positionData = makePositionData();
    const fake = makeFakeDlmm({ positionData });
    dlmmState.current = fake;
    const restore = mockTokenPrices();

    try {
      await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.simulateRebalance(POOL_ADDRESS, POSITION_ADDRESS, 4995, 5015);
        }),
      );

      const simArgs = fake.simulateRebalancePosition.mock.calls[0]!;
      expect(simArgs[0].toBase58()).toBe(POSITION_ADDRESS);
      expect(simArgs[2]).toBe(false);
      expect(simArgs[3]).toBe(false);
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const deposits = simArgs[4] as Array<{ minDeltaId: BN; maxDeltaId: BN }>;
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      const withdraws = simArgs[5] as Array<{ bps: BN }>;
      expect(deposits[0]!.minDeltaId.toNumber()).toBe(4995 - ACTIVE_BIN_ID);
      expect(deposits[0]!.maxDeltaId.toNumber()).toBe(5015 - ACTIVE_BIN_ID);
      expect(withdraws[0]!.bps.toNumber()).toBe(10_000);
    } finally {
      restore();
    }
  });

  it("does not treat large past pending fees on a dead pool as rebalance benefit", async () => {
    // 1 SOL + 50 USDC pending fees ($200 telemetry) but zero forward fees.
    const positionData = makePositionData({
      feeX: new BN(1_000_000_000),
      feeY: new BN(50_000_000),
    });
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices();

    try {
      const sim = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.simulateRebalance(
            POOL_ADDRESS,
            POSITION_ADDRESS,
            4990,
            5030,
            "spot",
            {
              dailyFeesUsd: 0,
              poolTvlUsd: 100_000,
              holdingDays: 1,
              valuedBins: [{ binId: ACTIVE_BIN_ID, usd: 100 }],
            },
          );
        }),
      );
      expect(sim.estimatedFeesUsd).toBeCloseTo(200, 6); // pending telemetry only
      expect(sim.forwardFeesUsd).toBe(0);
      const expectedRentSol = 2 * BIN_ARRAY_FEE_SOL + BITMAP_FEE_SOL;
      expect(sim.estimatedCostUsd).toBeCloseTo(expectedRentSol * 150, 6);
      expect(sim.netBenefitUsd).toBeCloseTo(-expectedRentSol * 150, 6);
      expect(sim.netBenefitUsd).toBeLessThan(0);
    } finally {
      restore();
    }
  });

  it("scores a hot pool with zero pending fees positively when forward capture clears costs", async () => {
    const positionData = makePositionData({
      feeX: new BN(0),
      feeY: new BN(0),
    });
    dlmmState.current = makeFakeDlmm({ positionData });
    const restore = mockTokenPrices();

    try {
      const sim = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.simulateRebalance(
            POOL_ADDRESS,
            POSITION_ADDRESS,
            4990,
            5010,
            "spot",
            {
              dailyFeesUsd: 1000,
              poolTvlUsd: 100_000,
              holdingDays: 1,
              valuedBins: [{ binId: ACTIVE_BIN_ID, usd: 100 }],
              gasCostUsd: 0.5,
              crystallizedIlUsd: 5,
              crystallizationFactor: 1,
            },
          );
        }),
      );
      // On-chain position value: 2 SOL × $150 + 300 USDC × $1 = $600.
      // New range 4990..5010 (21 bins) → $600/21 per bin vs $100 active bin.
      const expectedShare = 600 / 21 / (600 / 21 + 100);
      const expectedForward = 1000 * expectedShare;
      const expectedRentSol = 2 * BIN_ARRAY_FEE_SOL + BITMAP_FEE_SOL;
      expect(sim.estimatedFeesUsd).toBe(0);
      expect(sim.forwardFeesUsd).toBeCloseTo(expectedForward, 6);
      expect(sim.estimatedCostUsd).toBeCloseTo(expectedRentSol * 150 + 0.5, 6);
      expect(sim.crystallizedIlDebitUsd).toBeCloseTo(5, 6);
      expect(sim.netBenefitUsd).toBeCloseTo(expectedForward - (expectedRentSol * 150 + 0.5) - 5, 6);
      expect(sim.netBenefitUsd).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it("fails closed without a dynamic SOL price instead of valuing rent at a static price", async () => {
    // No provider resolves any mint (Jupiter returns {}): the rent cost in
    // SOL cannot be valued in USD, so the simulation must fail (the caller
    // holds the position) rather than price rent at the $150 config fixture.
    dlmmState.current = makeFakeDlmm({ positionData: makePositionData() });
    const restore = mockFetch(async () => new Response("{}", { status: 200 }));
    try {
      const err = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter
            .simulateRebalance(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
            .pipe(Effect.flip);
        }),
      );
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      expect(String((err as { message?: string }).message ?? err)).toContain(
        "SOL price unavailable",
      );
    } finally {
      restore();
    }
  });

  it("propagates SDK failures so the decision gate can fail closed", async () => {
    dlmmState.current = makeFakeDlmm({
      positionData: makePositionData(),
      simulateError: new Error("rpc timeout"),
    });
    const restore = mockTokenPrices();

    try {
      const err = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter
            .simulateRebalance(POOL_ADDRESS, POSITION_ADDRESS, 4990, 5030)
            .pipe(Effect.flip);
        }),
      );
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      expect(String((err as { message?: string }).message ?? err)).toContain("rpc timeout");
    } finally {
      restore();
    }
  });
});
