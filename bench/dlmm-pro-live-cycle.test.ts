import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { defaultAppConfig } from "./helpers.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  createMetadataDlmmProLivePositionStore,
  runDlmmProLiveCycle,
  type DlmmProLiveCycleConfig,
  type DlmmProLiveCycleDeps,
  type DlmmProLiveCycleOutcome,
  type DlmmProLiveEntryCandidate,
  type DlmmProLivePositionRecord,
  type DlmmProLivePositionStore,
} from "../engine/dlmm-pro-live-cycle.js";
import { dlmmProLive, type DlmmProLiveAdapter } from "../engine/dlmm-pro-live.js";
import { runDlmmProLiveCycleHook } from "../engine/cycle/dlmm-pro-live-cycle-hook.js";
import { LocalKeypairSigner } from "../engine/signer-service.js";
import type { VenueLiveGateInput } from "../engine/venue-execution.js";
import type {
  DlmmProBuiltTransaction,
  DlmmProLimitOrderRead,
  DlmmProPoolRead,
  DlmmProPositionRead,
  DlmmProSdkPort,
} from "../engine/venues/dlmm-pro-sdk-port.js";

const DPRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const DPRO_REG_PROG_ID = "regUFehW9oycnaV2auYyfqyYjKG1W1uLNT7rtUeemQr";
const UNKNOWN_PROGRAM_ID = Keypair.generate().publicKey.toBase58();
const FAKE_POOL = "FakeDlmmProLivePool11111111111111111111111";
const FAKE_POSITION = "FakeDlmmProLivePosition111111111111111111";
const FAKE_NFT = "FakeDlmmProLiveNft11111111111111111111111";
const FAKE_NFT_ACCOUNT = "FakeDlmmProLiveNftAccount111111111111111";
const FAKE_LIMIT_ORDER = "FakeDlmmProLiveLimitOrder111111111111111";
const FAKE_MINT_X = "FakeDlmmProLiveMintX1111111111111111111111";
const FAKE_MINT_Y = "FakeDlmmProLiveMintY1111111111111111111111";
const FAKE_STABLE = "FakeDlmmProLiveStable11111111111111111111";
const OWNER_KEYPAIR = Keypair.generate();
const OWNER_ADDRESS = OWNER_KEYPAIR.publicKey.toBase58();
const NOW = 1_800_000_000_000;

const REF = {
  kind: "position-nft",
  venue: "meteora-dlmm-pro",
  poolAddress: FAKE_POOL,
  positionPubKey: FAKE_POSITION,
  nftMint: FAKE_NFT,
  nftTokenAccount: FAKE_NFT_ACCOUNT,
} as const;

const LIVE_GATE: VenueLiveGateInput = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
};

interface FakePrices {
  x: number | null;
  y: number | null;
  sol: number | null;
}

interface FakePortOptions {
  readonly pool?: DlmmProPoolRead;
  readonly position?: DlmmProPositionRead | null;
  readonly prices?: FakePrices;
  readonly failPositionRead?: boolean;
  readonly unknownProgramOnOpen?: boolean;
  readonly unknownProgramOnClose?: boolean;
  readonly limitOrder?: DlmmProLimitOrderRead | null;
}

interface FakePort {
  port: DlmmProSdkPort;
  readonly calls: Array<{ method: string; input: unknown }>;
  readonly sent: Transaction[];
  readonly prices: FakePrices;
  readonly tokenAtomic: Map<string, bigint>;
  readonly solLamports: { current: bigint };
  position: DlmmProPositionRead | null;
  limitOrder: DlmmProLimitOrderRead | null;
  failPositionRead: boolean;
  callsTo: (method: string) => Array<{ method: string; input: unknown }>;
}

const ACTION_CODE = {
  "open-position": 1,
  "remove-liquidity": 3,
  "claim-fee": 4,
  "close-position": 6,
  "cancel-limit-order": 11,
  "close-limit-order": 12,
} as const;

function poolRead(overrides: Partial<DlmmProPoolRead> = {}): DlmmProPoolRead {
  return {
    poolAddress: FAKE_POOL,
    tokenX: {
      mint: FAKE_MINT_X,
      decimals: 9,
      tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    },
    tokenY: {
      mint: FAKE_MINT_Y,
      decimals: 6,
      tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    },
    tickSpacing: 10,
    tickCurrentId: 0,
    sqrtPriceAtomic: "18446744073709551616",
    liquidityAtomic: "5000000",
    isActivated: true,
    addLiquidityEnabled: true,
    removeLiquidityEnabled: true,
    claimFeesEnabled: true,
    closePositionEnabled: true,
    activationWhitelist: { required: false, addLiquidity: null, removeLiquidity: null },
    circuitBreaker: { initialized: false, disabledActionsMask: "0" },
    tokenBadges: { requiredMints: [], presentMints: [] },
    rewardMints: [],
    hasLiquidityMining: false,
    ...overrides,
  };
}

function positionRead(overrides: Partial<DlmmProPositionRead> = {}): DlmmProPositionRead {
  return {
    nftMint: FAKE_NFT,
    positionAddress: FAKE_POSITION,
    nftAccount: FAKE_NFT_ACCOUNT,
    poolAddress: FAKE_POOL,
    ownerAddress: OWNER_ADDRESS,
    layoutVersion: 1,
    tickLowerId: -1000,
    tickUpperId: 1000,
    slots: [
      {
        index: 0,
        tickLowerId: -1000,
        tickUpperId: 1000,
        liquidityAtomic: "1000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
      },
    ],
    liquidityAtomic: "1000000",
    feeXAtomic: "0",
    feeYAtomic: "0",
    principalXAtomic: "125000000",
    principalYAtomic: "12500000",
    rewards: [],
    permanentLockedAtomic: "0",
    vestingLockedAtomic: "0",
    ...overrides,
  };
}

function limitOrderRead(overrides: Partial<DlmmProLimitOrderRead> = {}): DlmmProLimitOrderRead {
  return {
    poolAddress: FAKE_POOL,
    limitOrderAddress: FAKE_LIMIT_ORDER,
    nftMint: FAKE_NFT,
    nftAccount: FAKE_NFT_ACCOUNT,
    ownerAddress: OWNER_ADDRESS,
    tokenXMint: FAKE_MINT_X,
    tokenYMint: FAKE_MINT_Y,
    isAskSide: true,
    lowerTickId: 10,
    upperTickId: 20,
    depositedAtomic: "1000000",
    remainingAtomic: "1000000",
    filledAtomic: "0",
    filled: false,
    cancelled: false,
    activeTickCount: 2,
    ticks: [
      {
        tickId: 10,
        isAsk: true,
        depositedAtomic: "500000",
        remainingAtomic: "500000",
        filledAtomic: "0",
      },
      {
        tickId: 20,
        isAsk: true,
        depositedAtomic: "500000",
        remainingAtomic: "500000",
        filledAtomic: "0",
      },
    ],
    ...overrides,
  };
}

// oxlint-disable-next-line complexity -- deterministic fake port: one branch per SDK method.
function createFakePort(options: FakePortOptions = {}): FakePort {
  const calls: Array<{ method: string; input: unknown }> = [];
  const sent: Transaction[] = [];
  const tokenAtomic = new Map<string, bigint>([
    [FAKE_MINT_X, 0n],
    [FAKE_MINT_Y, 0n],
  ]);
  const solLamports = { current: 10_000_000_000n };
  let txCounter = 0;
  const state: FakePort = {
    port: dlmmProLive.createUnavailableSdkPort(),
    calls,
    sent,
    prices: options.prices ?? { x: 100, y: 1, sol: 100 },
    tokenAtomic,
    solLamports,
    position: options.position === undefined ? positionRead() : options.position,
    limitOrder: options.limitOrder ?? null,
    failPositionRead: options.failPositionRead === true,
    callsTo: (method) => calls.filter((call) => call.method === method),
  };
  const pool = options.pool ?? poolRead();

  function built(
    action: keyof typeof ACTION_CODE,
    extraSigners: ReadonlyArray<PublicKey> = [],
    programId: string = DPRO_PROGRAM_ID,
  ): DlmmProBuiltTransaction {
    const keys = [
      { pubkey: OWNER_KEYPAIR.publicKey, isSigner: true, isWritable: true },
      ...extraSigners.map((pubkey) => ({ pubkey, isSigner: true, isWritable: true })),
    ];
    return {
      action,
      feePayer: OWNER_ADDRESS,
      instructions: [
        new TransactionInstruction({
          keys,
          programId: new PublicKey(programId),
          data: Buffer.from([ACTION_CODE[action]]),
        }),
        new TransactionInstruction({
          keys: [],
          programId: new PublicKey(DPRO_REG_PROG_ID),
          data: Buffer.from([ACTION_CODE[action]]),
        }),
      ],
    };
  }

  // oxlint-disable-next-line complexity -- deterministic fake: one balance effect per action code.
  function recordSend(transaction: Transaction): string {
    sent.push(transaction);
    const code = transaction.instructions[0]?.data[0] ?? 0;
    const position = state.position;
    if (code === ACTION_CODE["remove-liquidity"] && position !== null) {
      tokenAtomic.set(
        FAKE_MINT_X,
        (tokenAtomic.get(FAKE_MINT_X) ?? 0n) + BigInt(position.principalXAtomic ?? "0"),
      );
      tokenAtomic.set(
        FAKE_MINT_Y,
        (tokenAtomic.get(FAKE_MINT_Y) ?? 0n) + BigInt(position.principalYAtomic ?? "0"),
      );
    }
    if (code === ACTION_CODE["claim-fee"] && position !== null) {
      tokenAtomic.set(
        FAKE_MINT_X,
        (tokenAtomic.get(FAKE_MINT_X) ?? 0n) + BigInt(position.feeXAtomic),
      );
      tokenAtomic.set(
        FAKE_MINT_Y,
        (tokenAtomic.get(FAKE_MINT_Y) ?? 0n) + BigInt(position.feeYAtomic),
      );
    }
    if (code === ACTION_CODE["close-position"]) solLamports.current += 3_000_000n;
    txCounter += 1;
    return `fake-live-tx-${txCounter}`;
  }

  const port: DlmmProSdkPort = {
    async readPool(poolAddress) {
      calls.push({ method: "readPool", input: poolAddress });
      return pool;
    },
    async readPosition(input) {
      calls.push({ method: "readPosition", input });
      if (state.failPositionRead) throw new Error("fake port: position read failed");
      return state.position;
    },
    async getLatestBlockhash() {
      return "11111111111111111111111111111111";
    },
    async sendAndConfirmTransaction(transaction) {
      calls.push({ method: "sendAndConfirmTransaction", input: transaction });
      return recordSend(transaction);
    },
    async getNativeSolLamports() {
      return solLamports.current;
    },
    async getTokenAtomic(mint) {
      return tokenAtomic.get(mint) ?? 0n;
    },
    async buildOpenPosition(input) {
      calls.push({ method: "buildOpenPosition", input });
      return {
        open: built(
          "open-position",
          [new PublicKey(input.nftMint)],
          options.unknownProgramOnOpen === true ? UNKNOWN_PROGRAM_ID : DPRO_PROGRAM_ID,
        ),
        add: built("open-position"),
        positionAddress: FAKE_POSITION,
        nftAccount: FAKE_NFT_ACCOUNT,
      };
    },
    async buildOpenMultiRangePosition() {
      throw new Error("fake port: not used");
    },
    async buildIncreasePosition() {
      throw new Error("fake port: not used");
    },
    async buildAddMultiRangeLiquidity() {
      throw new Error("fake port: not used");
    },
    async buildDecreasePosition() {
      throw new Error("fake port: not used");
    },
    async buildRemoveMultiRangeLiquidity() {
      throw new Error("fake port: not used");
    },
    async buildClaimFees(input) {
      calls.push({ method: "buildClaimFees", input });
      const transactions: DlmmProBuiltTransaction[] = [];
      if (BigInt(input.position.feeXAtomic) > 0n || BigInt(input.position.feeYAtomic) > 0n) {
        transactions.push(built("claim-fee"));
      }
      return { transactions };
    },
    async buildClosePosition(input) {
      calls.push({ method: "buildClosePosition", input });
      return {
        remove:
          BigInt(input.position.liquidityAtomic) > 0n
            ? built(
                "remove-liquidity",
                [],
                options.unknownProgramOnClose === true ? UNKNOWN_PROGRAM_ID : DPRO_PROGRAM_ID,
              )
            : null,
        close: built("close-position"),
      };
    },
    async readLimitOrder(input) {
      calls.push({ method: "readLimitOrder", input });
      return state.limitOrder;
    },
    async buildOpenLimitOrder() {
      throw new Error("fake port: not used");
    },
    async buildCancelLimitOrder(input) {
      calls.push({ method: "buildCancelLimitOrder", input });
      return built("cancel-limit-order");
    },
    async buildCloseLimitOrder(input) {
      calls.push({ method: "buildCloseLimitOrder", input });
      return built("close-limit-order");
    },
  };
  state.port = port;
  return state;
}

function makeAdapter(fake: FakePort, gate: VenueLiveGateInput = LIVE_GATE): DlmmProLiveAdapter {
  return dlmmProLive.createAdapter({
    port: fake.port,
    gate,
    signer: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
    ownerAddress: OWNER_ADDRESS,
    priceUsd: async (mint) => {
      if (mint === FAKE_MINT_X) return fake.prices.x;
      if (mint === FAKE_MINT_Y) return fake.prices.y;
      if (mint === FAKE_STABLE) return 1;
      return null;
    },
    solPriceUsd: async () => fake.prices.sol,
    stablecoinMints: new Set([FAKE_STABLE]),
  });
}

interface MemoryStore extends DlmmProLivePositionStore {
  readonly rows: DlmmProLivePositionRecord[];
}

function memoryStore(initial: ReadonlyArray<DlmmProLivePositionRecord> = []): MemoryStore {
  const rows = [...initial];
  return {
    rows,
    list: () => Effect.succeed([...rows]),
    put: (record) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.positionId === record.positionId);
        if (index >= 0) rows[index] = record;
        else rows.push(record);
      }),
  };
}

function cycleConfig(overrides: Partial<DlmmProLiveCycleConfig> = {}): DlmmProLiveCycleConfig {
  return {
    gate: LIVE_GATE,
    maxSizeUsd: 25,
    maxOpenPositions: 1,
    maxPositionsPerToken: 0,
    stablecoinMints: new Set([FAKE_STABLE]),
    minTvlUsd: 20_000,
    minFeeAprPct: 50,
    minPoolAgeHours: 24,
    takeProfitPct: 0.1,
    stopLossPct: 0.15,
    trailingStopPct: 0,
    maxHoldMs: 12 * 3_600_000,
    rangeHalfWidthPct: 0.15,
    slippageBps: 100,
    limitUnwind: null,
    ...overrides,
  };
}

function candidate(overrides: Partial<DlmmProLiveEntryCandidate> = {}): DlmmProLiveEntryCandidate {
  return {
    poolAddress: FAKE_POOL,
    tokenXMint: FAKE_MINT_X,
    tokenYMint: FAKE_MINT_Y,
    tokenXDecimals: 9,
    tokenYDecimals: 6,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
    priceNative: 100,
    tickSpacing: 10,
    currentTick: 0,
    expectedFeeAprPct: 900,
    tvlUsd: 50_000,
    poolAgeHours: 48,
    isActivated: true,
    actionsDisabled: false,
    actionFlags: { addLiquidity: true, removeLiquidity: true, swap: true },
    safety: {
      blacklisted: false,
      verifiedX: true,
      verifiedY: true,
      freezeDisabledX: true,
      freezeDisabledY: true,
      hasWarning: null,
    },
    supportsNativeLimitOrders: true,
    ...overrides,
  };
}

function liveRecord(overrides: Partial<DlmmProLivePositionRecord> = {}): DlmmProLivePositionRecord {
  return {
    positionId: FAKE_POSITION,
    reference: REF,
    poolAddress: FAKE_POOL,
    tokenXMint: FAKE_MINT_X,
    tokenYMint: FAKE_MINT_Y,
    tokenXDecimals: 9,
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entrySolPriceUsd: 100,
    tickSpacing: 10,
    lowerTick: -1000,
    upperTick: 1000,
    amountXAtomic: "125000000",
    amountYAtomic: "12500000",
    depositedUsd: 25,
    entryOverheadUsd: 0.05,
    openedAtMs: NOW - 60_000,
    peakEquityUsd: null,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    limitUnwind: null,
    lastReadFailedAtMs: null,
    consecutiveReadFailures: 0,
    closedAtMs: null,
    closeReason: null,
    realizedPnlUsd: null,
    realizedPnlSol: null,
    ...overrides,
  };
}

function deps(input: {
  readonly store: MemoryStore;
  readonly adapter: DlmmProLiveAdapter;
  readonly fake: FakePort;
  readonly config?: Partial<DlmmProLiveCycleConfig>;
  readonly candidates?: ReadonlyArray<DlmmProLiveEntryCandidate>;
  readonly requestedSizeUsd?: number;
  readonly existingOpenPositions?: ReadonlyArray<{
    readonly tokenXMint?: string | null | undefined;
    readonly tokenYMint?: string | null | undefined;
  }>;
  readonly warnings?: string[];
  readonly limitUnwindPort?: DlmmProSdkPort | null;
  readonly limitUnwindSigner?: DlmmProLiveCycleDeps["limitUnwindSigner"];
}): DlmmProLiveCycleDeps {
  const pricesUsd = new Map<string, number>();
  if (input.fake.prices.x !== null) pricesUsd.set(FAKE_MINT_X, input.fake.prices.x);
  if (input.fake.prices.y !== null) pricesUsd.set(FAKE_MINT_Y, input.fake.prices.y);
  return {
    nowMs: NOW,
    config: cycleConfig(input.config),
    adapter: input.adapter,
    store: input.store,
    candidates: input.candidates ?? [candidate()],
    requestedSizeUsd: input.requestedSizeUsd ?? 100,
    existingOpenPositions: input.existingOpenPositions ?? [],
    pricesUsd,
    solPriceUsd: input.fake.prices.sol,
    estimateCloseCostsUsd: () => 0,
    limitUnwindPort: input.limitUnwindPort ?? null,
    limitUnwindSigner: input.limitUnwindSigner ?? null,
    ownerAddress: OWNER_ADDRESS,
    onWarning: (message) => {
      (input.warnings ?? []).push(message);
    },
  };
}

async function run(input: Parameters<typeof deps>[0]): Promise<DlmmProLiveCycleOutcome> {
  return Effect.runPromise(runDlmmProLiveCycle(deps(input)));
}

describe("DLMM Pro live cycle: default OFF and paper safety", () => {
  it("executes zero ENTERs and makes zero venue calls with an empty book", async () => {
    const fake = createFakePort();
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: { gate: { ...LIVE_GATE, enabled: false } },
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("DLMM_PRO_LIVE_ENABLED=false");
    expect(fake.calls).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  });

  it("the runtime hook is a strict no-op when disabled with an empty persisted book", async () => {
    let pricesRead = false;
    let writes = 0;
    let reads = 0;
    const db = {
      getMetadataByPrefix: () => {
        reads += 1;
        return Effect.succeed(new Map<string, string>());
      },
      setMetadata: () => {
        writes += 1;
        return Effect.void;
      },
    };
    const config = defaultAppConfig({
      dlmmProLiveEnabled: false,
      paperTrading: false,
      walletPrivateKey: "",
    });
    const hookInput = {
      config,
      db,
      prices: {
        getTokenPrices: () => {
          pricesRead = true;
          return Effect.succeed({});
        },
      },
      market: null,
      trackedPositions: [],
    };
    const first = await Effect.runPromise(runDlmmProLiveCycleHook(hookInput));
    const second = await Effect.runPromise(runDlmmProLiveCycleHook(hookInput));
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(pricesRead).toBe(false);
    expect(writes).toBe(0);
    // The empty/disabled book is cached after the first read.
    expect(reads).toBe(1);
  });

  it("the runtime hook is a strict no-op in paper mode with an empty book, even with the live flag on", async () => {
    let pricesRead = false;
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: true,
          paperTrading: true,
          walletPrivateKey: "unused-in-paper",
        }),
        db: {
          getMetadataByPrefix: () => Effect.succeed(new Map<string, string>()),
          setMetadata: () => Effect.void,
        },
        prices: {
          getTokenPrices: () => {
            pricesRead = true;
            return Effect.succeed({});
          },
        },
        market: null,
        trackedPositions: [],
      }),
    );
    expect(outcome).toBeNull();
    expect(pricesRead).toBe(false);
  });

  it("runs the enabled hook with an empty book without any venue call", async () => {
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: true,
          paperTrading: false,
          walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
          solanaRpcUrl: "http://127.0.0.1:8899",
          dlmmProPaperTopK: 5,
        }),
        db: {
          getMetadataByPrefix: () => Effect.succeed(new Map<string, string>()),
          setMetadata: () => Effect.void,
        },
        prices: {
          getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 100 }),
        },
        market: null,
        trackedPositions: [],
      }),
    );
    expect(outcome?.ran).toBe(true);
    expect(outcome?.enters).toHaveLength(0);
    expect(outcome?.exits).toHaveLength(0);
  });

  it("refuses live ENTERs fail-closed in paper mode", async () => {
    const fake = createFakePort();
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: { gate: { ...LIVE_GATE, paperTrading: true } },
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("paper mode");
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
  });
});

describe("DLMM Pro live cycle: canary caps", () => {
  it("clamps a requested $150 ticket down to $25", async () => {
    const fake = createFakePort();
    const store = memoryStore();
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, requestedSizeUsd: 150 });
    expect(outcome.enters).toHaveLength(1);
    expect(outcome.enters[0]?.ticketUsd).toBe(25);
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]?.depositedUsd).toBe(25);
    expect(fake.callsTo("buildOpenPosition")[0]?.input).toMatchObject({
      amountXAtomic: "125000000",
      amountYAtomic: "12625000",
    });
  });

  it("blocks a second open position when DLMM_PRO_LIVE_MAX_OPEN_POSITIONS=1", async () => {
    const fake = createFakePort();
    const store = memoryStore();
    const second = candidate({
      poolAddress: "FakeDlmmProLivePool22222222222222222222222",
      expectedFeeAprPct: 800,
    });
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      candidates: [candidate({ expectedFeeAprPct: 1200 }), second],
    });
    expect(outcome.enters).toHaveLength(1);
    expect(outcome.refusedEnters.some((row) => row.reason.includes("[canary-cap]"))).toBe(true);
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(1);
  });

  it("honours MAX_POSITIONS_PER_TOKEN across the live book", async () => {
    const fake = createFakePort();
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: { maxPositionsPerToken: 1 },
      existingOpenPositions: [{ tokenXMint: FAKE_MINT_X, tokenYMint: FAKE_STABLE }],
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[token-position-cap]");
  });

  it("refuses a pool below the paper-lane admission floors", async () => {
    const outcome = await run({
      store: memoryStore(),
      adapter: makeAdapter(createFakePort()),
      fake: createFakePort(),
      candidates: [candidate({ expectedFeeAprPct: 10 })],
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[admission]");
  });

  it("refuses a blacklisted or freeze-locked unverified pool", async () => {
    const blacklisted = await run({
      store: memoryStore(),
      adapter: makeAdapter(createFakePort()),
      fake: createFakePort(),
      candidates: [
        candidate({
          safety: {
            blacklisted: true,
            verifiedX: true,
            verifiedY: true,
            freezeDisabledX: true,
            freezeDisabledY: true,
            hasWarning: null,
          },
        }),
      ],
    });
    expect(blacklisted.refusedEnters[0]?.reason).toContain("[blacklist]");

    const frozen = await run({
      store: memoryStore(),
      adapter: makeAdapter(createFakePort()),
      fake: createFakePort(),
      candidates: [
        candidate({
          safety: {
            blacklisted: false,
            verifiedX: false,
            verifiedY: true,
            freezeDisabledX: false,
            freezeDisabledY: true,
            hasWarning: null,
          },
        }),
      ],
    });
    expect(frozen.refusedEnters[0]?.reason).toContain("[freeze-screen]");
  });
});

describe("DLMM Pro live cycle: EXIT sovereignty and settlement", () => {
  it("still reconciles and closes a live position after the flag is turned OFF", async () => {
    const fake = createFakePort({
      position: positionRead({ principalXAtomic: "100000000", principalYAtomic: "10000000" }),
    });
    const store = memoryStore([liveRecord()]);
    const outcome = await run({
      store,
      adapter: makeAdapter(fake, { ...LIVE_GATE, enabled: false }),
      fake,
      config: { gate: { ...LIVE_GATE, enabled: false } },
      candidates: [candidate()],
    });
    expect(outcome.exits).toHaveLength(1);
    expect(outcome.exits[0]?.reason).toBe("stop-loss");
    expect(outcome.exits[0]?.realizedPnlUsd).not.toBeNull();
    expect(outcome.enters).toHaveLength(0);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
    expect(store.rows[0]?.closeReason).toBe("stop-loss");
    expect(store.rows[0]?.realizedPnlSol).not.toBeNull();
  });

  it("never soft-closes on an unreadable read and marks the row read-failed", async () => {
    const fake = createFakePort({ failPositionRead: true });
    const store = memoryStore([liveRecord()]);
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      candidates: [candidate()],
    });
    expect(outcome.reconcile.unreadable).toBe(1);
    expect(outcome.exits).toHaveLength(0);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(0);
    expect(store.rows[0]?.closedAtMs).toBeNull();
    expect(store.rows[0]?.lastReadFailedAtMs).toBe(NOW);
    expect(store.rows[0]?.consecutiveReadFailures).toBe(1);
  });

  it("closes a confirmed-absent position with NULL realized (never a fabricated 0)", async () => {
    const fake = createFakePort({ position: null });
    const store = memoryStore([liveRecord()]);
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(outcome.reconcile.absent).toBe(1);
    expect(outcome.exits[0]?.reason).toBe("reconciled-absent");
    expect(outcome.exits[0]?.realizedPnlUsd).toBeNull();
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
    expect(store.rows[0]?.realizedPnlUsd).toBeNull();
    expect(store.rows[0]?.realizedPnlSol).toBeNull();
    expect(fake.callsTo("buildClosePosition")).toHaveLength(0);
  });

  it("records NULL realized when either withdrawn leg is unpriceable", async () => {
    const fake = createFakePort({
      prices: { x: null, y: 1, sol: 100 },
      position: positionRead({ principalXAtomic: "100000000", principalYAtomic: "10000000" }),
    });
    const store = memoryStore([liveRecord({ openedAtMs: NOW - 13 * 3_600_000 })]);
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(outcome.exits[0]?.reason).toBe("timebox");
    expect(outcome.exits[0]?.realizedPnlUsd).toBeNull();
    expect(store.rows[0]?.realizedPnlUsd).toBeNull();
    expect(store.rows[0]?.realizedPnlSol).toBeNull();
  });

  it("rejects a non-allowlisted program on an ENTER instruction", async () => {
    const fake = createFakePort({ unknownProgramOnOpen: true });
    const store = memoryStore();
    const outcome = await run({ store, adapter: makeAdapter(fake), fake });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[enter-failed]");
    expect(outcome.refusedEnters[0]?.reason.toLowerCase()).toContain("signer allowlist");
    expect(store.rows).toHaveLength(0);
  });

  it("keeps a position open when an EXIT instruction uses a non-allowlisted program", async () => {
    const fake = createFakePort({ unknownProgramOnClose: true });
    const store = memoryStore([liveRecord({ openedAtMs: NOW - 13 * 3_600_000 })]);
    const warnings: string[] = [];
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      warnings,
      candidates: [candidate()],
    });
    expect(outcome.exits).toHaveLength(0);
    expect(outcome.warnings.some((line) => line.includes("[exit-failed]"))).toBe(true);
    expect(store.rows[0]?.closedAtMs).toBeNull();
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe("DLMM Pro live cycle: native limit-order unwind", () => {
  it("cancels a timed-out limit order and falls back to the market exit", async () => {
    const fake = createFakePort({
      pool: poolRead({ tickCurrentId: -2000 }),
      limitOrder: limitOrderRead(),
    });
    const store = memoryStore([
      liveRecord({
        openedAtMs: NOW - 13 * 3_600_000,
        limitUnwind: { startedAtMs: NOW - 31 * 60_000, order: limitOrderRead() },
      }),
    ]);
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: {
        maxHoldMs: 12 * 3_600_000,
        limitUnwind: {
          enabled: true,
          overrides: { enabled: true, maxTimeoutMs: 30 * 60_000 },
          estimatedTakerImpactBps: 50,
          baseFeeRateBps: 0,
          relistGasCostUsd: 0.001,
        },
      },
      limitUnwindPort: fake.port,
      limitUnwindSigner: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
      candidates: [],
    });
    expect(fake.callsTo("buildCancelLimitOrder")).toHaveLength(1);
    expect(fake.callsTo("buildCloseLimitOrder")).toHaveLength(1);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    expect(outcome.exits).toHaveLength(1);
    expect(outcome.exits[0]?.limitOrder).toBe("cancelled");
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
  });
});

describe("DLMM Pro live cycle: persistence", () => {
  it("writes and reads one metadata row per position", async () => {
    const metadata = new Map<string, string>();
    const db = {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix)))),
      setMetadata: (key: string, value: string) => {
        metadata.set(key, value);
        return Effect.void;
      },
    };
    const store = createMetadataDlmmProLivePositionStore(db);
    await Effect.runPromise(store.put(liveRecord()));
    const rows = await Effect.runPromise(store.list());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.positionId).toBe(FAKE_POSITION);
    expect(metadata.has(`dlmm-pro-live-position:${FAKE_POSITION}`)).toBe(true);
  });
});
