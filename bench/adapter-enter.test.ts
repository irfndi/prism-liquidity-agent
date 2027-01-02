import { describe, it, expect, vi, afterEach } from "vitest";
import { asOwner } from "./helpers.js";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  StrategyType,
  type TInitializePositionAndAddLiquidityParamsByStrategy,
} from "@meteora-ag/dlmm";
import bs58 from "bs58";
import { BN } from "@coral-xyz/anchor";
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { AdapterService } from "../engine/services.js";
import {
  makeAdapterLive,
  type MeteoraDlmmClient,
  type MeteoraDlmmPositionData,
} from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";

// ─── Mocked Meteora DLMM SDK ─────────────────────────────────────────────────
// The adapter must pass the configured strategy shape through to the SDK's
// StrategyType enum and use the SDK single-sided deposit path
// (StrategyParameters.singleSidedX + a zero amount on the missing leg) when
// the wallet holds only one of the pool's tokens.

const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const TOKEN_X = new PublicKey("So11111111111111111111111111111111111111112"); // SOL, 9 decimals
const TOKEN_Y = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"); // USDC, 6 decimals
const ACTIVE_BIN_ID = 5000;
const BIN_STEP = 10;
const LOWER_BIN_ID = 4980;
const UPPER_BIN_ID = 5020;

// $150 position at SOL=$150 / USDC=$1.
const POSITION_SIZE_USD = 150;
const HALF_X_ATOMIC = "500000000"; // 0.5 SOL
const HALF_Y_ATOMIC = "75000000"; // 75 USDC
const FULL_X_ATOMIC = "1000000000"; // 1 SOL
const FULL_Y_ATOMIC = "150000000"; // 150 USDC

function makeEnterPositionData(amountX: string, amountY: string): MeteoraDlmmPositionData {
  return {
    totalXAmount: amountX,
    totalYAmount: amountY,
    totalXAmountExcludeTransferFee: new BN(amountX),
    totalYAmountExcludeTransferFee: new BN(amountY),
    lowerBinId: LOWER_BIN_ID,
    upperBinId: UPPER_BIN_ID,
    feeX: new BN(0),
    feeY: new BN(0),
    feeXExcludeTransferFee: new BN(0),
    feeYExcludeTransferFee: new BN(0),
    rewardOne: new BN(0),
    rewardTwo: new BN(0),
    rewardOneExcludeTransferFee: new BN(0),
    rewardTwoExcludeTransferFee: new BN(0),
    lastUpdatedAt: 0,
  };
}

function makeFakeDlmm() {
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
    getActiveBin: vi.fn(async () => ({ binId: ACTIVE_BIN_ID, price: "150" })),
    // Post-entry fill-proof read: funded by default (the requested halves).
    getPosition: vi.fn(async (pubkey: PublicKey) => ({
      publicKey: pubkey,
      positionData: makeEnterPositionData(HALF_X_ATOMIC, HALF_Y_ATOMIC),
    })),
    closePositionIfEmpty: vi.fn(async () => null),
    // The real initializePosition ix requires the new position's signature —
    // the adapter co-signs with the position keypair, so it must be a
    // required signer in the compiled message.
    initializePositionAndAddLiquidityByStrategy: vi.fn(
      async (params: TInitializePositionAndAddLiquidityParamsByStrategy) =>
        new Transaction().add(
          new TransactionInstruction({
            keys: [{ pubkey: params.positionPubKey, isSigner: true, isWritable: true }],
            programId: new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo"),
            data: Buffer.from([1]),
          }),
        ),
    ),
  } satisfies MeteoraDlmmClient;
}

const dlmmState = vi.hoisted(() => ({
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  current: null as ReturnType<typeof makeFakeDlmm> | null,
  // Wallet balances per test: SPL token balances by mint, native SOL lamports.
  tokenBalances: new Map<string, bigint>(),
  // Token-2022 holdings by mint (served only for the Token-2022 program filter).
  token2022Balances: new Map<string, bigint>(),
  nativeLamports: 0n,
  // New-bin-array rent gate: when true the entry range's bin-array PDA reads
  // back missing (null), i.e. the SDK would initialize (and charge rent for) it.
  binArrayMissing: false,
  // When true the batched existence read rejects (unknown) and the gate must
  // fail open — only CONFIRMED creation may block an entry.
  binArrayReadFails: false,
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

async function runEnter(
  options?: { strategySpec?: "spot" | "curve" | "bidask"; forceSingleSided?: "x" | "y" },
  configOverrides: Parameters<typeof defaultAppConfig>[0] = {},
) {
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          positionPubKey: string;
          txSignature: string;
          depositMode: string;
          amountXUsd: number;
          amountYUsd: number;
          activeBinId?: number;
          lowerBinId?: number;
          upperBinId?: number;
          entryOverheadUsd: number | null;
          fillVerified?: boolean;
        },
        Error,
        never
      >
    >(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.enterPosition(
            POOL_ADDRESS,
            LOWER_BIN_ID,
            UPPER_BIN_ID,
            POSITION_SIZE_USD,
            options,
          );
        }),
        makeAdapterLayer(configOverrides),
      ),
    ),
  );
}

function setupFakeDlmm() {
  const fake = makeFakeDlmm();
  dlmmState.current = fake;
  return fake;
}

async function runGetTokenBalance(mintAddress: string): Promise<bigint> {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getTokenBalance(mintAddress);
      }),
      makeAdapterLayer(),
    ),
  );
}

function mockRpcAndBalances() {
  vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
    blockhash: bs58.encode(new Uint8Array(32).fill(7)),
    lastValidBlockHeight: 1_000_000,
  });
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("mock-sig-1");
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
    context: { slot: 1 },
    value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
  });
  vi.spyOn(Connection.prototype, "getBalance").mockImplementation(() =>
    Promise.resolve(Number(dlmmState.nativeLamports)),
  );
  // New-bin-array rent gate: one existence read over the range's bin-array
  // PDAs. Existing by default so every pre-existing entry test is unchanged;
  // the dedicated gate tests flip `binArrayMissing`.
  vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(
    (publicKeys: PublicKey[]) =>
      dlmmState.binArrayReadFails
        ? Promise.reject(new Error("rpc unavailable"))
        : Promise.resolve(
            publicKeys.map(() =>
              dlmmState.binArrayMissing
                ? null
                : {
                    data: Buffer.alloc(0),
                    executable: false,
                    lamports: 71_437_440,
                    owner: Keypair.generate().publicKey,
                    rentEpoch: 0,
                  },
            ),
          ),
  );
  // BR5: readTokenBalance switched to unparsed reads + local unpackAccount.
  // Serve raw 165 B token accounts (mint@0, owner@32, amount u64@64, state@108=1).
  vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation((_owner, filter) => {
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const mint = (filter as { mint?: PublicKey }).mint;
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    const programId = (filter as { programId?: PublicKey }).programId;
    const isToken2022 = programId !== undefined && programId.equals(TOKEN_2022_PROGRAM_ID);
    const owner = isToken2022
      ? TOKEN_2022_PROGRAM_ID
      : new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
    const toAccount = (mintKey: PublicKey, amount: bigint, accountOwner: PublicKey = owner) => {
      const data = Buffer.alloc(165);
      mintKey.toBuffer().copy(data, 0);
      Keypair.generate().publicKey.toBuffer().copy(data, 32);
      data.writeBigUInt64LE(amount, 64);
      data.writeUInt8(1, 108); // state = initialized
      return {
        pubkey: Keypair.generate().publicKey,
        account: {
          data,
          executable: false,
          lamports: 2_039_280,
          owner: accountOwner,
          rentEpoch: 0,
        },
      };
    };
    if (mint === undefined) {
      // Program-partitioned read (web3 sends {programId}): return every
      // positive account in that program; the adapter filters by mint locally.
      const source = isToken2022 ? dlmmState.token2022Balances : dlmmState.tokenBalances;
      const value = [...source.entries()]
        .filter(([, amount]) => amount > 0n)
        .map(([mintAddress, amount]) => toAccount(new PublicKey(mintAddress), amount));
      return Promise.resolve(asOwner<never>({ context: { slot: 1 }, value }));
    }
    // A mint filter resolves the mint's owning program on the node, so both
    // legacy and Token-2022 balances for the mint come back together; a
    // program filter reads only that program.
    const sourcePairs: ReadonlyArray<readonly [Map<string, bigint>, PublicKey]> =
      programId === undefined
        ? [
            [dlmmState.tokenBalances, owner],
            [dlmmState.token2022Balances, TOKEN_2022_PROGRAM_ID],
          ]
        : [[isToken2022 ? dlmmState.token2022Balances : dlmmState.tokenBalances, owner]];
    const value = sourcePairs.flatMap(([source, accountOwner]) => {
      const amount = source.get(mint.toBase58()) ?? 0n;
      return amount > 0n ? [toAccount(mint, amount, accountOwner)] : [];
    });
    return Promise.resolve(asOwner<never>({ context: { slot: 1 }, value }));
  });
  // NOTE (BR5 review): no getParsedTokenAccountsByOwner stub here on
  // purpose — entry balance reads must go through the unparsed path above.
  // (Holdings enumeration stays parsed in prod; its tests stub it in
  // adapter-prices.test.ts.)
  vi.spyOn(Connection.prototype, "getTokenAccountBalance").mockImplementation(() =>
    Promise.resolve(
      asOwner<never>({
        context: { slot: 1 },
        value: { amount: "1000000000", decimals: 9, uiAmount: 1, uiAmountString: "1" },
      }),
    ),
  );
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

function capturedStrategy() {
  const fake = dlmmState.current!;
  expect(fake.initializePositionAndAddLiquidityByStrategy).toHaveBeenCalledTimes(1);
  // Review H1: ENTER refetches the cached instance before building the
  // deposit so a stale lbPair.activeId (long DLMM cache TTL) cannot fail
  // preflight on fast pools.
  expect(fake.refetchStates).toHaveBeenCalledTimes(1);
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  const params = fake.initializePositionAndAddLiquidityByStrategy.mock
    .calls[0]![0] as TInitializePositionAndAddLiquidityParamsByStrategy;
  return params;
}

afterEach(() => {
  vi.restoreAllMocks();
  dlmmState.current = null;
  dlmmState.tokenBalances = new Map();
  dlmmState.token2022Balances = new Map();
  dlmmState.nativeLamports = 0n;
  dlmmState.binArrayMissing = false;
  dlmmState.binArrayReadFails = false;
});

describe("adapter.enterPosition (strategy shapes + single-sided)", () => {
  it("passes StrategyType.Spot for a two-sided entry by default", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n; // 2 SOL
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]); // 200 USDC

    try {
      const result = await runEnter();

      expect(result.txSignature).toBe("mock-sig-1");
      expect(result.depositMode).toBe("two-sided");
      expect(result.amountXUsd).toBe(75);
      expect(result.amountYUsd).toBe(75);

      const params = capturedStrategy();
      expect(params.strategy.minBinId).toBe(LOWER_BIN_ID);
      expect(params.strategy.maxBinId).toBe(UPPER_BIN_ID);
      expect(params.strategy.strategyType).toBe(StrategyType.Spot);
      // Two-sided deposits never set the single-sided flag.
      expect("singleSidedX" in params.strategy).toBe(false);
      expect(params.totalXAmount.toString()).toBe(HALF_X_ATOMIC);
      expect(params.totalYAmount.toString()).toBe(HALF_Y_ATOMIC);
    } finally {
      restore();
    }
  });

  it("invalidates cached wallet funds when entry confirmation fails", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockRejectedValue(
      new Error("confirmation timeout"),
    );

    try {
      const outcome = await Effect.runPromise(
        asOwner<
          Effect.Effect<
            {
              before: number | null;
              after: number | null;
              entry:
                | { readonly _tag: "Success" }
                | { readonly _tag: "Failure"; readonly failure: Error };
            },
            Error,
            never
          >
        >(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              const before = yield* adapter.getWalletBalanceUsd();
              const entry = yield* adapter
                .enterPosition(POOL_ADDRESS, LOWER_BIN_ID, UPPER_BIN_ID, POSITION_SIZE_USD)
                .pipe(Effect.result);
              dlmmState.nativeLamports = 1_000_000_000n;
              dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 125_000_000n]]);
              const after = yield* adapter.getWalletBalanceUsd();
              return { before, after, entry };
            }),
            makeAdapterLayer(),
          ),
        ),
      );
      // 2 SOL × $150 + 200 USDC × $1 before; after the failed entry the
      // wallet's externally observed 1 SOL + 125 USDC must be re-read fresh
      // (a stale cached snapshot would still report $500).
      expect(outcome.before).toBe(500);
      expect(outcome.entry._tag).toBe("Failure");
      if (outcome.entry._tag === "Failure") {
        expect(String(outcome.entry.failure)).toContain("confirmation timeout");
      }
      expect(outcome.after).toBe(275);
    } finally {
      restore();
    }
  });

  it("maps ENTRY_STRATEGY_TYPE=curve to StrategyType.Curve", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      await runEnter(undefined, { entryStrategyType: "curve" });
      expect(capturedStrategy().strategy.strategyType).toBe(StrategyType.Curve);
    } finally {
      restore();
    }
  });

  it("maps ENTRY_STRATEGY_TYPE=bidask to StrategyType.BidAsk", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      await runEnter(undefined, { entryStrategyType: "bidask" });
      expect(capturedStrategy().strategy.strategyType).toBe(StrategyType.BidAsk);
    } finally {
      restore();
    }
  });

  it("lets the caller override the configured shape (auto regime resolution)", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      await runEnter({ strategySpec: "bidask" }, { entryStrategyType: "spot" });
      expect(capturedStrategy().strategy.strategyType).toBe(StrategyType.BidAsk);
    } finally {
      restore();
    }
  });

  it("falls back to Spot for ENTRY_STRATEGY_TYPE=auto without a resolved shape", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      await runEnter(undefined, { entryStrategyType: "auto" });
      expect(capturedStrategy().strategy.strategyType).toBe(StrategyType.Spot);
    } finally {
      restore();
    }
  });

  it("deposits single-sided X when the Y leg is unavailable, flagging singleSidedX", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n; // 2 SOL covers the full $150
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 0n]]); // no USDC

    try {
      const result = await runEnter();

      expect(result.depositMode).toBe("single-sided-x");
      expect(result.amountXUsd).toBe(150);
      expect(result.amountYUsd).toBe(0);
      expect(result.activeBinId).toBe(ACTIVE_BIN_ID);
      // Single-sided-X funds only bins at/above the active bin: the lower
      // edge starts at 5000 and the requested width moves above market
      // instead of being thrown away.
      expect(result.lowerBinId).toBe(ACTIVE_BIN_ID);
      expect(result.upperBinId).toBe(ACTIVE_BIN_ID + (UPPER_BIN_ID - LOWER_BIN_ID));
      expect(result.upperBinId! - result.lowerBinId! + 1).toBe(UPPER_BIN_ID - LOWER_BIN_ID + 1);

      const params = capturedStrategy();
      expect(params.strategy.singleSidedX).toBe(true);
      expect(params.strategy.minBinId).toBe(ACTIVE_BIN_ID);
      expect(params.strategy.maxBinId).toBe(ACTIVE_BIN_ID + (UPPER_BIN_ID - LOWER_BIN_ID));
      // Full position size goes into the held leg; the missing leg is zero.
      expect(params.totalXAmount.toString()).toBe(FULL_X_ATOMIC);
      expect(params.totalYAmount.toString()).toBe("0");
    } finally {
      restore();
    }
  });

  it("deposits single-sided Y when the X leg is unavailable, clearing singleSidedX", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    // 0.1 SOL: after the gas reserve the X leg cannot fund its $75 half, but
    // the wallet still pays entry gas.
    dlmmState.nativeLamports = 100_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 300_000_000n]]); // 300 USDC

    try {
      // USDC allowlisted as major (the fixture default set is empty).
      const result = await runEnter(undefined, {
        stablecoinMints: new Set([TOKEN_Y.toBase58()]),
      });

      expect(result.depositMode).toBe("single-sided-y");
      expect(result.amountXUsd).toBe(0);
      expect(result.amountYUsd).toBe(150);
      expect(result.activeBinId).toBe(ACTIVE_BIN_ID);
      // Single-sided-Y funds only bins at/below the active bin: the upper
      // edge stops at 5000 and the requested width moves below market instead
      // of being thrown away.
      expect(result.lowerBinId).toBe(ACTIVE_BIN_ID - (UPPER_BIN_ID - LOWER_BIN_ID));
      expect(result.upperBinId).toBe(ACTIVE_BIN_ID);
      expect(result.upperBinId! - result.lowerBinId! + 1).toBe(UPPER_BIN_ID - LOWER_BIN_ID + 1);

      const params = capturedStrategy();
      expect(params.strategy.singleSidedX).toBe(false);
      expect(params.strategy.minBinId).toBe(ACTIVE_BIN_ID - (UPPER_BIN_ID - LOWER_BIN_ID));
      expect(params.strategy.maxBinId).toBe(ACTIVE_BIN_ID);
      expect(params.totalXAmount.toString()).toBe("0");
      expect(params.totalYAmount.toString()).toBe(FULL_Y_ATOMIC);
    } finally {
      restore();
    }
  });

  it("blocks a balance-driven single-sided deposit into a non-major held leg (AX-X)", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    // Same shape as the single-sided-Y test above, but USDC is NOT in the
    // stablecoin allowlist (fixture default = empty set): the held leg is
    // non-major, so the deposit must fail closed before any SDK call.
    dlmmState.nativeLamports = 100_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 300_000_000n]]); // 300 USDC

    try {
      await expect(runEnter()).rejects.toThrow(/\[single-sided-meme\]/);
      const fake = dlmmState.current!;
      expect(fake.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("combines the configured shape with the single-sided flag", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 0n]]);

    try {
      await runEnter(undefined, { entryStrategyType: "curve" });
      const params = capturedStrategy();
      expect(params.strategy.strategyType).toBe(StrategyType.Curve);
      expect(params.strategy.singleSidedX).toBe(true);
    } finally {
      restore();
    }
  });

  it("fails closed with a clear error when the wallet holds neither pool token", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 100_000_000n; // X leg short after gas reserve
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 10_000_000n]]); // $10 < $75 half

    try {
      const err = await Effect.runPromise(
        asOwner<Effect.Effect<{ message: string }, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter
                .enterPosition(POOL_ADDRESS, LOWER_BIN_ID, UPPER_BIN_ID, POSITION_SIZE_USD)
                .pipe(Effect.flip);
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(err.message).toContain("Failed to enter position");
      expect(err.message).toContain("Insufficient token balance");
      expect(err.message).toContain("single-sided");
      expect(dlmmState.current!.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("fails closed when forceSingleSided 'y' is requested but the wallet holds none of the quote leg", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    // Below-market dip band wholly below the active bin, zero quote-Y balance.
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 0n]]);

    try {
      const err = await Effect.runPromise(
        asOwner<Effect.Effect<{ message: string }, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter
                .enterPosition(POOL_ADDRESS, 4970, 4978, POSITION_SIZE_USD, {
                  forceSingleSided: "y",
                })
                .pipe(Effect.flip);
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(err.message).toContain("Failed to enter position");
      expect(err.message).toContain("Forced single-sided-Y entry impossible");
      expect(dlmmState.current!.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("forces full-size single-sided-Y below-market deposit with tight active-bin slippage", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]); // 200 USDC

    try {
      const result = await Effect.runPromise(
        asOwner<
          Effect.Effect<
            {
              positionPubKey: string;
              txSignature: string;
              depositMode: string;
              amountXUsd: number;
              amountYUsd: number;
              lowerBinId?: number;
              upperBinId?: number;
              entryOverheadUsd?: number | null | undefined;
              fillVerified?: boolean | undefined;
            },
            Error,
            never
          >
        >(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter.enterPosition(POOL_ADDRESS, 4970, 4978, POSITION_SIZE_USD, {
                forceSingleSided: "y",
              });
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(result.depositMode).toBe("single-sided-y");
      expect(result.amountXUsd).toBe(0);
      expect(result.amountYUsd).toBe(POSITION_SIZE_USD);
      expect(result.lowerBinId).toBe(4970);
      expect(result.upperBinId).toBe(4978);
      const params = capturedStrategy();
      expect(params.strategy.minBinId).toBe(4970);
      expect(params.strategy.maxBinId).toBe(4978);
      expect(params.strategy.singleSidedX).toBe(false);
      expect(params.totalXAmount.toString()).toBe("0");
      expect(params.totalYAmount.toString()).toBe(FULL_Y_ATOMIC);
      // active 5000, upper 4978 (nearest edge) -> 21 bins tolerance before Y
      // compatibility breaks; the SDK slippage percent is derived from that, not 50.
      // SAFETY: the SDK params carry the optional slippage percent field set by the adapter.
      expect((params as { slippage?: number }).slippage).toBeCloseTo(2.09999, 5);
    } finally {
      restore();
    }
  });

  it("refuses a single-sided-Y band wholly above the active bin (no funded bins)", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      const err = await Effect.runPromise(
        asOwner<Effect.Effect<{ message: string }, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter
                .enterPosition(POOL_ADDRESS, 5006, 5016, POSITION_SIZE_USD, {
                  forceSingleSided: "y",
                })
                .pipe(Effect.flip);
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(err.message).toContain("Failed to enter position");
      expect(err.message).toContain("[entry-range-guard]");
      expect(err.message).toContain("no funded bins");
      expect(dlmmState.current!.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("clamps a forced single-sided-Y band strictly below active and passes the real range guard", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      // Symmetric planned band [4980, 5020] at active 5000: forced-Y must
      // clamp to [4980, 4998] (strictly below active with one empty-bin
      // margin) so the REAL requireEntryRangeSlippage guard accepts it.
      const result = await runEnter({ forceSingleSided: "y" });

      expect(result.depositMode).toBe("single-sided-y");
      expect(result.amountXUsd).toBe(0);
      expect(result.amountYUsd).toBe(POSITION_SIZE_USD);
      expect(result.activeBinId).toBe(ACTIVE_BIN_ID);
      expect(result.lowerBinId).toBe(LOWER_BIN_ID);
      expect(result.upperBinId).toBe(ACTIVE_BIN_ID - 2);

      const params = capturedStrategy();
      expect(params.strategy.minBinId).toBe(LOWER_BIN_ID);
      expect(params.strategy.maxBinId).toBe(ACTIVE_BIN_ID - 2);
      expect(params.strategy.singleSidedX).toBe(false);
      expect(params.totalXAmount.toString()).toBe("0");
      expect(params.totalYAmount.toString()).toBe(FULL_Y_ATOMIC);
      // active 5000, upper 4998 (nearest edge) -> exactly 1 bin tolerance.
      // SAFETY: the SDK params carry the optional slippage percent field set by the adapter.
      expect((params as { slippage?: number }).slippage).toBeCloseTo(0.09999, 5);
    } finally {
      restore();
    }
  });

  it("refuses a forced single-sided-Y band with no room below the active bin", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      const err = await Effect.runPromise(
        asOwner<Effect.Effect<{ message: string }, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter
                .enterPosition(POOL_ADDRESS, 4999, 5020, POSITION_SIZE_USD, {
                  forceSingleSided: "y",
                })
                .pipe(Effect.flip);
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(err.message).toContain("Failed to enter position");
      expect(err.message).toContain("[entry-range-guard]");
      expect(err.message).toContain("no funded bins");
      expect(dlmmState.current!.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("fails closed when the held leg cannot fund the full single-sided size", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    // 0.6 SOL funds the $75 half but not the $150 single-sided deposit.
    dlmmState.nativeLamports = 600_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 0n]]);

    try {
      const err = await Effect.runPromise(
        asOwner<Effect.Effect<{ message: string }, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter
                .enterPosition(POOL_ADDRESS, LOWER_BIN_ID, UPPER_BIN_ID, POSITION_SIZE_USD)
                .pipe(Effect.flip);
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(err.message).toContain("Failed to enter position");
      expect(err.message).toContain("Single-sided");
      expect(dlmmState.current!.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("fails closed at the entry-leg site when the SOL price is unresolved (no $165 fallback)", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    // Every price provider down (simulated live SOL would be ~$58): the SOL
    // leg must NOT be sized at a hardcoded fallback — fetchEntryPrices
    // fails before any deposit is built.
    const restore = mockFetch(async () => new Response("down", { status: 500 }));
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      const err = await Effect.runPromise(
        asOwner<Effect.Effect<{ message: string }, Error, never>>(
          Effect.provide(
            Effect.gen(function* () {
              const adapter = yield* AdapterService;
              return yield* adapter
                .enterPosition(POOL_ADDRESS, LOWER_BIN_ID, UPPER_BIN_ID, POSITION_SIZE_USD)
                .pipe(Effect.flip);
            }),
            makeAdapterLayer(),
          ),
        ),
      );

      expect(err.message).toContain("Failed to enter position");
      expect(err.message).toContain("Could not fetch token prices");
      expect(dlmmState.current!.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  // ─── Post-entry fill proof (zero-fill phantom guard) ───────────────────────

  it("succeeds on a funded fill: one verification read, overhead measured as before", async () => {
    const fake = setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      const result = await runEnter();

      expect(result.txSignature).toBe("mock-sig-1");
      expect(result.fillVerified).toBe(true);
      // Static balance mocks leave no measurable spend beyond the deposit,
      // so the overhead path resolves to the same null as before fill proof.
      expect(result.entryOverheadUsd).toBeNull();
      // Funded on the first fresh read — no retry loop, no reap.
      expect(fake.getPosition).toHaveBeenCalledTimes(1);
      expect(fake.closePositionIfEmpty).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("reaps and fails a zero-fill entry so no phantom basis is booked", async () => {
    const fake = setupFakeDlmm();
    fake.getPosition.mockImplementation(async (pubkey: PublicKey) => ({
      publicKey: pubkey,
      positionData: makeEnterPositionData("0", "0"),
    }));
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      await expect(runEnter()).rejects.toThrow(/zero-fill entry reaped/);
      // The deposit broadcast happened; verification reads repeated 3x
      // (proven zero-fill), the empty position was reaped, and no success
      // result (hence no ledger booking) was returned.
      expect(fake.initializePositionAndAddLiquidityByStrategy).toHaveBeenCalledTimes(1);
      expect(fake.getPosition).toHaveBeenCalledTimes(6);
      expect(fake.closePositionIfEmpty).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("fails open when the post-entry read keeps failing (warn, bounded retries)", async () => {
    const fake = setupFakeDlmm();
    fake.getPosition.mockRejectedValue(new Error("rpc down"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);

    try {
      const result = await runEnter();

      // The entry already landed on-chain: RPC lag must not fail it.
      expect(result.txSignature).toBe("mock-sig-1");
      expect(result.fillVerified).toBe(false);
      expect(fake.getPosition).toHaveBeenCalledTimes(6);
      expect(fake.closePositionIfEmpty).not.toHaveBeenCalled();
      const warned = warnSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(warned).toContain("[fill-verify]");
    } finally {
      restore();
    }
  });

  // ─── Token-2022 wallet balance reads (prep delta blind spot) ─────────────

  it("reads Token-2022 holdings in getTokenBalance (legacy-only read returned zero)", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const mint = Keypair.generate().publicKey.toBase58();
    dlmmState.token2022Balances = new Map([[mint, 949_067_288n]]);

    await expect(runGetTokenBalance(mint)).resolves.toBe(949_067_288n);
  });

  it("sums legacy and Token-2022 holdings for one mint without double-counting", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    const mint = Keypair.generate().publicKey.toBase58();
    // CLAUDIA field shape: 2.754955 legacy + 946.312333 Token-2022 (@6dp).
    dlmmState.tokenBalances = new Map([[mint, 2_754_955n]]);
    dlmmState.token2022Balances = new Map([[mint, 946_312_333n]]);

    await expect(runGetTokenBalance(mint)).resolves.toBe(949_067_288n);
  });
});

describe("adapter.enterPosition (hard new-bin-array rent abort)", () => {
  function fundTwoSidedWallet(): void {
    dlmmState.nativeLamports = 2_000_000_000n;
    dlmmState.tokenBalances = new Map([[TOKEN_Y.toBase58(), 200_000_000n]]);
  }

  it("reports the missing PDA count from one batched existence read", async () => {
    setupFakeDlmm();
    mockRpcAndBalances();
    dlmmState.binArrayMissing = true;

    const read = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (adapter.countMissingBinArrays === undefined) {
            throw new Error("adapter is missing countMissingBinArrays");
          }
          return yield* adapter.countMissingBinArrays(POOL_ADDRESS, 4_980, 5_020);
        }),
        makeAdapterLayer(),
      ),
    );
    expect(read).toEqual({ known: true, missingCount: 1, indices: [71] });

    dlmmState.binArrayMissing = false;
    const existing = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (adapter.countMissingBinArrays === undefined) {
            throw new Error("adapter is missing countMissingBinArrays");
          }
          return yield* adapter.countMissingBinArrays(POOL_ADDRESS, 4_980, 5_020);
        }),
        makeAdapterLayer(),
      ),
    );
    expect(existing).toEqual({ known: true, missingCount: 0, indices: [71] });
  });

  it("aborts before building/signing the entry when a new array would be initialized", async () => {
    const fake = setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    fundTwoSidedWallet();
    dlmmState.binArrayMissing = true;

    try {
      await expect(runEnter()).rejects.toThrow(/\[new-bin-array-rent\]/);
      // The rent abort runs before the SDK's transaction builder: no init
      // instruction and no signature can exist.
      expect(fake.initializePositionAndAddLiquidityByStrategy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("proceeds when ENTRY_ABORT_NEW_BIN_ARRAY_RENT=false (deliberate rent payment)", async () => {
    const fake = setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    fundTwoSidedWallet();
    dlmmState.binArrayMissing = true;

    try {
      const result = await runEnter(undefined, { entryAbortNewBinArrayRent: false });
      expect(result.txSignature).toBe("mock-sig-1");
      expect(fake.initializePositionAndAddLiquidityByStrategy).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("fails OPEN when the existence read is unavailable (only confirmed creation blocks)", async () => {
    const fake = setupFakeDlmm();
    mockRpcAndBalances();
    const restore = mockTokenPrices();
    fundTwoSidedWallet();
    dlmmState.binArrayReadFails = true;

    try {
      const result = await runEnter();
      expect(result.txSignature).toBe("mock-sig-1");
      expect(fake.initializePositionAndAddLiquidityByStrategy).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });
});
