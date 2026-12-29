import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import bs58 from "bs58";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { defaultAppConfig } from "./helpers.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  createMetadataDlmmProLiveEnterBackoffStore,
  type DlmmProLiveEnterBackoffRecord,
  type DlmmProLiveEnterBackoffStore,
} from "../engine/dlmm-pro-live-enter-backoff.js";
import {
  createMetadataDlmmProLiveEntryIntentStore,
  createMetadataDlmmProLivePositionStore,
  runDlmmProLiveCycle,
  type DlmmProLiveCycleConfig,
  type DlmmProLiveCycleDeps,
  type DlmmProLiveCycleOutcome,
  type DlmmProLiveEntryCandidate,
  type DlmmProLiveEntryIntentStore,
  type DlmmProLivePositionRecord,
  type DlmmProLivePositionStore,
} from "../engine/dlmm-pro-live-cycle.js";
import {
  dlmmProLive,
  type DlmmProLiveAdapter,
  type DlmmProLiveDeps,
  type DlmmProLiveEntryIntent,
} from "../engine/dlmm-pro-live.js";
import { runDlmmProLiveCycleHook } from "../engine/cycle/dlmm-pro-live-cycle-hook.js";
import type { DlmmProPoolObservation } from "../engine/contracts/market-and-external.js";
import { rpcFetchWithDeadline, type RpcFetch } from "../engine/rpc-request-deadline.js";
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
  /** Throw this exact error from every position read (SDK-absence tests). */
  readonly positionReadError?: Error;
  readonly unknownProgramOnOpen?: boolean;
  readonly unknownProgramOnClose?: boolean;
  readonly limitOrder?: DlmmProLimitOrderRead | null;
  /** Throw when the OPEN transaction is handed to the sender (never records it). */
  readonly failOpenSend?: boolean;
  /** Throw when the ADD-liquidity transaction is handed to the sender. */
  readonly failAddSend?: boolean;
  /** Throw when the final close tx is sent, AFTER a successful liquidity removal. */
  readonly failCloseSend?: boolean;
  /** Throw from `buildClosePosition` (entry-intent cleanup failure test). */
  readonly failCloseBuild?: boolean;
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
  readonly positionReadError: Error | null;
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
    // A live canary wallet holds quote currency (SOL/USDC), not a newly
    // discovered memecoin: entry funding is now pre-checked, so the default
    // fake wallet is funded on both legs and tests that exercise a shortfall
    // zero the relevant leg explicitly.
    [FAKE_MINT_X, 100_000_000_000n],
    [FAKE_MINT_Y, 100_000_000_000n],
  ]);
  const solLamports = { current: 10_000_000_000n };
  let txCounter = 0;
  let openSentInPlan = 0;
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
    positionReadError: options.positionReadError ?? null,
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
      if (state.positionReadError !== null) throw state.positionReadError;
      if (state.failPositionRead) throw new Error("fake port: position read failed");
      return state.position;
    },
    async getLatestBlockhash() {
      return "11111111111111111111111111111111";
    },
    async waitForPositionAccount() {
      return true;
    },
    async sendAndConfirmTransaction(transaction) {
      calls.push({ method: "sendAndConfirmTransaction", input: transaction });
      const code = transaction.instructions[0]?.data[0] ?? 0;
      if (code === ACTION_CODE["open-position"]) {
        const isOpenSend = openSentInPlan === 0;
        openSentInPlan += 1;
        if (isOpenSend && options.failOpenSend === true) {
          throw new Error("fake port: open send failed");
        }
        if (!isOpenSend && options.failAddSend === true) {
          throw new Error("fake port: add liquidity send failed");
        }
      }
      if (options.failCloseSend === true && code === ACTION_CODE["close-position"]) {
        throw new Error("fake port: close send failed");
      }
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
      openSentInPlan = 0;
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
      if (options.failCloseBuild === true) {
        throw new Error("close build failed: https://rpc.example/?api-key=supersecret123");
      }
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

function makeAdapter(
  fake: FakePort,
  gate: VenueLiveGateInput = LIVE_GATE,
  options: {
    readonly onEntryIntent?: DlmmProLiveDeps["onEntryIntent"];
    readonly now?: DlmmProLiveDeps["now"];
  } = {},
): DlmmProLiveAdapter {
  const base = {
    port: fake.port,
    gate,
    signer: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
    ownerAddress: OWNER_ADDRESS,
    priceUsd: async (mint: string) => {
      if (mint === FAKE_MINT_X) return fake.prices.x;
      if (mint === FAKE_MINT_Y) return fake.prices.y;
      if (mint === FAKE_STABLE) return 1;
      return null;
    },
    solPriceUsd: async () => fake.prices.sol,
    stablecoinMints: new Set([FAKE_STABLE]),
  };
  const withClock = options.now === undefined ? base : { ...base, now: options.now };
  return options.onEntryIntent === undefined
    ? dlmmProLive.createAdapter(withClock)
    : dlmmProLive.createAdapter({ ...withClock, onEntryIntent: options.onEntryIntent });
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

interface MemoryIntentStore extends DlmmProLiveEntryIntentStore {
  readonly rows: DlmmProLiveEntryIntent[];
}

function memoryIntents(initial: ReadonlyArray<DlmmProLiveEntryIntent> = []): MemoryIntentStore {
  const rows = [...initial];
  return {
    rows,
    list: () => Effect.succeed([...rows]),
    put: (intent) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.positionAddress === intent.positionAddress);
        if (index >= 0) rows[index] = intent;
        else rows.push(intent);
      }),
    remove: (positionAddress) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.positionAddress === positionAddress);
        if (index >= 0) rows.splice(index, 1);
      }),
  };
}

interface MemoryBackoffStore extends DlmmProLiveEnterBackoffStore {
  readonly rows: DlmmProLiveEnterBackoffRecord[];
}

function memoryBackoff(
  initial: ReadonlyArray<DlmmProLiveEnterBackoffRecord> = [],
): MemoryBackoffStore {
  const rows = [...initial];
  return {
    rows,
    list: () => Effect.succeed([...rows]),
    put: (record) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.poolAddress === record.poolAddress);
        if (index >= 0) rows[index] = record;
        else rows.push(record);
      }),
    remove: (poolAddress) =>
      Effect.sync(() => {
        const index = rows.findIndex((row) => row.poolAddress === poolAddress);
        if (index >= 0) rows.splice(index, 1);
      }),
  };
}

function intentFor(
  positionAddress: string = FAKE_POSITION,
  overrides: Partial<DlmmProLiveEntryIntent> = {},
): DlmmProLiveEntryIntent {
  return {
    poolAddress: FAKE_POOL,
    nftMint: FAKE_NFT,
    positionAddress,
    nftAccount: FAKE_NFT_ACCOUNT,
    recordedAtMs: NOW,
    ...overrides,
  };
}

function poolObservation(overrides: Partial<DlmmProPoolObservation> = {}): DlmmProPoolObservation {
  return {
    protocol: "dlmm-pro",
    venue: "meteora-dlmm-pro",
    poolAddress: FAKE_POOL,
    pairName: "FAKE/SOL",
    tokenX: { mint: FAKE_MINT_X, symbol: "FAKE", decimals: 9 },
    tokenY: { mint: FAKE_MINT_Y, symbol: "SOL", decimals: 6 },
    priceNative: 100,
    currentTick: 0,
    tickSpacing: 10,
    spacingBps: 10,
    tvlUsd: 50_000,
    volume24hUsd: 100_000,
    fees24hUsd: 1_000,
    feeSchedule: null,
    activationTimeMs: NOW - 48 * 3_600_000,
    isActive: true,
    actionFlags: { addLiquidity: true, removeLiquidity: true, swap: true },
    safety: {
      blacklisted: false,
      verifiedX: true,
      verifiedY: true,
      freezeDisabledX: true,
      freezeDisabledY: true,
    },
    circuitBreakerTripped: false,
    actionsDisabled: false,
    poolEnterEligibility: { eligible: true, reasons: [] },
    supportsNativeLimitOrders: true,
    feePctNow: null,
    expectedAverageFeePct: null,
    expectedFeeAprPct: 900,
    expectedFees24hUsd: null,
    tokenXPriceUsd: 100,
    tokenYPriceUsd: 1,
    poolCreatedAtMs: NOW - 48 * 3_600_000,
    poolAgeHours: 48,
    observedAt: NOW,
    holdHorizonMs: 3_600_000,
    statsSource: "dlmm-pro-api",
    warnings: [],
    ...overrides,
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
    enterPauseReason: null,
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
    currentValueUsd: null,
    unclaimedFeesUsd: null,
    entryOverheadUsd: 0.05,
    openedAtMs: NOW - 60_000,
    peakEquityUsd: null,
    priorFeesUsd: 0,
    priorRewardsUsd: 0,
    limitUnwind: null,
    pendingLimitOrderCleanup: null,
    priorClaimUnpriced: false,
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
  readonly entryIntents?: DlmmProLiveEntryIntentStore;
  readonly enterBackoff?: DlmmProLiveEnterBackoffStore;
  readonly nowMs?: number;
}): DlmmProLiveCycleDeps {
  const pricesUsd = new Map<string, number>();
  if (input.fake.prices.x !== null) pricesUsd.set(FAKE_MINT_X, input.fake.prices.x);
  if (input.fake.prices.y !== null) pricesUsd.set(FAKE_MINT_Y, input.fake.prices.y);
  return {
    nowMs: input.nowMs ?? NOW,
    config: cycleConfig(input.config),
    adapter: input.adapter,
    store: input.store,
    entryIntents: input.entryIntents ?? memoryIntents(),
    enterBackoff: input.enterBackoff,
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

function memoryMetadataDb() {
  const metadata = new Map<string, string>();
  return {
    metadata,
    db: {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix)))),
      setMetadata: (key: string, value: string) => {
        metadata.set(key, value);
        return Effect.void;
      },
      deleteMetadata: (key: string) => {
        metadata.delete(key);
        return Effect.void;
      },
    },
  };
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
      deleteMetadata: () => Effect.void,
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
      enterPauseReason: null,
      onOpenExposure: () => {},
    };
    const first = await Effect.runPromise(runDlmmProLiveCycleHook(hookInput));
    const second = await Effect.runPromise(runDlmmProLiveCycleHook(hookInput));
    expect(first).toBeNull();
    expect(second).toBeNull();
    expect(pricesRead).toBe(false);
    expect(writes).toBe(0);
    // The empty/disabled book is cached after the first read (positions +
    // entry intents are two separate metadata queries).
    expect(reads).toBe(2);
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
          deleteMetadata: () => Effect.void,
        },
        prices: {
          getTokenPrices: () => {
            pricesRead = true;
            return Effect.succeed({});
          },
        },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        onOpenExposure: () => {},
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
          deleteMetadata: () => Effect.void,
        },
        prices: {
          getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 100 }),
        },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        onOpenExposure: () => {},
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

describe("DLMM Pro live cycle: SOL-funded single-sided entries", () => {
  const SOL_QUOTE = {
    tokenYMint: SOL_MINT,
    tokenYDecimals: 9,
    tokenYPriceUsd: 100,
  } as const;

  function solPool(): DlmmProPoolRead {
    return poolRead({
      tokenY: { mint: SOL_MINT, decimals: 9, tokenProgram: TOKEN_PROGRAM_ID.toBase58() },
    });
  }

  it("plans a single-sided Y band strictly below market for a SOL-quoted pool", async () => {
    const fake = createFakePort({
      pool: solPool(),
      position: positionRead({
        tickLowerId: -3020,
        tickUpperId: -10,
        principalXAtomic: "0",
        principalYAtomic: "250000000",
      }),
    });
    const store = memoryStore();
    const baseAdapter = makeAdapter(fake);
    let requestedBase: string | null = null;
    const adapter: DlmmProLiveAdapter = {
      ...baseAdapter,
      openPosition: async (request) => {
        requestedBase = request.base;
        return baseAdapter.openPosition(request);
      },
    };
    const outcome = await run({
      store,
      adapter,
      fake,
      candidates: [candidate(SOL_QUOTE)],
      requestedSizeUsd: 25,
    });
    expect(outcome.enters).toHaveLength(1);
    expect(outcome.enters[0]?.ticketUsd).toBe(25);
    expect(outcome.refusedEnters).toHaveLength(0);
    expect(requestedBase).toBe("y");
    // SAFETY: `buildOpenPosition` receives exactly these scalar fields from
    // `DlmmProSdkPort.buildOpenPosition`; the fake port records the input as-is.
    const build = fake.callsTo("buildOpenPosition")[0]?.input as {
      readonly tickLowerId: number;
      readonly tickUpperId: number;
      readonly amountXAtomic: string;
      readonly amountYAtomic: string;
    };
    // 25 USD / 100 USD-per-SOL = 0.25 SOL, deposited as 100% token Y.
    expect(build.amountXAtomic).toBe("0");
    expect(build.amountYAtomic).toBe("250000000");
    // Strictly below the active tick (0) with a full spacing gap and a
    // spacing-aligned, non-empty band.
    expect(build.tickUpperId).toBeLessThan(0);
    expect(Math.abs(build.tickUpperId % 10)).toBe(0);
    expect(build.tickLowerId).toBeLessThan(build.tickUpperId);
    expect(Math.abs(build.tickLowerId % 10)).toBe(0);
    expect(store.rows[0]?.lowerTick).toBe(build.tickLowerId);
    expect(store.rows[0]?.upperTick).toBe(build.tickUpperId);
    expect(store.rows[0]?.amountXAtomic).toBe("0");
    expect(store.rows[0]?.amountYAtomic).toBe("250000000");
    expect(store.rows[0]?.depositedUsd).toBeCloseTo(25);
  });

  it("refuses an underfunded SOL-quote entry before persisting an entry intent", async () => {
    const fake = createFakePort({ pool: solPool() });
    // 0.1 SOL cannot cover the 0.25 SOL deposit or the 0.05 SOL reserve.
    fake.solLamports.current = 100_000_000n;
    const intents = memoryIntents();
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake, LIVE_GATE, {
        onEntryIntent: async (intent) => {
          await Effect.runPromise(intents.put(intent));
        },
      }),
      fake,
      candidates: [candidate(SOL_QUOTE)],
      entryIntents: intents,
      requestedSizeUsd: 25,
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[insufficient-balance]");
    expect(outcome.refusedEnters[0]?.reason).toContain("native SOL");
    expect(intents.rows).toHaveLength(0);
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("refuses a non-SOL quote candidate without the quote balance instead of burning an intent", async () => {
    const fake = createFakePort();
    fake.tokenAtomic.set(FAKE_MINT_Y, 0n);
    const intents = memoryIntents();
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake, LIVE_GATE, {
        onEntryIntent: async (intent) => {
          await Effect.runPromise(intents.put(intent));
        },
      }),
      fake,
      candidates: [candidate()],
      entryIntents: intents,
      requestedSizeUsd: 25,
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[insufficient-balance]");
    expect(outcome.refusedEnters[0]?.reason).toContain("token Y");
    expect(intents.rows).toHaveLength(0);
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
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
    // Auditable close components: gross = $20 token legs + $0.30 rent refund,
    // direct leg = the native SOL subset, close costs = the modeled $0 the
    // adapter was debited, signatures = the measured close txs.
    expect(store.rows[0]).toMatchObject({
      grossWithdrawnUsd: expect.closeTo(20.3, 6),
      directLegProceedsUsd: expect.closeTo(0.3, 6),
      closeCostsUsd: 0,
    });
    expect(store.rows[0]?.closeTxSignatures).toEqual(expect.any(Array));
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
    // No local close was measured: never fabricate close components.
    expect(store.rows[0]?.grossWithdrawnUsd).toBeNull();
    expect(store.rows[0]?.directLegProceedsUsd).toBeNull();
    expect(store.rows[0]?.closeCostsUsd).toBeNull();
    expect(store.rows[0]?.closeTxSignatures).toBeNull();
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

describe("DLMM Pro live cycle: wallet safety pause", () => {
  it("blocks live ENTERs under an active pause while a capital-protection EXIT still runs", async () => {
    const enterFake = createFakePort();
    const enterStore = memoryStore();
    const enterOutcome = await run({
      store: enterStore,
      adapter: makeAdapter(enterFake),
      fake: enterFake,
      config: { enterPauseReason: "Wallet safety pause active: daily_drawdown" },
    });
    expect(enterOutcome.enters).toHaveLength(0);
    expect(enterOutcome.refusedEnters[0]?.reason).toContain("[safety-pause]");
    expect(enterOutcome.refusedEnters[0]?.reason).toContain("Wallet safety pause active");
    expect(enterFake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(enterStore.rows).toHaveLength(0);

    const exitFake = createFakePort({
      position: positionRead({ principalXAtomic: "100000000", principalYAtomic: "10000000" }),
    });
    const exitStore = memoryStore([liveRecord()]);
    const exitOutcome = await run({
      store: exitStore,
      adapter: makeAdapter(exitFake),
      fake: exitFake,
      config: { enterPauseReason: "Wallet safety pause active: daily_drawdown" },
      candidates: [],
    });
    expect(exitOutcome.exits).toHaveLength(1);
    expect(exitOutcome.exits[0]?.reason).toBe("stop-loss");
    expect(exitStore.rows[0]?.closedAtMs).toBe(NOW);
  });

  it("the runtime hook skips discovery and ENTER under an active pause", async () => {
    let marketCalls = 0;
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: true,
          paperTrading: false,
          walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
          solanaRpcUrl: "http://127.0.0.1:8899",
        }),
        db: {
          getMetadataByPrefix: () => Effect.succeed(new Map<string, string>()),
          setMetadata: () => Effect.void,
          deleteMetadata: () => Effect.void,
        },
        prices: { getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 100 }) },
        market: {
          getPool: () => Effect.succeed(null),
          getTopPools: () => {
            marketCalls += 1;
            return Effect.succeed([]);
          },
        },
        trackedPositions: [],
        enterPauseReason: "Wallet safety pause active: daily_drawdown",
        onOpenExposure: () => {},
      }),
    );
    expect(outcome?.enters).toHaveLength(0);
    expect(marketCalls).toBe(0);
  });

  it("the runtime hook exposes open live legs to the classic per-token cap", async () => {
    const metadata = new Map<string, string>();
    const db = {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix)))),
      setMetadata: (key: string, value: string) => {
        metadata.set(key, value);
        return Effect.void;
      },
      deleteMetadata: (key: string) => {
        metadata.delete(key);
        return Effect.void;
      },
    };
    await Effect.runPromise(createMetadataDlmmProLivePositionStore(db).put(liveRecord()));
    let exposure: ReadonlyArray<{ tokenXMint: string; tokenYMint: string }> = [];
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        // No wallet key: the hook returns before any signer/RPC construction,
        // but the persisted book has already been exposed.
        config: defaultAppConfig({
          dlmmProLiveEnabled: true,
          paperTrading: false,
          walletPrivateKey: "",
        }),
        db,
        prices: { getTokenPrices: () => Effect.succeed({}) },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        onOpenExposure: (legs) => {
          exposure = legs;
        },
      }),
    );
    expect(outcome?.skipReason).toContain("no wallet key");
    expect(exposure).toEqual([{ tokenXMint: FAKE_MINT_X, tokenYMint: FAKE_MINT_Y }]);
  });
});

describe("DLMM Pro live cycle: RPC request deadline", () => {
  it("aborts a stalled request at the deadline and preserves the caller signal", async () => {
    const hanging: RpcFetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal ?? null;
        if (signal === null) return;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const bounded = rpcFetchWithDeadline(5, hanging);
    await expect(bounded("http://127.0.0.1:1")).rejects.toBeTruthy();

    const controller = new AbortController();
    controller.abort();
    const captured: AbortSignal[] = [];
    const capture: RpcFetch = async (_input, init) => {
      const signal = init?.signal ?? null;
      if (signal !== null) captured.push(signal);
      return new Response("ok");
    };
    const boundedCapture = rpcFetchWithDeadline(5_000, capture);
    await boundedCapture("http://127.0.0.1:1", { signal: controller.signal });
    expect(captured[0]?.aborted).toBe(true);
  });

  it("preserves a Request's own abort signal alongside the deadline", async () => {
    const controller = new AbortController();
    const captured: AbortSignal[] = [];
    const capture: RpcFetch = async (_input, init) => {
      const signal = init?.signal ?? null;
      if (signal !== null) captured.push(signal);
      return new Response("ok");
    };
    const bounded = rpcFetchWithDeadline(5_000, capture);
    const request = new Request("http://127.0.0.1:1", { signal: controller.signal });
    await bounded(request);
    // Deadline-only would replace the Request's signal at the fetch boundary.
    expect(captured[0]?.aborted).toBe(false);
    controller.abort();
    expect(captured[0]?.aborted).toBe(true);
  });
});

describe("DLMM Pro live cycle: unreadable pending fees", () => {
  it("never treats null pending fees as $0 equity (no false stop-loss) but keeps the timebox", async () => {
    const fake = createFakePort({
      position: positionRead({
        principalXAtomic: "1000000",
        principalYAtomic: "1000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
      }),
    });
    const adapter: DlmmProLiveAdapter = {
      ...makeAdapter(fake),
      getClaimableFeesUsd: async () => null,
    };
    const store = memoryStore([liveRecord({ openedAtMs: NOW - 60_000 })]);
    const first = await run({ store, adapter, fake, candidates: [] });
    expect(first.exits).toHaveLength(0);
    expect(store.rows[0]?.closedAtMs).toBeNull();

    store.rows[0] = liveRecord({ openedAtMs: NOW - 13 * 3_600_000 });
    const second = await run({ store, adapter, fake, candidates: [] });
    expect(second.exits).toHaveLength(1);
    expect(second.exits[0]?.reason).toBe("timebox");
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
  });
});

describe("DLMM Pro live cycle: native order cleanup retention", () => {
  it("persists an unresolved order after the market fallback and retries it next cycle", async () => {
    const fake = createFakePort({
      pool: poolRead({ tickCurrentId: -2000 }),
      limitOrder: limitOrderRead(),
    });
    const store = memoryStore([
      liveRecord({
        openedAtMs: NOW - 13 * 3_600_000,
        limitUnwind: { startedAtMs: NOW - 60_000, order: limitOrderRead() },
      }),
    ]);
    const limitUnwind = {
      enabled: true,
      overrides: { enabled: true, maxTimeoutMs: 30 * 60_000 },
      estimatedTakerImpactBps: 50,
      baseFeeRateBps: 0,
      relistGasCostUsd: 0.001,
    } as const;

    // No port available: the LP exits to market, the native order stays owed.
    const first = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: { limitUnwind },
      candidates: [],
    });
    expect(first.exits).toHaveLength(1);
    expect(first.exits[0]?.reason).toBe("timebox");
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
    expect(store.rows[0]?.pendingLimitOrderCleanup?.order.limitOrderAddress).toBe(FAKE_LIMIT_ORDER);
    expect(fake.callsTo("buildCancelLimitOrder")).toHaveLength(0);

    // Next cycle: cleanup is retried independently of the closed LP row.
    const second = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: { limitUnwind },
      limitUnwindPort: fake.port,
      limitUnwindSigner: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
      candidates: [],
    });
    expect(second.reconcile.checked).toBe(0);
    expect(fake.callsTo("buildCancelLimitOrder")).toHaveLength(1);
    expect(fake.callsTo("buildCloseLimitOrder")).toHaveLength(1);
    expect(store.rows[0]?.pendingLimitOrderCleanup).toBeNull();
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
  });
});

describe("DLMM Pro live cycle: executed deposit basis", () => {
  it("records the executed principal value, not the requested ticket", async () => {
    const fake = createFakePort({
      position: positionRead({ principalXAtomic: "62500000", principalYAtomic: "6250000" }),
    });
    const store = memoryStore();
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, requestedSizeUsd: 100 });
    expect(outcome.enters).toHaveLength(1);
    expect(outcome.enters[0]?.ticketUsd).toBe(25);
    expect(store.rows[0]?.amountXAtomic).toBe("62500000");
    expect(store.rows[0]?.amountYAtomic).toBe("6250000");
    // 0.0625 X * $100 + 6.25 Y * $1 = $12.50 executed vs the $25 ticket.
    expect(store.rows[0]?.depositedUsd).toBeCloseTo(12.5);
  });
});

describe("DLMM Pro live cycle: unconditional unwind management", () => {
  it("cancels a timed-out persisted unwind even with no new exit signal", async () => {
    const fake = createFakePort({
      pool: poolRead({ tickCurrentId: -2000 }),
      position: positionRead({
        principalXAtomic: "100000000",
        principalYAtomic: "16000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
      }),
      limitOrder: limitOrderRead(),
    });
    const store = memoryStore([
      liveRecord({
        openedAtMs: NOW - 60_000,
        limitUnwind: { startedAtMs: NOW - 31 * 60_000, order: limitOrderRead() },
      }),
    ]);
    const limitUnwind = {
      enabled: true,
      overrides: { enabled: true, maxTimeoutMs: 30 * 60_000 },
      estimatedTakerImpactBps: 50,
      baseFeeRateBps: 0,
      relistGasCostUsd: 0.001,
    } as const;
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: { limitUnwind },
      limitUnwindPort: fake.port,
      limitUnwindSigner: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
      candidates: [],
    });
    expect(outcome.exits).toHaveLength(1);
    expect(outcome.exits[0]?.reason).toBe("limit-unwind");
    expect(outcome.exits[0]?.limitOrder).toBe("cancelled");
    expect(fake.callsTo("buildCancelLimitOrder")).toHaveLength(1);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
  });

  it("holds a persisted unwind that is still inside its window", async () => {
    const fake = createFakePort({
      pool: poolRead({ tickCurrentId: -2000 }),
      position: positionRead({
        principalXAtomic: "100000000",
        principalYAtomic: "16000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
      }),
      limitOrder: limitOrderRead(),
    });
    const store = memoryStore([
      liveRecord({
        openedAtMs: NOW - 60_000,
        limitUnwind: { startedAtMs: NOW - 5 * 60_000, order: limitOrderRead() },
      }),
    ]);
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      config: {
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
    expect(outcome.exits).toHaveLength(0);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(0);
    expect(store.rows[0]?.closedAtMs).toBeNull();
    expect(store.rows[0]?.limitUnwind?.startedAtMs).toBe(NOW - 5 * 60_000);
  });
});

describe("DLMM Pro live cycle: completed claims across failed close retries", () => {
  it("persists fees claimed before a failed removal and credits them exactly once", async () => {
    const feePosition = positionRead({
      feeXAtomic: "1000",
      feeYAtomic: "2000",
      principalXAtomic: "100000000",
      principalYAtomic: "10000000",
    });
    const fake = createFakePort({ position: feePosition, unknownProgramOnClose: true });
    const store = memoryStore([liveRecord()]);
    const first = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(first.exits).toHaveLength(0);
    expect(first.warnings.some((line) => line.includes("[exit-failed]"))).toBe(true);
    const expectedFees = (1000 / 1e9) * 100 + (2000 / 1e6) * 1;
    expect(store.rows[0]?.closedAtMs).toBeNull();
    expect(store.rows[0]?.priorFeesUsd).toBeCloseTo(expectedFees);
    expect(fake.callsTo("buildClaimFees")).toHaveLength(1);

    // Retry with the claim already landed: no second claim, and the persisted
    // prior fees stay inside the realized identity.
    const retryFake = createFakePort({
      position: positionRead({
        feeXAtomic: "0",
        feeYAtomic: "0",
        principalXAtomic: "100000000",
        principalYAtomic: "10000000",
      }),
    });
    const second = await run({
      store,
      adapter: makeAdapter(retryFake),
      fake: retryFake,
      candidates: [],
    });
    expect(retryFake.callsTo("buildClaimFees")).toHaveLength(0);
    expect(second.exits).toHaveLength(1);
    expect(second.exits[0]?.reason).toBe("stop-loss");
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
    // $20 gross + $0.30 rent refund - $0.05 overhead + $0.0021 prior fees
    // - $25 basis - $0 modeled close costs.
    expect(store.rows[0]?.realizedPnlUsd).toBeCloseTo(-4.7479, 4);
    expect(store.rows[0]?.realizedPnlSol).not.toBeNull();
  });
});

describe("DLMM Pro live cycle: recoverable entry intents", () => {
  it("persists the intent before the first open transaction and clears it after the record write", async () => {
    const fake = createFakePort();
    const intents = memoryIntents();
    let intentsAtFirstSend = -1;
    const originalSend = fake.port.sendAndConfirmTransaction;
    fake.port.sendAndConfirmTransaction = async (transaction) => {
      if (intentsAtFirstSend < 0) intentsAtFirstSend = intents.rows.length;
      return originalSend(transaction);
    };
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake, LIVE_GATE, {
        onEntryIntent: async (intent) => {
          await Effect.runPromise(intents.put(intent));
        },
      }),
      fake,
      entryIntents: intents,
    });
    expect(outcome.enters).toHaveLength(1);
    expect(intentsAtFirstSend).toBe(1);
    expect(intents.rows.length).toBe(0);
    expect(store.rows).toHaveLength(1);
  });

  it("refuses the open before any transaction when the intent cannot be persisted", async () => {
    const fake = createFakePort();
    const outcome = await run({
      store: memoryStore(),
      adapter: makeAdapter(fake, LIVE_GATE, {
        onEntryIntent: async () => {
          throw new Error("db down");
        },
      }),
      fake,
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("entry intent could not be persisted");
    expect(fake.sent).toHaveLength(0);
  });

  it("closes and clears a zero-liquidity orphan intent instead of blocking ENTER forever", async () => {
    const intents = memoryIntents([intentFor()]);
    const fake = createFakePort({
      position: positionRead({
        slots: [
          {
            index: 0,
            tickLowerId: -1000,
            tickUpperId: 1000,
            liquidityAtomic: "0",
            feeXAtomic: "0",
            feeYAtomic: "0",
          },
        ],
        liquidityAtomic: "0",
        principalXAtomic: "0",
        principalYAtomic: "0",
      }),
    });
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      entryIntents: intents,
      candidates: [],
    });
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    // Only the close tx: a zero-liquidity orphan has nothing to remove/claim.
    expect(fake.sent).toHaveLength(1);
    expect(intents.rows).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
    expect(
      outcome.warnings.some((line) => line.includes("[entry-intent] recovered unfinished entry")),
    ).toBe(true);
    expect(outcome.refusedEnters.every((row) => !row.reason.includes("[entry-intent]"))).toBe(true);
  });

  it("logs a redacted warning when the orphan close fails instead of swallowing it", async () => {
    const intents = memoryIntents([intentFor()]);
    const fake = createFakePort({ failCloseBuild: true });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await run({
        store: memoryStore(),
        adapter: makeAdapter(fake),
        fake,
        entryIntents: intents,
      });
      expect(intents.rows).toHaveLength(1);
      expect(outcome.enters).toHaveLength(0);
      expect(outcome.refusedEnters[0]?.reason).toContain("[entry-intent]");
      const logged = warnSpy.mock.calls.find((args) =>
        String(args[0]).includes("failed to close orphaned entry intent position"),
      );
      expect(logged).toBeDefined();
      const rendered = JSON.stringify(logged);
      expect(rendered).toContain(FAKE_POSITION);
      expect(rendered).toContain("close build failed");
      expect(rendered).toContain("[REDACTED]");
      expect(rendered).not.toContain("supersecret123");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("closes a persisted partial entry and blocks ENTER while it stays unresolved", async () => {
    const intents = memoryIntents([intentFor()]);
    const fake = createFakePort();
    const store = memoryStore();
    const recovered = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      entryIntents: intents,
      candidates: [],
    });
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    expect(intents.rows.length).toBe(0);
    expect(store.rows).toHaveLength(0);
    expect(recovered.warnings.some((line) => line.includes("[entry-intent]"))).toBe(true);

    const blockedIntents = memoryIntents([intentFor()]);
    const blockedFake = createFakePort({ unknownProgramOnClose: true });
    const blocked = await run({
      store: memoryStore(),
      adapter: makeAdapter(blockedFake),
      fake: blockedFake,
      entryIntents: blockedIntents,
    });
    expect(blocked.enters).toHaveLength(0);
    expect(blocked.refusedEnters[0]?.reason).toContain("[entry-intent]");
    expect(blockedFake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(blockedIntents.rows.length).toBe(1);
  });

  it("closes and clears the entry intent when openPosition lands but addLiquidity fails", async () => {
    const intents = memoryIntents();
    const fake = createFakePort({
      failAddSend: true,
      position: positionRead({
        slots: [
          {
            index: 0,
            tickLowerId: -1000,
            tickUpperId: 1000,
            liquidityAtomic: "0",
            feeXAtomic: "0",
            feeYAtomic: "0",
          },
        ],
        liquidityAtomic: "0",
        principalXAtomic: "0",
        principalYAtomic: "0",
      }),
    });
    const store = memoryStore();
    const outcome = await run({
      store,
      adapter: makeAdapter(fake, LIVE_GATE, {
        onEntryIntent: async (intent) => {
          await Effect.runPromise(intents.put(intent));
        },
        now: () => NOW,
      }),
      fake,
      entryIntents: intents,
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters.some((row) => row.reason.includes("addLiquidity failed"))).toBe(
      true,
    );
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(1);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    expect(intents.rows).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
    expect(
      outcome.warnings.some((line) => line.includes("[entry-intent] recovered unfinished entry")),
    ).toBe(true);
  });

  it("backs off repeated ENTER failures on one pool instead of retrying every cycle", async () => {
    let clockNow = NOW;
    const fake = createFakePort({ failOpenSend: true, position: null });
    const intents = memoryIntents();
    const backoff = memoryBackoff();
    const adapter = makeAdapter(fake, LIVE_GATE, {
      onEntryIntent: async (intent) => {
        await Effect.runPromise(intents.put(intent));
      },
      now: () => clockNow,
    });
    const runAt = (nowMs: number) => {
      clockNow = nowMs;
      return Effect.runPromise(
        runDlmmProLiveCycle(
          deps({
            store: memoryStore(),
            adapter,
            fake,
            entryIntents: intents,
            enterBackoff: backoff,
            nowMs,
          }),
        ),
      );
    };

    const first = await runAt(NOW);
    expect(first.enters).toHaveLength(0);
    expect(backoff.rows).toHaveLength(1);
    expect(backoff.rows[0]?.consecutiveFailures).toBe(1);
    expect(backoff.rows[0]?.nextAttemptAtMs).toBe(NOW + 15 * 60_000);

    const sentBefore = fake.sent.length;
    const opensBefore = fake.callsTo("buildOpenPosition").length;
    const second = await runAt(NOW + 5 * 60_000);
    expect(second.enters).toHaveLength(0);
    expect(second.refusedEnters[0]?.reason).toContain("[enter-backoff]");
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(opensBefore);
    expect(fake.sent).toHaveLength(sentBefore);

    const third = await runAt(NOW + 15 * 60_000 + 1);
    expect(third.enters).toHaveLength(0);
    expect(third.refusedEnters.some((row) => row.reason.includes("[enter-failed]"))).toBe(true);
    expect(backoff.rows[0]?.consecutiveFailures).toBe(2);
    expect(backoff.rows[0]?.nextAttemptAtMs).toBe(NOW + 15 * 60_000 + 1 + 30 * 60_000);
  });
});

describe("DLMM Pro live cycle: confirmed account absence", () => {
  it("treats the pinned SDK's missing-account error as absent, not unreadable", async () => {
    const fake = createFakePort({
      positionReadError: new Error("Account not found: FakeDlmmProLivePosition111111111111111111"),
    });
    const store = memoryStore([liveRecord()]);
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(outcome.reconcile.absent).toBe(1);
    expect(outcome.reconcile.unreadable).toBe(0);
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
    expect(store.rows[0]?.closeReason).toBe("reconciled-absent");
    expect(store.rows[0]?.realizedPnlUsd).toBeNull();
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

  it("writes and removes one metadata row per entry intent", async () => {
    const metadata = new Map<string, string>();
    const db = {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix)))),
      setMetadata: (key: string, value: string) => {
        metadata.set(key, value);
        return Effect.void;
      },
      deleteMetadata: (key: string) => {
        metadata.delete(key);
        return Effect.void;
      },
    };
    const store = createMetadataDlmmProLiveEntryIntentStore(db);
    await Effect.runPromise(store.put(intentFor()));
    const rows = await Effect.runPromise(store.list());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.positionAddress).toBe(FAKE_POSITION);
    await Effect.runPromise(store.remove(FAKE_POSITION));
    expect(await Effect.runPromise(store.list())).toHaveLength(0);
    expect(metadata.size).toBe(0);
  });

  it("persists and clears a per-pool ENTER backoff record", async () => {
    const metadata = new Map<string, string>();
    const db = {
      getMetadataByPrefix: (prefix: string) =>
        Effect.succeed(new Map([...metadata.entries()].filter(([key]) => key.startsWith(prefix)))),
      setMetadata: (key: string, value: string) => {
        metadata.set(key, value);
        return Effect.void;
      },
      deleteMetadata: (key: string) => {
        metadata.delete(key);
        return Effect.void;
      },
    };
    const store = createMetadataDlmmProLiveEnterBackoffStore(db);
    await Effect.runPromise(
      store.put({
        poolAddress: FAKE_POOL,
        consecutiveFailures: 2,
        nextAttemptAtMs: NOW + 30 * 60_000,
      }),
    );
    const rows = await Effect.runPromise(store.list());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.consecutiveFailures).toBe(2);
    await Effect.runPromise(store.remove(FAKE_POOL));
    expect(await Effect.runPromise(store.list())).toHaveLength(0);
    expect(metadata.size).toBe(0);
  });
});

describe("DLMM Pro live cycle hook: review #6514927658 work detection", () => {
  it("does not cache an unreadable intent list as an empty book (retries the read)", async () => {
    let intentReads = 0;
    let failIntents = true;
    const db = {
      getMetadataByPrefix: (prefix: string) => {
        if (prefix.startsWith("dlmm-pro-live-entry-intent:")) {
          intentReads += 1;
          return failIntents
            ? Effect.fail(new Error("intent store down"))
            : Effect.succeed(new Map<string, string>());
        }
        return Effect.succeed(new Map<string, string>());
      },
      setMetadata: () => Effect.void,
      deleteMetadata: () => Effect.void,
    };
    const config = defaultAppConfig({
      dlmmProLiveEnabled: false,
      paperTrading: false,
      walletPrivateKey: "",
    });
    const exposures: Array<ReadonlyArray<{ tokenXMint: string; tokenYMint: string }>> = [];
    const input = {
      config,
      db,
      prices: { getTokenPrices: () => Effect.succeed({}) },
      market: null,
      trackedPositions: [],
      enterPauseReason: null,
      onOpenExposure: (legs: ReadonlyArray<{ tokenXMint: string; tokenYMint: string }>) => {
        exposures.push(legs);
      },
    };

    // First cycle: the book is readable and empty, the intent list is NOT. An
    // unreadable list may hide a funded partial entry: the hook must run (ENTER
    // blocked) instead of caching the book as empty.
    const first = await Effect.runPromise(runDlmmProLiveCycleHook(input));
    expect(first).not.toBeNull();
    expect(intentReads).toBe(1);
    expect(exposures[exposures.length - 1]).toEqual([]);

    // Storage recovered: the next cycle re-reads intents (no empty cache) and
    // only THEN may cache the verified-empty book.
    failIntents = false;
    const second = await Effect.runPromise(runDlmmProLiveCycleHook(input));
    expect(second).toBeNull();
    expect(intentReads).toBe(2);
  });

  it("keeps the hook active while a CLOSED row still owes native-order cleanup", async () => {
    const { metadata, db } = memoryMetadataDb();
    await Effect.runPromise(
      createMetadataDlmmProLivePositionStore(db).put(
        liveRecord({
          closedAtMs: NOW - 60_000,
          closeReason: "timebox",
          pendingLimitOrderCleanup: { order: limitOrderRead(), recordedAtMs: NOW - 60_000 },
        }),
      ),
    );
    const fake = createFakePort({ limitOrder: limitOrderRead() });
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        // Entry is OFF: the cleanup obligation alone must keep the lane active.
        config: defaultAppConfig({
          dlmmProLiveEnabled: false,
          paperTrading: false,
          walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
          solanaRpcUrl: "http://127.0.0.1:8899",
        }),
        db,
        prices: { getTokenPrices: () => Effect.succeed({}) },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        sdkPort: fake.port,
        onOpenExposure: () => {},
      }),
    );
    expect(outcome?.ran).toBe(true);
    expect(fake.callsTo("buildCancelLimitOrder")).toHaveLength(1);
    expect(fake.callsTo("buildCloseLimitOrder")).toHaveLength(1);
    const persisted = await Effect.runPromise(createMetadataDlmmProLivePositionStore(db).list());
    expect(persisted[0]?.closedAtMs).toBe(NOW - 60_000);
    expect(persisted[0]?.pendingLimitOrderCleanup).toBeNull();
    expect(metadata.size).toBe(1);
  });
});

describe("DLMM Pro live cycle hook: final cross-lane exposure", () => {
  it("publishes a same-cycle ENTER in the final exposure snapshot", async () => {
    const fake = createFakePort();
    const { db } = memoryMetadataDb();
    const exposures: Array<ReadonlyArray<{ tokenXMint: string; tokenYMint: string }>> = [];
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: true,
          paperTrading: false,
          walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
          solanaRpcUrl: "http://127.0.0.1:8899",
          dlmmProPaperTopK: 5,
        }),
        db,
        prices: {
          getTokenPrices: () =>
            Effect.succeed({ [SOL_MINT]: 100, [FAKE_MINT_X]: 100, [FAKE_MINT_Y]: 1 }),
        },
        market: {
          getPool: () => Effect.succeed(null),
          getTopPools: () => Effect.succeed([poolObservation()]),
        },
        trackedPositions: [],
        enterPauseReason: null,
        sdkPort: fake.port,
        onOpenExposure: (legs) => {
          exposures.push(legs);
        },
      }),
    );
    expect(outcome?.enters).toHaveLength(1);
    // Pre-operation snapshot was a verified-empty book; the FINAL publish must
    // include the position opened by the coordinator in this same cycle.
    expect(exposures[0]).toEqual([]);
    expect(exposures[exposures.length - 1]).toEqual([
      { tokenXMint: FAKE_MINT_X, tokenYMint: FAKE_MINT_Y },
    ]);
  });

  it("removes a same-cycle EXIT from the final exposure snapshot", async () => {
    const fake = createFakePort({
      position: positionRead({ principalXAtomic: "100000000", principalYAtomic: "10000000" }),
    });
    const { db } = memoryMetadataDb();
    await Effect.runPromise(createMetadataDlmmProLivePositionStore(db).put(liveRecord()));
    const exposures: Array<ReadonlyArray<{ tokenXMint: string; tokenYMint: string }>> = [];
    const outcome = await Effect.runPromise(
      runDlmmProLiveCycleHook({
        config: defaultAppConfig({
          dlmmProLiveEnabled: false,
          paperTrading: false,
          walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
          solanaRpcUrl: "http://127.0.0.1:8899",
        }),
        db,
        prices: { getTokenPrices: () => Effect.succeed({ [FAKE_MINT_X]: 100, [FAKE_MINT_Y]: 1 }) },
        market: null,
        trackedPositions: [],
        enterPauseReason: null,
        sdkPort: fake.port,
        onOpenExposure: (legs) => {
          exposures.push(legs);
        },
      }),
    );
    expect(outcome?.exits).toHaveLength(1);
    expect(exposures[0]).toEqual([{ tokenXMint: FAKE_MINT_X, tokenYMint: FAKE_MINT_Y }]);
    expect(exposures[exposures.length - 1]).toEqual([]);
  });

  it("keeps an unreadable initial book distinct from a verified-empty book", async () => {
    let failBook = true;
    const db = {
      getMetadataByPrefix: (prefix: string) =>
        failBook && prefix.startsWith("dlmm-pro-live-position:")
          ? Effect.fail(new Error("book read failed"))
          : Effect.succeed(new Map<string, string>()),
      setMetadata: () => Effect.void,
      deleteMetadata: () => Effect.void,
    };
    let exposure: ReadonlyArray<{ tokenXMint: string; tokenYMint: string }> | null = null;
    const input = {
      // Disabled lane: the verified-empty book is cached after the successful
      // read, which proves the second call reached the guard (not the fast path).
      config: defaultAppConfig({
        dlmmProLiveEnabled: false,
        paperTrading: false,
        walletPrivateKey: "",
      }),
      db,
      prices: { getTokenPrices: () => Effect.succeed({}) },
      market: null,
      trackedPositions: [],
      enterPauseReason: null,
      onOpenExposure: (legs: ReadonlyArray<{ tokenXMint: string; tokenYMint: string }>) => {
        exposure = legs;
      },
    };
    // Failed initial read: nothing is published, the snapshot stays UNKNOWN
    // (null) — never a fabricated empty book that would let the classic cap
    // admit a same-token ENTER.
    const first = await Effect.runPromise(runDlmmProLiveCycleHook(input));
    expect(first).toBeNull();
    expect(exposure).toBeNull();

    // The next successful (empty) read publishes the verified-empty snapshot.
    failBook = false;
    const second = await Effect.runPromise(runDlmmProLiveCycleHook(input));
    expect(second).toBeNull();
    expect(exposure).toEqual([]);
  });
});

describe("DLMM Pro live cycle hook: actionable warning logs", () => {
  function hookConfig(): ReturnType<typeof defaultAppConfig> {
    return defaultAppConfig({
      dlmmProLiveEnabled: false,
      paperTrading: false,
      walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
      solanaRpcUrl: "http://127.0.0.1:8899",
    });
  }

  function capturedWarnings(spy: {
    readonly mock: { readonly calls: ReadonlyArray<ReadonlyArray<unknown>> };
  }): string {
    return spy.mock.calls
      .map((args) => args.map((arg) => JSON.stringify(arg) ?? "").join(" "))
      .join("\n");
  }

  it("logs each cycle warning with URLs redacted", async () => {
    const fake = createFakePort({
      positionReadError: new Error(
        "read failed at https://rpc.example.invalid/path?api-key=secret",
      ),
    });
    const { db } = memoryMetadataDb();
    await Effect.runPromise(createMetadataDlmmProLivePositionStore(db).put(liveRecord()));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await Effect.runPromise(
        runDlmmProLiveCycleHook({
          config: hookConfig(),
          db,
          prices: { getTokenPrices: () => Effect.succeed({}) },
          market: null,
          trackedPositions: [],
          enterPauseReason: null,
          sdkPort: fake.port,
          onOpenExposure: () => {},
        }),
      );
      expect(outcome?.warnings.some((line) => line.includes("[read-failed]"))).toBe(true);
      const logged = capturedWarnings(warnSpy);
      expect(logged).toContain("DLMM Pro live cycle warning");
      expect(logged).toContain("[read-failed]");
      expect(logged).toContain("[redacted-url]");
      expect(logged).not.toContain("rpc.example.invalid");
      expect(logged).not.toContain("api-key");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs the exact executed-ENTER failure reason instead of only a count", async () => {
    const fake = createFakePort({
      pool: poolRead({
        tokenY: { mint: SOL_MINT, decimals: 9, tokenProgram: TOKEN_PROGRAM_ID.toBase58() },
      }),
    });
    // 0.1 SOL cannot fund a 0.25 SOL single-sided Y ticket + reserve.
    fake.solLamports.current = 100_000_000n;
    const { db } = memoryMetadataDb();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await Effect.runPromise(
        runDlmmProLiveCycleHook({
          config: defaultAppConfig({
            dlmmProLiveEnabled: true,
            paperTrading: false,
            walletPrivateKey: bs58.encode(OWNER_KEYPAIR.secretKey),
            solanaRpcUrl: "http://127.0.0.1:8899",
            dlmmProPaperTopK: 5,
          }),
          db,
          prices: {
            getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 100, [FAKE_MINT_X]: 100 }),
          },
          market: {
            getPool: () => Effect.succeed(null),
            getTopPools: () =>
              Effect.succeed([
                poolObservation({
                  tokenY: { mint: SOL_MINT, symbol: "SOL", decimals: 9 },
                  tokenYPriceUsd: 100,
                }),
              ]),
          },
          trackedPositions: [],
          enterPauseReason: null,
          sdkPort: fake.port,
          onOpenExposure: () => {},
        }),
      );
      expect(outcome?.enters).toHaveLength(0);
      expect(outcome?.refusedEnters[0]?.reason).toContain("[insufficient-balance]");
      const logged = capturedWarnings(warnSpy);
      expect(logged).toContain("DLMM Pro live cycle ENTER failed");
      expect(logged).toContain("[enter-failed]");
      expect(logged).toContain("[insufficient-balance]");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("caps warning echoes at five unique reasons and reports the omitted count", async () => {
    const fake = createFakePort({ positionReadError: new Error("read failed") });
    const { db } = memoryMetadataDb();
    const store = createMetadataDlmmProLivePositionStore(db);
    for (let index = 0; index < 6; index += 1) {
      await Effect.runPromise(store.put(liveRecord({ positionId: `FakeWarningPosition${index}` })));
    }
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const outcome = await Effect.runPromise(
        runDlmmProLiveCycleHook({
          config: hookConfig(),
          db,
          prices: { getTokenPrices: () => Effect.succeed({}) },
          market: null,
          trackedPositions: [],
          enterPauseReason: null,
          sdkPort: fake.port,
          onOpenExposure: () => {},
        }),
      );
      expect(outcome?.reconcile.unreadable).toBe(6);
      expect(outcome?.warnings).toHaveLength(6);
      const warningLines = warnSpy.mock.calls.filter((args) =>
        String(args[0]).endsWith("DLMM Pro live cycle warning"),
      );
      expect(warningLines).toHaveLength(5);
      const truncated = warnSpy.mock.calls.filter((args) =>
        String(args[0]).includes("warnings truncated"),
      );
      expect(truncated).toHaveLength(1);
      expect(JSON.stringify(truncated[0])).toContain('"omitted":1');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("DLMM Pro live cycle: unreadable intents are typed failures, not defects", () => {
  it("lets Effect.catch handle a malformed entry-intent row (no defect)", async () => {
    const db = {
      getMetadataByPrefix: (prefix: string) => {
        const rows = new Map<string, string>();
        rows.set(`${prefix}broken`, "{not json");
        return Effect.succeed(rows);
      },
      setMetadata: () => Effect.void,
      deleteMetadata: () => Effect.void,
    };
    const intents = createMetadataDlmmProLiveEntryIntentStore(db);
    const caught = await Effect.runPromise(
      intents.list().pipe(Effect.catch((error) => Effect.succeed(`caught:${error.message}`))),
    );
    expect(caught).toContain("caught:");
    expect(caught).toContain("persisted entry intent is unreadable");
  });

  it("lets Effect.catch handle a malformed position row (no defect)", async () => {
    const db = {
      getMetadataByPrefix: (prefix: string) => {
        const rows = new Map<string, string>();
        rows.set(`${prefix}broken`, "{not json");
        return Effect.succeed(rows);
      },
      setMetadata: () => Effect.void,
    };
    const store = createMetadataDlmmProLivePositionStore(db);
    const caught = await Effect.runPromise(
      store.list().pipe(Effect.catch((error) => Effect.succeed(`caught:${error.message}`))),
    );
    expect(caught).toContain("caught:");
    expect(caught).toContain("persisted row is unreadable");
  });

  it("blocks ENTER on an unreadable intent store while an exit still runs", async () => {
    const failingIntents: DlmmProLiveEntryIntentStore = {
      list: () => Effect.fail(new Error("intent store down")),
      put: () => Effect.void,
      remove: () => Effect.void,
    };
    const fake = createFakePort({
      position: positionRead({ principalXAtomic: "100000000", principalYAtomic: "10000000" }),
    });
    const store = memoryStore([liveRecord()]);
    const outcome = await run({
      store,
      adapter: makeAdapter(fake),
      fake,
      entryIntents: failingIntents,
    });
    expect(outcome.exits).toHaveLength(1);
    expect(outcome.exits[0]?.reason).toBe("stop-loss");
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[entry-intent]");
    expect(outcome.warnings.some((line) => line.includes("unreadable"))).toBe(true);
  });
});

describe("DLMM Pro live cycle: submitted entry-intent validity", () => {
  it("keeps a submitted-but-absent intent inside its blockhash window and blocks ENTER", async () => {
    const intents = memoryIntents([
      intentFor(FAKE_POSITION, {
        recordedAtMs: NOW - 10_000,
        submittedAtMs: NOW - 10_000,
        recentBlockhash: "11111111111111111111111111111111",
      }),
    ]);
    const fake = createFakePort({ position: null });
    const outcome = await run({
      store: memoryStore(),
      adapter: makeAdapter(fake),
      fake,
      entryIntents: intents,
    });
    expect(intents.rows).toHaveLength(1);
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters[0]?.reason).toContain("[entry-intent]");
    expect(outcome.refusedEnters[0]?.reason).toContain("blockhash validity window");
    expect(outcome.warnings.some((line) => line.includes("awaiting non-execution"))).toBe(true);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(0);
  });

  it("clears an absent intent once its submission window expired", async () => {
    const intents = memoryIntents([
      intentFor(FAKE_POSITION, {
        recordedAtMs: NOW - 200_000,
        submittedAtMs: NOW - 200_000,
      }),
    ]);
    const fake = createFakePort({ position: null });
    const outcome = await run({
      store: memoryStore(),
      adapter: makeAdapter(fake),
      fake,
      entryIntents: intents,
    });
    expect(intents.rows).toHaveLength(0);
    expect(outcome.enters).toHaveLength(1);
  });

  it("persists the submission window before the open tx and keeps it after a send failure", async () => {
    const intents = memoryIntents();
    const fake = createFakePort({ failOpenSend: true, position: null });
    const secondPool = "FakeDlmmProLivePool22222222222222222222222";
    const outcome = await run({
      store: memoryStore(),
      adapter: makeAdapter(fake, LIVE_GATE, {
        onEntryIntent: async (intent) => {
          await Effect.runPromise(intents.put(intent));
        },
        now: () => NOW,
      }),
      fake,
      entryIntents: intents,
      // A second candidate proves the retained intent blocks the SAME-cycle
      // next ENTER (the first attempt fails on the send).
      candidates: [
        candidate({ expectedFeeAprPct: 1200 }),
        candidate({ poolAddress: secondPool, expectedFeeAprPct: 800 }),
      ],
    });
    expect(outcome.enters).toHaveLength(0);
    expect(outcome.refusedEnters.some((row) => row.reason.includes("[enter-failed]"))).toBe(true);
    // The sent-then-failed open kept its intent: an immediate absent read is
    // not proof the submitted transaction never lands.
    expect(intents.rows).toHaveLength(1);
    expect(intents.rows[0]?.submittedAtMs).toBe(NOW);
    expect(intents.rows[0]?.recentBlockhash).toBe("11111111111111111111111111111111");
    expect(outcome.refusedEnters.some((row) => row.reason.includes("[entry-intent]"))).toBe(true);
    expect(fake.sent).toHaveLength(0);
  });
});

describe("DLMM Pro live cycle: rewards outside the measured withdrawal", () => {
  it("adds a priced outside reward to realized PnL exactly once", async () => {
    const fake = createFakePort({
      position: positionRead({
        principalXAtomic: "100000000",
        principalYAtomic: "10000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
        rewards: [{ index: 0, mint: FAKE_STABLE, amountAtomic: "1000000", decimals: 6 }],
      }),
    });
    const store = memoryStore([liveRecord({ openedAtMs: NOW - 13 * 3_600_000 })]);
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(outcome.exits).toHaveLength(1);
    expect(outcome.exits[0]?.reason).toBe("stop-loss");
    // $20 withdrawn + $0.30 rent refund - $0.05 overhead - $25 basis = -$4.75,
    // plus the $1 outside reward credited exactly once.
    expect(store.rows[0]?.realizedPnlUsd).toBeCloseTo(-3.75, 4);
    expect(store.rows[0]?.realizedPnlSol).not.toBeNull();
  });

  it("records NULL realized when an outside reward cannot be priced", async () => {
    const unknownRewardMint = "FakeUnknownRewardMint111111111111111111";
    const fake = createFakePort({
      position: positionRead({
        principalXAtomic: "100000000",
        principalYAtomic: "10000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
        rewards: [{ index: 0, mint: unknownRewardMint, amountAtomic: "1000000", decimals: 6 }],
      }),
    });
    const store = memoryStore([liveRecord({ openedAtMs: NOW - 13 * 3_600_000 })]);
    const outcome = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(outcome.exits).toHaveLength(1);
    expect(store.rows[0]?.realizedPnlUsd).toBeNull();
    expect(store.rows[0]?.realizedPnlSol).toBeNull();
  });
});

describe("DLMM Pro live cycle: removal confirmed before close failure", () => {
  it("records NULL realized on the retry because the removed principal is outside its delta", async () => {
    const fake = createFakePort({ failCloseSend: true });
    const store = memoryStore([liveRecord({ openedAtMs: NOW - 13 * 3_600_000 })]);
    const first = await run({ store, adapter: makeAdapter(fake), fake, candidates: [] });
    expect(first.exits).toHaveLength(0);
    expect(first.warnings.some((line) => line.includes("[exit-failed]"))).toBe(true);
    expect(store.rows[0]?.closedAtMs).toBeNull();
    expect(store.rows[0]?.priorClaimUnpriced).toBe(true);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);

    // Retry: the removal already landed, so the retry's wallet baseline
    // includes the principal and its withdrawal delta omits it. The booked
    // value must be NULL (both-legs-or-NULL), never a realized value missing it.
    const retryFake = createFakePort({
      position: positionRead({
        slots: [],
        liquidityAtomic: "0",
        principalXAtomic: "0",
        principalYAtomic: "0",
        feeXAtomic: "0",
        feeYAtomic: "0",
      }),
    });
    const second = await run({
      store,
      adapter: makeAdapter(retryFake),
      fake: retryFake,
      candidates: [],
    });
    expect(second.exits).toHaveLength(1);
    expect(second.exits[0]?.reason).toBe("stop-loss");
    expect(store.rows[0]?.closedAtMs).toBe(NOW);
    expect(store.rows[0]?.realizedPnlUsd).toBeNull();
    expect(store.rows[0]?.realizedPnlSol).toBeNull();
  });
});
