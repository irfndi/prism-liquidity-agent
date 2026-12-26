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
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { BN } from "@coral-xyz/anchor";
import bs58 from "bs58";
import { AdapterService } from "../engine/services.js";
import {
  makeAdapterLive,
  type MeteoraDlmmClient,
  type MeteoraDlmmPositionData,
} from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";

const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const POSITION_ADDRESS = Keypair.generate().publicKey.toBase58();
const CLAUDIA_MINT = new PublicKey(new Uint8Array(32).fill(9)).toBase58();

function positionData(amountX: string, amountY: string): MeteoraDlmmPositionData {
  return {
    totalXAmount: amountX,
    totalYAmount: amountY,
    totalXAmountExcludeTransferFee: new BN(amountX),
    totalYAmountExcludeTransferFee: new BN(amountY),
    lowerBinId: 4980,
    upperBinId: 5020,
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

const state = vi.hoisted(() => ({
  tokenLegacy: new Map<string, bigint>(),
  token2022: new Map<string, bigint>(),
  nativeLamports: 0n,
  tokenMint: "",
  tokenDecimals: 6,
  quoteMint: "",
  quoteDecimals: 6,
  positionAmounts: { x: "100000000", y: "50000000" },
  // SAFETY: mutable hook slot initialized null, assigned only test callbacks.
  onSendRaw: null as (() => void) | null,
  // SAFETY: mutable hook slot initialized null, assigned only test callbacks.
  onRemoveLiquidity: null as (() => void) | null,
  hangUnfiltered: false,
  // SAFETY: mutable test hook slot initialized null, assigned numeric lamports only in test callbacks.
  staleNativeReturn: null as number | null,
  staleNativeReadsRemaining: 0,
}));

const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);

function makeTx(): Transaction {
  const tx = new Transaction();
  tx.recentBlockhash = bs58.encode(new Uint8Array(32).fill(3));
  tx.add(
    new TransactionInstruction({
      keys: [],
      programId: Keypair.generate().publicKey,
      data: Buffer.from([1]),
    }),
  );
  return tx;
}

function setPool(
  tokenMint: string,
  tokenDecimals: number,
  quoteMint: string,
  quoteDecimals: number,
) {
  state.tokenMint = tokenMint;
  state.tokenDecimals = tokenDecimals;
  state.quoteMint = quoteMint;
  state.quoteDecimals = quoteDecimals;
}

function installFakeDlmm() {
  const tokenX = new PublicKey(state.tokenMint);
  const tokenY = new PublicKey(state.quoteMint);
  const fake = {
    ...unsupportedDlmmMethods,
    lbPair: {
      activeId: 5000,
      binStep: 10,
      tokenXMint: tokenX,
      tokenYMint: tokenY,
      reserveX: Keypair.generate().publicKey,
      reserveY: Keypair.generate().publicKey,
      rewardInfos: [],
    },
    tokenX: { publicKey: tokenX, mint: { decimals: state.tokenDecimals } },
    tokenY: { publicKey: tokenY, mint: { decimals: state.quoteDecimals } },
    getActiveBin: vi.fn(async () => ({ binId: 5000, price: "1" })),
    getPosition: vi.fn(async (pubkey: PublicKey) => ({
      publicKey: pubkey,
      positionData: positionData(state.positionAmounts.x, state.positionAmounts.y),
    })),
    closePositionIfEmpty: vi.fn(async () => null),
    initializePositionAndAddLiquidityByStrategy: vi.fn(
      async (params: { positionPubKey: PublicKey }) =>
        new Transaction().add(
          new TransactionInstruction({
            keys: [{ pubkey: params.positionPubKey, isSigner: true, isWritable: true }],
            programId: Keypair.generate().publicKey,
            data: Buffer.from([1]),
          }),
        ),
    ),
    removeLiquidity: vi.fn(async () => {
      state.onRemoveLiquidity?.();
      return [makeTx()];
    }),
  } satisfies MeteoraDlmmClient;
  return fake;
}

let currentFake: ReturnType<typeof installFakeDlmm> | null = null;

function makeAdapterLayer(overrides: Parameters<typeof defaultAppConfig>[0] = {}) {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      paperTrading: false,
      solPriceUsd: 100,
      ...overrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: makeAdapterLive provides AdapterService and the merged layer
  // supplies every remaining dependency, so the layer's requirements are never.
  return Layer.provide(
    makeAdapterLive(async () => currentFake!),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function rawTokenAccount(mint: PublicKey, amount: bigint, owner: PublicKey) {
  const data = Buffer.alloc(165);
  mint.toBuffer().copy(data, 0);
  walletKeypair.publicKey.toBuffer().copy(data, 32);
  data.writeBigUInt64LE(amount, 64);
  data.writeUInt8(1, 108);
  return {
    pubkey: Keypair.generate().publicKey,
    account: {
      data,
      executable: false,
      lamports: 2_039_280,
      owner,
      rentEpoch: 0,
    },
  };
}

type AccountsFilterLike = {
  readonly mint?: PublicKey;
  readonly programId?: PublicKey;
};

function tokenAccountsForFilter(filter: AccountsFilterLike): Promise<never> {
  if (filter.mint !== undefined) {
    // Simulate web3.js wire behavior: a filter containing mint is serialized
    // as {mint} only (programId dropped), so the RPC may return accounts for
    // that mint from both token programs on EACH call. An implementation that
    // loops programId with {mint, programId} therefore double-counts.
    const targetMint = filter.mint;
    const mintAddress = targetMint.toBase58();
    const programs: ReadonlyArray<readonly [Map<string, bigint>, PublicKey]> = [
      [state.tokenLegacy, TOKEN_PROGRAM_ID],
      [state.token2022, TOKEN_2022_PROGRAM_ID],
    ];
    const value = programs.flatMap(([source, owner]) => {
      const amount = source.get(mintAddress) ?? 0n;
      return amount === 0n ? [] : [rawTokenAccount(targetMint, amount, owner)];
    });
    return Promise.resolve(asOwner<never>({ context: { slot: 1 }, value }));
  }
  if (state.hangUnfiltered) return new Promise<never>(() => {});
  const isToken2022 = filter.programId?.equals(TOKEN_2022_PROGRAM_ID) === true;
  const source = isToken2022 ? state.token2022 : state.tokenLegacy;
  const owner = isToken2022 ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
  const value = [...source.entries()]
    .filter(([, amount]) => amount > 0n)
    .map(([mintAddress, amount]) => rawTokenAccount(new PublicKey(mintAddress), amount, owner));
  return Promise.resolve(asOwner<never>({ context: { slot: 1 }, value }));
}

function installRpcMocks() {
  vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
    blockhash: bs58.encode(new Uint8Array(32).fill(7)),
    lastValidBlockHeight: 1_000_000,
  });
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(async () => {
    state.onSendRaw?.();
    return "mock-enter-sig";
  });
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
    context: { slot: 1 },
    value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
  });
  vi.spyOn(Connection.prototype, "getBalance").mockImplementation(async () => {
    if (state.staleNativeReadsRemaining > 0 && state.staleNativeReturn !== null) {
      state.staleNativeReadsRemaining -= 1;
      return state.staleNativeReturn;
    }
    return Number(state.nativeLamports);
  });
  vi.spyOn(Connection.prototype, "getTokenAccountsByOwner").mockImplementation((_owner, filter) =>
    // SAFETY: web3's TokenAccountsFilter is {mint?, programId?}, matching the
    // optional-field fixture type.
    tokenAccountsForFilter(filter as AccountsFilterLike),
  );
  vi.spyOn(Connection.prototype, "getMultipleAccountsInfo").mockImplementation(async (mints) => {
    const list = Array.isArray(mints) ? mints : [mints];
    return list.map(() => ({
      data: Buffer.from([6]),
      executable: false,
      lamports: 1,
      owner: TOKEN_PROGRAM_ID,
      rentEpoch: 0,
    }));
  });
  vi.spyOn(Connection.prototype, "getParsedAccountInfo").mockImplementation(async (pubkey) => {
    const address = pubkey instanceof PublicKey ? pubkey.toBase58() : String(pubkey);
    const decimals =
      address === state.tokenMint
        ? state.tokenDecimals
        : address === state.quoteMint
          ? state.quoteDecimals
          : 6;
    const parsedMintInfo = {
      context: { slot: 1 },
      value: {
        data: {
          program: "spl-token",
          parsed: { info: { decimals }, type: "mint" },
          space: 82,
        },
        executable: false,
        lamports: 1,
        owner: TOKEN_PROGRAM_ID,
        rentEpoch: 0,
      },
    };
    // SAFETY: minimal parsed-mint shape consumed by extractRpcMintDecimals in tests.
    return parsedMintInfo as never;
  });
}

function mockPrices(prices: Record<string, number>): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    const u = url instanceof Request ? url.url : url instanceof URL ? url.href : url;
    if (u.includes("api.jup.ag/price/v3") || u.includes("lite-api.jup.ag/price/v3")) {
      const body: Record<string, { usdPrice: number }> = {};
      for (const [mint, usdPrice] of Object.entries(prices)) body[mint] = { usdPrice };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("unexpected", { status: 500 });
  });
}

async function runWithAdapter<A>(
  effect: Effect.Effect<A, Error, AdapterService>,
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
) {
  return Effect.runPromise(Effect.provide(effect, makeAdapterLayer(overrides)));
}

afterEach(() => {
  vi.restoreAllMocks();
  currentFake = null;
  state.tokenLegacy = new Map();
  state.token2022 = new Map();
  state.nativeLamports = 0n;
  state.positionAmounts = { x: "100000000", y: "50000000" };
  state.onSendRaw = null;
  state.onRemoveLiquidity = null;
  state.hangUnfiltered = false;
  state.staleNativeReturn = null;
  state.staleNativeReadsRemaining = 0;
});

function enterEffect(positionSizeUsd: number, forceSingleSided?: "x" | "y") {
  const lower = forceSingleSided === "y" ? 4970 : 4980;
  const upper = forceSingleSided === "y" ? 4978 : 5020;
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    return yield* adapter.enterPosition(
      POOL_ADDRESS,
      lower,
      upper,
      positionSizeUsd,
      forceSingleSided === undefined ? undefined : { forceSingleSided },
    );
  });
}

describe("mutation wallet-delta snapshots", () => {
  it("measures a non-SOL two-sided entry: native rent/fee + Token-2022 leg split", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.nativeLamports = 2_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 50_000_000n],
      [USDC_MINT, 150_000_000n],
    ]);
    state.token2022 = new Map([[CLAUDIA_MINT, 200_000_000n]]);
    state.onSendRaw = () => {
      state.nativeLamports = 1_996_000_000n; // 0.004 SOL rent + fee
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 50_000_000n],
        [USDC_MINT, 100_000_000n],
      ]);
      state.token2022 = new Map([[CLAUDIA_MINT, 100_000_000n]]);
    };
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(enterEffect(100));
      expect(result.depositMode).toBe("two-sided");
      expect(result.entryOverheadUsd).not.toBeNull();
      expect(result.entryOverheadUsd ?? 0).toBeCloseTo(0.4, 6);
    } finally {
      restore();
    }
  });

  it("ignores stale cached holdings/native pre-tx values around the mutation", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    // Warm the full wallet snapshot cache with OLD chain values, then change
    // the chain before the entry without invalidating (external activity).
    // Warm-up and entry MUST share ONE AdapterService instance so the cached
    // snapshot is actually reused if the fresh snapshot path regresses.
    state.nativeLamports = 3_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 900_000_000n],
      [USDC_MINT, 900_000_000n],
    ]);
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          yield* adapter.getWalletBalanceUsd();
          state.nativeLamports = 2_000_000_000n;
          state.tokenLegacy = new Map([
            [CLAUDIA_MINT, 250_000_000n],
            [USDC_MINT, 150_000_000n],
          ]);
          state.token2022 = new Map();
          state.onSendRaw = () => {
            state.nativeLamports = 1_996_000_000n;
            state.tokenLegacy = new Map([
              [CLAUDIA_MINT, 150_000_000n],
              [USDC_MINT, 100_000_000n],
            ]);
          };
          return yield* adapter.enterPosition(POOL_ADDRESS, 4980, 5020, 100);
        }),
      );
      expect(result.entryOverheadUsd).not.toBeNull();
      expect(result.entryOverheadUsd ?? 0).toBeCloseTo(0.4, 6);
    } finally {
      restore();
    }
  });

  it("returns null (never 0) when the pre-entry native read times out/fails", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.nativeLamports = 2_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 250_000_000n],
      [USDC_MINT, 150_000_000n],
    ]);
    state.onSendRaw = () => {
      state.nativeLamports = 1_996_000_000n;
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 150_000_000n],
        [USDC_MINT, 100_000_000n],
      ]);
    };
    const realBalance = vi.spyOn(Connection.prototype, "getBalance");
    let preCalls = 0;
    realBalance.mockImplementation(async () => {
      if (state.nativeLamports === 2_000_000_000n) {
        preCalls += 1;
        // Call 1 is the entry gas check; call 2 is the pre-entry snapshot.
        if (preCalls >= 2) throw new Error("RPC request timeout after 15s");
      }
      return Number(state.nativeLamports);
    });
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(enterEffect(100));
      expect(result.entryOverheadUsd).toBeNull();
    } finally {
      restore();
    }
  });

  it("returns null (never 0) when the post-entry native read fails", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.nativeLamports = 2_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 250_000_000n],
      [USDC_MINT, 150_000_000n],
    ]);
    state.onSendRaw = () => {
      state.nativeLamports = 1_996_000_000n;
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 150_000_000n],
        [USDC_MINT, 100_000_000n],
      ]);
    };
    vi.spyOn(Connection.prototype, "getBalance").mockImplementation(async () => {
      if (state.nativeLamports === 1_996_000_000n) {
        throw new Error("RPC request timeout after 15s");
      }
      return Number(state.nativeLamports);
    });
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(enterEffect(100));
      expect(result.entryOverheadUsd).toBeNull();
    } finally {
      restore();
    }
  });

  it("measures a single-sided-Y SOL entry with no SPL holdings enumeration at all", async () => {
    setPool(CLAUDIA_MINT, 6, SOL_MINT, 9);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.positionAmounts = { x: "0", y: "1000000000" };
    state.nativeLamports = 2_000_000_000n;
    // Old pre-close reader pulled cachedWalletHoldings -> full holdings
    // enumeration; hanging that program-id read after the explicit SOL-mint
    // balance warm-up timed out the 2s wrapper and nulled the native SOL
    // delta even though this shape needs no SPL holdings read.
    state.onSendRaw = () => {
      state.nativeLamports = 996_000_000n; // 1 SOL deposit + 0.004 SOL fee
    };
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          // Warm the explicit SOL-mint balance read before poisoning the
          // unfiltered full-holdings path; the entry then reads no SPL holdings.
          yield* adapter.getTokenBalance(SOL_MINT);
          state.hangUnfiltered = true;
          return yield* adapter.enterPosition(POOL_ADDRESS, 4970, 4978, 100, {
            forceSingleSided: "y",
          });
        }),
      );
      expect(result.depositMode).toBe("single-sided-y");
      expect(result.entryOverheadUsd).not.toBeNull();
      expect(result.entryOverheadUsd ?? 0).toBeCloseTo(0.4, 6);
    } finally {
      restore();
    }
  });

  it("retries a stale-first post-entry wallet read and resolves measured overhead", async () => {
    setPool(CLAUDIA_MINT, 6, SOL_MINT, 9);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.positionAmounts = { x: "0", y: "1000000000" };
    state.nativeLamports = 2_000_000_000n;
    state.onSendRaw = () => {
      state.nativeLamports = 996_000_000n; // 1 SOL deposit + 0.004 SOL fee
      // First post-entry native read lags the confirmed tx and returns the
      // pre-entry balance → zero SOL spend → would previously null overhead.
      state.staleNativeReturn = 2_000_000_000;
      state.staleNativeReadsRemaining = 1;
    };
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(enterEffect(100, "y"));
      expect(result.depositMode).toBe("single-sided-y");
      expect(state.staleNativeReadsRemaining).toBe(0);
      expect(result.entryOverheadUsd).not.toBeNull();
      expect(result.entryOverheadUsd ?? 0).toBeCloseTo(0.4, 6);
    } finally {
      restore();
    }
  });

  it("counts a legacy-only balance exactly once across both token-program reads", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    const LEGACY_ONLY = new PublicKey(new Uint8Array(32).fill(11)).toBase58();
    state.tokenLegacy = new Map([[LEGACY_ONLY, 5_000_000n]]);
    state.token2022 = new Map();
    const amount = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getTokenBalance(LEGACY_ONLY);
      }),
    );
    expect(amount).toBe(5_000_000n);
  });

  it("counts a Token-2022-only balance exactly once across both token-program reads", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    const TOKEN2022_ONLY = new PublicKey(new Uint8Array(32).fill(12)).toBase58();
    state.tokenLegacy = new Map();
    state.token2022 = new Map([[TOKEN2022_ONLY, 7_000_000n]]);
    const amount = await runWithAdapter(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.getTokenBalance(TOKEN2022_ONLY);
      }),
    );
    expect(amount).toBe(7_000_000n);
  });

  it("returns null (never 0) when SOL price is missing for a non-SOL pool entry", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.nativeLamports = 2_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 250_000_000n],
      [USDC_MINT, 150_000_000n],
    ]);
    state.onSendRaw = () => {
      state.nativeLamports = 1_996_000_000n;
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 150_000_000n],
        [USDC_MINT, 100_000_000n],
      ]);
    };
    // Leg prices resolve for entry sizing, SOL is absent (rent/fee unpriceable).
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1 });
    try {
      const result = await runWithAdapter(enterEffect(100));
      expect(result.entryOverheadUsd).toBeNull();
    } finally {
      restore();
    }
  });

  it("returns null (never 0) when a pre-entry SPL leg snapshot fails", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.nativeLamports = 2_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 250_000_000n],
      [USDC_MINT, 150_000_000n],
    ]);
    state.onSendRaw = () => {
      state.nativeLamports = 1_996_000_000n;
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 150_000_000n],
        [USDC_MINT, 100_000_000n],
      ]);
    };
    const accountsSpy = vi.spyOn(Connection.prototype, "getTokenAccountsByOwner");
    const baseImpl = accountsSpy.getMockImplementation();
    if (!baseImpl) throw new Error("expected token-account mock");
    let programReads = 0;
    accountsSpy.mockImplementation((owner, filter) => {
      // SAFETY: web3's TokenAccountsFilter carries the optional mint pubkey.
      const mint = (filter as { readonly mint?: PublicKey }).mint;
      if (mint === undefined) {
        programReads += 1;
        // readEntryBalances reads both mints across both programs (4 calls);
        // fail the pre-snapshot refresh (calls 5+) while pre state is current.
        if (programReads >= 5 && state.nativeLamports === 2_000_000_000n) {
          return Promise.reject(new Error("token account read failed"));
        }
      }
      return baseImpl(owner, filter);
    });
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(enterEffect(100));
      expect(result.entryOverheadUsd).toBeNull();
    } finally {
      restore();
    }
  });
});

describe("exit wallet-delta snapshot", () => {
  it("includes the native rent refund on a non-SOL pool and subtracts matching overhead", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.positionAmounts = { x: "100000000", y: "50000000" };
    state.nativeLamports = 1_000_000_000n;
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 0n],
      [USDC_MINT, 0n],
    ]);
    state.onRemoveLiquidity = () => {
      state.nativeLamports = 1_010_000_000n; // +0.01 SOL rent refund
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 100_000_000n],
        [USDC_MINT, 50_000_000n],
      ]);
    };
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.exitPosition(POOL_ADDRESS, POSITION_ADDRESS, {
            entryOverheadUsd: 1,
          });
        }),
        { stablecoinMints: new Set([USDC_MINT]) },
      );
      expect(result.withdrawnXAtomic).toBe("100000000");
      expect(result.withdrawnYAtomic).toBe("50000000");
      // 50 CLAUDIA + 50 USDC + 1 rent refund = 101 gross; minus 1 overhead = 100.
      expect(result.grossWithdrawnUsd).toBeCloseTo(101, 6);
      expect(result.withdrawnUsd).toBeCloseTo(100, 6);
      expect(result.directLegProceedsUsd).toBeCloseTo(51, 6);
      expect(result.entryOverheadUsd).toBeCloseTo(1, 6);
    } finally {
      restore();
    }
  });

  it("nulls gross when the non-SOL native rent read is missing (both-legs-or-NULL)", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.positionAmounts = { x: "100000000", y: "50000000" };
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 100_000_000n],
      [USDC_MINT, 50_000_000n],
    ]);
    vi.spyOn(Connection.prototype, "getBalance").mockRejectedValue(
      new Error("RPC request timeout after 15s"),
    );
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.exitPosition(POOL_ADDRESS, POSITION_ADDRESS);
        }),
      );
      expect(result.withdrawnUsd).toBeNull();
      expect(result.grossWithdrawnUsd).toBeNull();
    } finally {
      restore();
    }
  });

  it("retries a post-close 429 on the native balance read instead of zeroing the direct leg", async () => {
    setPool(CLAUDIA_MINT, 6, USDC_MINT, 6);
    currentFake = installFakeDlmm();
    installRpcMocks();
    state.positionAmounts = { x: "100000000", y: "50000000" };
    state.tokenLegacy = new Map([
      [CLAUDIA_MINT, 0n],
      [USDC_MINT, 0n],
    ]);
    state.nativeLamports = 1_000_000_000n;
    let closed = false;
    let failedPostCloseOnce = false;
    state.onRemoveLiquidity = () => {
      closed = true;
      state.nativeLamports = 1_010_000_000n; // +0.01 SOL rent refund
      state.tokenLegacy = new Map([
        [CLAUDIA_MINT, 100_000_000n],
        [USDC_MINT, 50_000_000n],
      ]);
    };
    const balanceSpy = vi.spyOn(Connection.prototype, "getBalance");
    balanceSpy.mockImplementation(async () => {
      if (closed && !failedPostCloseOnce) {
        failedPostCloseOnce = true;
        throw Object.assign(new Error("429 Too Many Requests"), { code: 429 });
      }
      return Number(state.nativeLamports);
    });
    const restore = mockPrices({ [CLAUDIA_MINT]: 0.5, [USDC_MINT]: 1, [SOL_MINT]: 100 });
    try {
      const result = await runWithAdapter(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          return yield* adapter.exitPosition(POOL_ADDRESS, POSITION_ADDRESS);
        }),
        { stablecoinMints: new Set([USDC_MINT]) },
      );
      expect(result.withdrawnXAtomic).toBe("100000000");
      expect(result.withdrawnYAtomic).toBe("50000000");
      // Native rent refund was recovered after retrying the 429 (not zeroed).
      expect(result.directLegProceedsUsd).toBeCloseTo(51, 6);
    } finally {
      state.onRemoveLiquidity = null;
      restore();
    }
  });
});
