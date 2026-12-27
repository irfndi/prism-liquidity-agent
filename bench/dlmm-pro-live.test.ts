import { describe, expect, it } from "vitest";
import {
  getAmountsFromLiquidity,
  getLiquidityFromAmounts,
  LIMIT_ORDER_MAX_TICK,
  POSITION_MAX_RANGE,
} from "@meteora-ag/dlmm-pro-sdk";
import { BN } from "@coral-xyz/anchor";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import { SOL_MINT } from "../engine/constants.js";
import { dlmmProLive, type DlmmProLiveDeps } from "../engine/dlmm-pro-live.js";
import { LocalKeypairSigner } from "../engine/signer-service.js";
import { SignerPolicyViolationError } from "../engine/signer-policy.js";
import type { VenueEnterRequest, VenueLiveGateInput } from "../engine/venue-execution.js";
import { venueById } from "../engine/venue.js";
import {
  isDlmmProMissingAccountError,
  validateDlmmProRanges,
  type DlmmProBuiltTransaction,
  type DlmmProLimitOrderRead,
  type DlmmProPoolRead,
  type DlmmProPositionRead,
  type DlmmProSdkPort,
  type DlmmProTickRange,
} from "../engine/venues/dlmm-pro-sdk-port.js";

const DPRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const DPRO_REG_PROG_ID = "regUFehW9oycnaV2auYyfqyYjKG1W1uLNT7rtUeemQr";
const FAKE_POOL = "FakeDlmmProPool1111111111111111111111111111";
const FAKE_MINT_X = "FakeMintX1111111111111111111111111111111111";
const FAKE_MINT_Y = "FakeMintY1111111111111111111111111111111111";
const FAKE_REWARD_MINT = "FakeReward1111111111111111111111111111111";
const OWNER_KEYPAIR = Keypair.generate();
const FAKE_OWNER = OWNER_KEYPAIR.publicKey.toBase58();
const FAKE_POSITION = "FakePosition111111111111111111111111111111";
const FAKE_NFT = "FakeNft1111111111111111111111111111111111";
const FAKE_NFT_ACCOUNT = "FakeNftAccount111111111111111111111111111";
const FAKE_LIMIT_ORDER = "FakeLimitOrder1111111111111111111111111111";
const UNKNOWN_PROGRAM_ID = Keypair.generate().publicKey.toBase58();

const TWO_RANGES: ReadonlyArray<DlmmProTickRange> = [
  { tickLowerId: -2000, tickUpperId: -1000 },
  { tickLowerId: -1000, tickUpperId: 0 },
];

function multiRangePositionRead(overrides: Partial<DlmmProPositionRead> = {}): DlmmProPositionRead {
  return positionRead({
    tickLowerId: -2000,
    tickUpperId: 0,
    slots: [
      {
        index: 0,
        tickLowerId: -2000,
        tickUpperId: -1000,
        liquidityAtomic: "1000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
      },
      {
        index: 1,
        tickLowerId: -1000,
        tickUpperId: 0,
        liquidityAtomic: "2000000",
        feeXAtomic: "0",
        feeYAtomic: "0",
      },
    ],
    liquidityAtomic: "3000000",
    ...overrides,
  });
}

const LIVE_GATE: VenueLiveGateInput = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
};

const REF = {
  kind: "position-nft",
  venue: "meteora-dlmm-pro",
  poolAddress: FAKE_POOL,
  positionPubKey: FAKE_POSITION,
  nftMint: FAKE_NFT,
  nftTokenAccount: FAKE_NFT_ACCOUNT,
} as const;

const ENTER_REQUEST = {
  poolAddress: FAKE_POOL,
  range: { kind: "ticks", lowerTick: -1000, upperTick: 1000 },
  sizeUsd: 150,
  amountXAtomic: "1000000000",
  amountYAtomic: "50000000",
  base: "x",
  slippageBps: 100,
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
    rewardMints: [FAKE_REWARD_MINT],
    hasLiquidityMining: true,
    ...overrides,
  };
}

function positionRead(overrides: Partial<DlmmProPositionRead> = {}): DlmmProPositionRead {
  return {
    nftMint: FAKE_NFT,
    positionAddress: FAKE_POSITION,
    nftAccount: FAKE_NFT_ACCOUNT,
    poolAddress: FAKE_POOL,
    ownerAddress: FAKE_OWNER,
    layoutVersion: 1,
    tickLowerId: -1000,
    tickUpperId: 1000,
    slots: [
      {
        index: 0,
        tickLowerId: -1000,
        tickUpperId: 1000,
        liquidityAtomic: "1000000",
        feeXAtomic: "1000",
        feeYAtomic: "2000",
      },
    ],
    liquidityAtomic: "1000000",
    feeXAtomic: "1000",
    feeYAtomic: "2000",
    principalXAtomic: "1000000000",
    principalYAtomic: "50000000",
    rewards: [{ index: 0, mint: FAKE_REWARD_MINT, amountAtomic: "500000", decimals: 6 }],
    permanentLockedAtomic: "0",
    vestingLockedAtomic: "0",
    ...overrides,
  };
}

interface FakePortOptions {
  readonly pool?: DlmmProPoolRead;
  readonly position?: DlmmProPositionRead | null;
  readonly limitOrder?: DlmmProLimitOrderRead | null;
  readonly failPoolRead?: boolean;
  readonly positionReadError?: Error;
  readonly failOpenBuild?: boolean;
  readonly failCloseBuild?: boolean;
  readonly failCloseSend?: boolean;
  readonly zeroLiquidity?: boolean;
  readonly unknownProgramOnRemove?: boolean;
  readonly openSolFeeLamports?: bigint;
  readonly addXAtomic?: bigint;
  readonly addYAtomic?: bigint;
  readonly removeXAtomic?: bigint;
  readonly removeYAtomic?: bigint;
  readonly claimFeeXAtomic?: bigint;
  readonly claimFeeYAtomic?: bigint;
  readonly claimRewardAtomic?: bigint;
  readonly closeRentLamports?: bigint;
  /** Successive `waitForPositionAccount` results; after the list it returns true. */
  readonly positionAccountVisibility?: ReadonlyArray<boolean>;
}

interface FakeDlmmProPort {
  port: DlmmProSdkPort;
  readonly calls: Array<{ method: string; input: unknown }>;
  readonly sent: Transaction[];
  readonly solLamports: { current: bigint };
  tokenAtomic: Map<string, bigint>;
  pool: DlmmProPoolRead;
  position: DlmmProPositionRead | null;
  limitOrder: DlmmProLimitOrderRead | null;
  callsTo: (method: string) => Array<{ method: string; input: unknown }>;
}

const ACTION_CODE = {
  "open-position": 1,
  "add-liquidity": 2,
  "remove-liquidity": 3,
  "claim-fee": 4,
  "claim-reward": 5,
  "close-position": 6,
  "open-multi-range-position": 7,
  "add-multi-range-liquidity": 8,
  "remove-multi-range-liquidity": 9,
  "open-limit-order": 10,
  "cancel-limit-order": 11,
  "close-limit-order": 12,
} as const;

// oxlint-disable-next-line complexity -- deterministic fake port: one branch per SDK method/action.
function createFakeDlmmProPort(options: FakePortOptions = {}): FakeDlmmProPort {
  const wallet = OWNER_KEYPAIR;
  const calls: Array<{ method: string; input: unknown }> = [];
  const sent: Transaction[] = [];
  const solLamports = { current: 10_000_000_000n };
  const tokenAtomic = new Map<string, bigint>([
    [FAKE_MINT_X, 100_000_000_000n],
    [FAKE_MINT_Y, 100_000_000_000n],
    [FAKE_REWARD_MINT, 0n],
  ]);
  const openSolFee = options.openSolFeeLamports ?? 5_000_000n;
  const addX = options.addXAtomic ?? 1_000_000_000n;
  const addY = options.addYAtomic ?? 50_500_000n;
  const removeX = options.removeXAtomic ?? 1_000_000_000n;
  const removeY = options.removeYAtomic ?? 50_000_000n;
  const claimFeeX = options.claimFeeXAtomic ?? 1_000n;
  const claimFeeY = options.claimFeeYAtomic ?? 2_000n;
  const claimReward = options.claimRewardAtomic ?? 500_000n;
  const closeRent = options.closeRentLamports ?? 3_000_000n;
  const visibility = [...(options.positionAccountVisibility ?? [])];
  let txCounter = 0;
  const state: FakeDlmmProPort = {
    port: dlmmProLive.createUnavailableSdkPort(),
    calls,
    sent,
    solLamports,
    tokenAtomic,
    pool: options.pool ?? poolRead(),
    position: options.position === undefined ? positionRead() : options.position,
    limitOrder: options.limitOrder ?? null,
    callsTo: (method) => calls.filter((call) => call.method === method),
  };

  function built(
    action: keyof typeof ACTION_CODE,
    extraSigners: ReadonlyArray<PublicKey> = [],
    programId: string = DPRO_PROGRAM_ID,
  ): DlmmProBuiltTransaction {
    const code = ACTION_CODE[action];
    const keys = [
      { pubkey: wallet.publicKey, isSigner: true, isWritable: true },
      ...extraSigners.map((pubkey) => ({ pubkey, isSigner: true, isWritable: true })),
    ];
    return {
      action,
      feePayer: wallet.publicKey.toBase58(),
      instructions: [
        new TransactionInstruction({
          keys,
          programId: new PublicKey(programId),
          data: Buffer.from([code]),
        }),
        new TransactionInstruction({
          keys: [],
          programId: new PublicKey(DPRO_REG_PROG_ID),
          data: Buffer.from([code]),
        }),
      ],
    };
  }

  // oxlint-disable-next-line complexity -- one wallet-balance effect per fake action code.
  function recordSend(transaction: Transaction): string {
    sent.push(transaction);
    const code = transaction.instructions[0]?.data[0] ?? 0;
    if (code === 1 || code === 7) solLamports.current -= openSolFee;
    if (code === 2 || code === 8) {
      tokenAtomic.set(FAKE_MINT_X, (tokenAtomic.get(FAKE_MINT_X) ?? 0n) - addX);
      tokenAtomic.set(FAKE_MINT_Y, (tokenAtomic.get(FAKE_MINT_Y) ?? 0n) - addY);
    }
    if (code === 3 || code === 9) {
      tokenAtomic.set(FAKE_MINT_X, (tokenAtomic.get(FAKE_MINT_X) ?? 0n) + removeX);
      tokenAtomic.set(FAKE_MINT_Y, (tokenAtomic.get(FAKE_MINT_Y) ?? 0n) + removeY);
    }
    if (code === 4) {
      tokenAtomic.set(FAKE_MINT_X, (tokenAtomic.get(FAKE_MINT_X) ?? 0n) + claimFeeX);
      tokenAtomic.set(FAKE_MINT_Y, (tokenAtomic.get(FAKE_MINT_Y) ?? 0n) + claimFeeY);
    }
    if (code === 5) {
      tokenAtomic.set(FAKE_REWARD_MINT, (tokenAtomic.get(FAKE_REWARD_MINT) ?? 0n) + claimReward);
    }
    if (code === 6) {
      if (options.failCloseSend === true) throw new Error("fake port: close send failed");
      solLamports.current += closeRent;
    }
    if (code === 12) solLamports.current += closeRent;
    txCounter += 1;
    return `fake-tx-${txCounter}`;
  }

  const port: DlmmProSdkPort = {
    async readPool(poolAddress) {
      calls.push({ method: "readPool", input: poolAddress });
      if (options.failPoolRead === true) throw new Error("fake port: pool unreadable");
      return state.pool;
    },
    async readPosition(input) {
      calls.push({ method: "readPosition", input });
      if (options.positionReadError !== undefined) throw options.positionReadError;
      return state.position;
    },
    async getLatestBlockhash() {
      return "11111111111111111111111111111111";
    },
    async waitForPositionAccount(positionAddress) {
      calls.push({ method: "waitForPositionAccount", input: positionAddress });
      return visibility.shift() ?? true;
    },
    async sendAndConfirmTransaction(transaction) {
      calls.push({ method: "sendAndConfirmTransaction", input: transaction });
      // Deterministic signature gate: the adapter must hand a fully signed
      // transaction to the port. `serialize` verifies every ed25519 signature
      // against the message, reproducing production's
      // "Missing signature for public key [...]" failure when an ephemeral
      // co-signer is dropped.
      transaction.serialize({ requireAllSignatures: true });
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
      if (options.failOpenBuild === true) throw new Error("fake port: open build failed");
      if (options.zeroLiquidity === true)
        throw new Error("fake port: deposit produces zero liquidity");
      const open = built("open-position", [new PublicKey(input.nftMint)]);
      const add = built("add-liquidity");
      return {
        open,
        add,
        positionAddress: FAKE_POSITION,
        nftAccount: FAKE_NFT_ACCOUNT,
      };
    },
    async buildIncreasePosition(input) {
      calls.push({ method: "buildIncreasePosition", input });
      if (input.position.slots.length !== 1) {
        throw new Error("fake port: increasePosition supports single-range positions only");
      }
      return built("add-liquidity");
    },
    async buildDecreasePosition(input) {
      calls.push({ method: "buildDecreasePosition", input });
      return built("remove-liquidity");
    },
    async buildClaimFees(input) {
      calls.push({ method: "buildClaimFees", input });
      const transactions: DlmmProBuiltTransaction[] = [];
      if (BigInt(input.position.feeXAtomic) > 0n || BigInt(input.position.feeYAtomic) > 0n) {
        transactions.push(built("claim-fee"));
      }
      for (const reward of input.position.rewards) {
        if (BigInt(reward.amountAtomic) > 0n) transactions.push(built("claim-reward"));
      }
      return { transactions };
    },
    async buildClosePosition(input) {
      calls.push({ method: "buildClosePosition", input });
      if (options.failCloseBuild === true) {
        throw new Error("fake port: close build failed");
      }
      return {
        remove: BigInt(input.position.liquidityAtomic) > 0n ? built("remove-liquidity") : null,
        close: built("close-position"),
      };
    },
    async buildOpenMultiRangePosition(input) {
      calls.push({ method: "buildOpenMultiRangePosition", input });
      if (options.failOpenBuild === true) {
        throw new Error("fake port: open multi-range build failed");
      }
      return {
        open: built("open-multi-range-position", [new PublicKey(input.nftMint)]),
        add: built("add-multi-range-liquidity"),
        positionAddress: FAKE_POSITION,
        nftAccount: FAKE_NFT_ACCOUNT,
      };
    },
    async buildAddMultiRangeLiquidity(input) {
      calls.push({ method: "buildAddMultiRangeLiquidity", input });
      return built("add-multi-range-liquidity");
    },
    async buildRemoveMultiRangeLiquidity(input) {
      calls.push({ method: "buildRemoveMultiRangeLiquidity", input });
      return built(
        "remove-multi-range-liquidity",
        [],
        options.unknownProgramOnRemove === true ? UNKNOWN_PROGRAM_ID : DPRO_PROGRAM_ID,
      );
    },
    async readLimitOrder(input) {
      calls.push({ method: "readLimitOrder", input });
      return state.limitOrder;
    },
    async buildOpenLimitOrder(input) {
      calls.push({ method: "buildOpenLimitOrder", input });
      return {
        ...built("open-limit-order", [new PublicKey(input.nftMint)]),
        limitOrderAddress: FAKE_LIMIT_ORDER,
        nftAccount: FAKE_NFT_ACCOUNT,
      };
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
  fake: FakeDlmmProPort,
  gate: Partial<VenueLiveGateInput> = {},
  depsOverrides: Partial<DlmmProLiveDeps> = {},
) {
  return dlmmProLive.createAdapter({
    port: fake.port,
    gate: { ...LIVE_GATE, ...gate },
    signer: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
    ownerAddress: FAKE_OWNER,
    priceUsd: async (mint: string) =>
      mint === FAKE_MINT_X ? 100 : mint === FAKE_MINT_Y ? 1 : mint === FAKE_REWARD_MINT ? 2 : null,
    solPriceUsd: async () => 100,
    stablecoinMints: new Set([FAKE_MINT_Y]),
    ...depsOverrides,
  });
}

describe("DLMM Pro live gate (default OFF, fail closed)", () => {
  it("resolves the operator flag explicitly and evaluates every gate precondition", () => {
    expect(dlmmProLive.resolveEnabled(false)).toBe(false);
    expect(dlmmProLive.resolveEnabled(true)).toBe(true);
    const config = {
      dlmmProLiveEnabled: true,
      paperTrading: false,
      walletPrivateKey: "secret",
    };
    expect(dlmmProLive.gateFromConfig(config, true)).toEqual({ allowed: true, reasons: [] });
    const cases: Array<[typeof config, string]> = [
      [{ ...config, dlmmProLiveEnabled: false }, "disabled"],
      [{ ...config, paperTrading: true }, "paper mode"],
      [{ ...config, walletPrivateKey: "" }, "without a wallet"],
    ];
    for (const [candidate, fragment] of cases) {
      const result = dlmmProLive.gateFromConfig(candidate, true);
      expect(result.allowed).toBe(false);
      expect(result.reasons.join(" ")).toContain(fragment);
    }
    const noPort = dlmmProLive.gateFromConfig(config, false);
    expect(noPort.allowed).toBe(false);
    expect(noPort.reasons.join(" ")).toContain("no execution port");
  });

  it("refuses ENTER-side actions before any port call when the flag is off", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake, { enabled: false });
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(/disabled/);
    await expect(
      adapter.increasePosition({
        reference: REF,
        amountXAtomic: "1",
        amountYAtomic: "1",
        base: "x",
        slippageBps: 10,
      }),
    ).rejects.toThrow(/disabled/);
    await expect(
      adapter.openMultiRangePosition({
        poolAddress: FAKE_POOL,
        ranges: TWO_RANGES,
        sizeUsd: 150,
        amountXAtomic: "1000000000",
        amountYAtomic: "50000000",
        base: "x",
        slippageBps: 100,
      }),
    ).rejects.toThrow(/disabled/);
    expect(fake.calls).toHaveLength(0);
  });

  it("keeps EXIT sovereign when the flag is off (a disabled flag can never strand a position)", async () => {
    const decreaseFake = createFakeDlmmProPort();
    await expect(
      makeAdapter(decreaseFake, { enabled: false }).decreasePosition({
        reference: REF,
        liquidityAtomic: "1",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).resolves.toMatchObject({ txSignatures: ["fake-tx-1"] });
    expect(decreaseFake.callsTo("buildDecreasePosition")).toHaveLength(1);

    const claimFake = createFakeDlmmProPort();
    const claim = await makeAdapter(claimFake, { enabled: false }).claimFees(REF);
    expect(claimFake.callsTo("buildClaimFees")).toHaveLength(1);
    expect(claim.feesUsd).not.toBeNull();

    const closeFake = createFakeDlmmProPort();
    const close = await makeAdapter(closeFake, { enabled: false }).closePosition({
      reference: REF,
      entryOverheadUsd: 1,
      depositedUsd: 150,
      priorFeesUsd: 0,
    });
    expect(close.txSignatures.length).toBeGreaterThan(0);
    expect(closeFake.callsTo("buildClosePosition")).toHaveLength(1);
  });

  it("refuses paper mode, no wallet, and no port", async () => {
    for (const gate of [
      { paperTrading: true },
      { hasWallet: false },
      { executionPortAvailable: false },
    ] as const) {
      const fake = createFakeDlmmProPort();
      const adapter = makeAdapter(fake, gate);
      await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(/refused/);
      expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    }
  });

  it("unavailable production port fails closed on every call", async () => {
    const port = dlmmProLive.createUnavailableSdkPort();
    await expect(port.readPool(FAKE_POOL)).rejects.toThrow(/SDK port unavailable/);
    await expect(port.getLatestBlockhash()).rejects.toThrow(/SDK port unavailable/);
    await expect(port.getNativeSolLamports()).rejects.toThrow(/SDK port unavailable/);
    await expect(port.getTokenAtomic(FAKE_MINT_X)).rejects.toThrow(/SDK port unavailable/);
  });
});

describe("DLMM Pro live adapter reads", () => {
  it("getPool maps on-chain tick liquidity without bin fields", async () => {
    const adapter = makeAdapter(createFakeDlmmProPort());
    const pool = await adapter.getPool(FAKE_POOL);
    expect(pool?.venue).toBe("meteora-dlmm-pro");
    expect(pool?.programId).toBe(venueById("meteora-dlmm-pro").programId);
    expect(pool?.liquidity).toMatchObject({ kind: "ticks", tickSpacing: 10, currentTick: 0 });
    expect(JSON.stringify(pool)).not.toContain("binStep");
  });

  it("getPool returns null when the pool is unreadable", async () => {
    const adapter = makeAdapter(createFakeDlmmProPort({ failPoolRead: true }));
    expect(await adapter.getPool(FAKE_POOL)).toBeNull();
  });

  it("readPosition maps principal, fees, rewards, range and lock state", async () => {
    const adapter = makeAdapter(createFakeDlmmProPort());
    const read = await adapter.readPosition(REF);
    expect(read?.range).toEqual({ kind: "ticks", lowerTick: -1000, upperTick: 1000 });
    expect(read?.amountXAtomic).toBe("1000000000");
    expect(read?.amountYAtomic).toBe("50000000");
    expect(read?.pendingFeeXAtomic).toBe("1000");
    expect(read?.pendingFeeYAtomic).toBe("2000");
    expect(read?.pendingRewardsUsd).toBeCloseTo(1); // 0.5 reward * $2
    expect(read?.inRange).toBe(true);
    expect(read?.exitBlocked).toBe(false);
    await expect(adapter.readPosition({ ...REF, venue: "raydium-clmm" })).rejects.toThrow(
      /does not match/,
    );
  });

  it("readPosition reports locked liquidity as exit-blocked", async () => {
    const adapter = makeAdapter(
      createFakeDlmmProPort({
        position: positionRead({ permanentLockedAtomic: "25" }),
      }),
    );
    const read = await adapter.readPosition(REF);
    expect(read?.exitBlocked).toBe(true);
    expect(read?.exitBlockReason).toContain("locked");
  });

  it("getPositionValueUsd prices principal only; unpriced is null", async () => {
    const adapter = makeAdapter(createFakeDlmmProPort());
    expect(await adapter.getPositionValueUsd(REF)).toBeCloseTo(150);
    const unpriced = makeAdapter(createFakeDlmmProPort(), {}, { priceUsd: async () => null });
    expect(await unpriced.getPositionValueUsd(REF)).toBeNull();
  });

  it("getClaimableFeesUsd is 0 for zero owed, priced otherwise, null unreadable", async () => {
    const zero = createFakeDlmmProPort({
      position: positionRead({ feeXAtomic: "0", feeYAtomic: "0", rewards: [] }),
    });
    expect(await makeAdapter(zero).getClaimableFeesUsd(REF)).toBe(0);
    expect(await makeAdapter(createFakeDlmmProPort()).getClaimableFeesUsd(REF)).toBeCloseTo(
      (1000 / 1e9) * 100 + (2000 / 1e6) * 1,
    );
    const unpriced = makeAdapter(createFakeDlmmProPort(), {}, { priceUsd: async () => null });
    expect(await unpriced.getClaimableFeesUsd(REF)).toBeNull();
  });

  it("listWalletPositions fails closed instead of returning an empty book", async () => {
    const adapter = makeAdapter(createFakeDlmmProPort());
    await expect(adapter.listWalletPositions()).rejects.toThrow(/discovery is unavailable/);
  });

  it("classifies the pinned SDK's missing-account throw as absent, other failures as unreadable", async () => {
    expect(isDlmmProMissingAccountError(new Error(`Account not found: ${FAKE_POSITION}`))).toBe(
      true,
    );
    expect(isDlmmProMissingAccountError(new Error("502 Bad Gateway"))).toBe(false);
    expect(isDlmmProMissingAccountError("Account not found")).toBe(true);

    const missing = makeAdapter(
      createFakeDlmmProPort({
        positionReadError: new Error(`Account not found: ${FAKE_POSITION}`),
      }),
    );
    await expect(missing.reconcilePosition(REF)).resolves.toEqual({ status: "absent" });

    const transport = makeAdapter(
      createFakeDlmmProPort({ positionReadError: new Error("502 Bad Gateway") }),
    );
    const verdict = await transport.reconcilePosition(REF);
    expect(verdict.status).toBe("unreadable");
  });
});

describe("DLMM Pro live adapter open", () => {
  it("opens via openPosition + addLiquidity and measures entry overhead", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake);
    const result = await adapter.openPosition(ENTER_REQUEST);
    expect(fake.callsTo("buildOpenPosition")[0]?.input).toMatchObject({
      poolAddress: FAKE_POOL,
      tickLowerId: -1000,
      tickUpperId: 1000,
      amountXAtomic: "1000000000",
      amountYAtomic: "50500000",
    });
    expect(fake.sent).toHaveLength(2);
    expect(result.reference).toMatchObject({
      kind: "position-nft",
      venue: "meteora-dlmm-pro",
      positionPubKey: FAKE_POSITION,
    });
    expect(result.txSignatures).toHaveLength(2);
    // Entry overhead: 0.005 SOL ($0.50) + 0.5 token-Y fill beyond the deposit ($0.50).
    expect(result.entryOverheadUsd).toBeCloseTo(1);
  });

  it("refuses an unknown/zero tick spacing before any build", async () => {
    for (const tickSpacing of [null, 0, -1]) {
      const fake = createFakeDlmmProPort({ pool: poolRead({ tickSpacing }) });
      await expect(makeAdapter(fake).openPosition(ENTER_REQUEST)).rejects.toThrow(/tickSpacing/);
      expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    }
  });

  it("refuses an inactive or paused deposit side", async () => {
    const cases: Array<Partial<DlmmProPoolRead>> = [
      { isActivated: false },
      { addLiquidityEnabled: false },
      { isActivated: null },
      { addLiquidityEnabled: null },
    ];
    for (const pool of cases) {
      const fake = createFakeDlmmProPort({ pool: poolRead(pool) });
      await expect(makeAdapter(fake).openPosition(ENTER_REQUEST)).rejects.toThrow(/refused/);
      expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    }
  });

  it("refuses an unresolved activation whitelist and a missing required badge", async () => {
    const whitelist = createFakeDlmmProPort({
      pool: poolRead({
        activationWhitelist: { required: true, addLiquidity: null, removeLiquidity: null },
      }),
    });
    await expect(makeAdapter(whitelist).openPosition(ENTER_REQUEST)).rejects.toThrow(
      /whitelist is unresolved/,
    );
    expect(whitelist.callsTo("buildOpenPosition")).toHaveLength(0);

    const badge = createFakeDlmmProPort({
      pool: poolRead({
        tokenBadges: { requiredMints: [FAKE_MINT_Y], presentMints: [] },
      }),
    });
    await expect(makeAdapter(badge).openPosition(ENTER_REQUEST)).rejects.toThrow(
      /required token badge is missing/,
    );
    expect(badge.callsTo("buildOpenPosition")).toHaveLength(0);
  });

  it("refuses bin ranges, misaligned ticks, zero base and bad slippage before any build", async () => {
    const cases: ReadonlyArray<VenueEnterRequest> = [
      { ...ENTER_REQUEST, range: { kind: "bins", lowerBinId: 0, upperBinId: 10 } },
      { ...ENTER_REQUEST, range: { kind: "none" } },
      { ...ENTER_REQUEST, range: { kind: "ticks", lowerTick: -1005, upperTick: 1000 } },
      { ...ENTER_REQUEST, range: { kind: "ticks", lowerTick: 1000, upperTick: -1000 } },
      { ...ENTER_REQUEST, amountXAtomic: "0" },
      { ...ENTER_REQUEST, amountXAtomic: "-5" },
      { ...ENTER_REQUEST, slippageBps: 0 },
      { ...ENTER_REQUEST, slippageBps: 1001 },
      { ...ENTER_REQUEST, sizeUsd: 0 },
    ];
    for (const request of cases) {
      const fake = createFakeDlmmProPort();
      await expect(makeAdapter(fake).openPosition(request)).rejects.toThrow();
      expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    }
  });

  it("waits for the position account to be program-owned before sending addLiquidity", async () => {
    const fake = createFakeDlmmProPort();
    await makeAdapter(fake).openPosition(ENTER_REQUEST);
    const sequence = fake.calls
      .map((call) => call.method)
      .filter(
        (method) => method === "sendAndConfirmTransaction" || method === "waitForPositionAccount",
      );
    expect(sequence).toEqual([
      "sendAndConfirmTransaction",
      "waitForPositionAccount",
      "sendAndConfirmTransaction",
    ]);
  });

  it("retries addLiquidity once on 0xbbf or 3007 preflight simulation errors", async () => {
    const messages = [
      "Transaction simulation failed: Error processing Instruction 0: " +
        "custom program error: 0xbbf (AccountOwnedByWrongProgram)",
      "Transaction simulation failed: Error processing Instruction 0: " +
        "custom program error: 3007",
    ];
    for (const message of messages) {
      const fake = createFakeDlmmProPort({ positionAccountVisibility: [true, true] });
      let sends = 0;
      const port: DlmmProSdkPort = {
        ...fake.port,
        async sendAndConfirmTransaction(transaction) {
          sends += 1;
          if (sends === 2) throw new Error(message);
          return fake.port.sendAndConfirmTransaction(transaction);
        },
      };
      const result = await makeAdapter(
        { ...fake, port },
        {},
        { addRetryDelaysMs: [0] },
      ).openPosition(ENTER_REQUEST);
      expect(result.txSignatures).toHaveLength(2);
      expect(fake.callsTo("waitForPositionAccount")).toHaveLength(2);
      // The failed preflight attempt was never broadcast; open + one retried add landed.
      expect(fake.sent).toHaveLength(2);
    }
  });

  function preflightOwnershipError(code: "0xbbf" | "3007"): Error {
    return new Error(
      `Transaction simulation failed: Error processing Instruction 0: ` +
        `custom program error: ${code} (AccountOwnedByWrongProgram)`,
    );
  }

  it("sleeps real backoff between load-balanced replica failures and succeeds on the third add attempt", async () => {
    // Replica A confirms the open and answers the visibility poll immediately;
    // replica B still reports the position account as foreign-owned. Without a
    // real delay the retry hits replica B again, which is the v0.28.1 mainnet
    // failure (3007 / 0xbbf after the `$25` open landed).
    const fake = createFakeDlmmProPort({ positionAccountVisibility: [true, true, true] });
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) throw preflightOwnershipError("0xbbf");
        if (sends === 3) throw preflightOwnershipError("3007");
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    const sleeps: number[] = [];
    const result = await makeAdapter(
      { ...fake, port },
      {},
      {
        addRetryDelaysMs: [1_500, 3_000, 4_500],
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    ).openPosition(ENTER_REQUEST);
    expect(sleeps).toEqual([1_500, 3_000]);
    expect(fake.callsTo("waitForPositionAccount")).toHaveLength(3);
    expect(fake.sent).toHaveLength(2);
    expect(result.txSignatures).toHaveLength(2);
  });

  it("keeps the retry budget when the visibility re-poll itself is throttled", async () => {
    const fake = createFakeDlmmProPort();
    let sends = 0;
    let polls = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async waitForPositionAccount(positionAddress) {
        polls += 1;
        fake.calls.push({ method: "waitForPositionAccount", input: positionAddress });
        // Initial check succeeds; the re-poll after the failed add is throttled.
        if (polls === 2) throw new Error("429 Too Many Requests");
        return true;
      },
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) throw preflightOwnershipError("3007");
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    const sleeps: number[] = [];
    const result = await makeAdapter(
      { ...fake, port },
      {},
      {
        addRetryDelaysMs: [1_500],
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    ).openPosition(ENTER_REQUEST);
    expect(polls).toBe(2);
    expect(sleeps).toEqual([1_500]);
    expect(result.txSignatures).toHaveLength(2);
    expect(fake.sent).toHaveLength(2);
  });

  it("retries a pre-broadcast HTTP 429 from the add transaction", async () => {
    const fake = createFakeDlmmProPort();
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) throw new Error("429 Too Many Requests");
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    const sleeps: number[] = [];
    const result = await makeAdapter(
      { ...fake, port },
      {},
      {
        addRetryDelaysMs: [600],
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    ).openPosition(ENTER_REQUEST);
    expect(sleeps).toEqual([600]);
    expect(fake.sent).toHaveLength(2);
    expect(result.txSignatures).toHaveLength(2);
  });

  it("never retries a confirmation timeout even when its message mentions 429 or 3007", async () => {
    const fake = createFakeDlmmProPort();
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) {
          // Post-broadcast ambiguity: the transaction may have landed, so a
          // retry could double-add liquidity.
          throw new Error(
            "Transaction was not confirmed in 30.00 seconds: 429 Too Many Requests (3007 / 0xbbf)",
          );
        }
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    const sleeps: number[] = [];
    await expect(
      makeAdapter(
        { ...fake, port },
        {},
        {
          addRetryDelaysMs: [10, 20, 30],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      ).openPosition(ENTER_REQUEST),
    ).rejects.toThrow(/addLiquidity failed/);
    expect(sleeps).toEqual([]);
    expect(fake.callsTo("waitForPositionAccount")).toHaveLength(1);
    expect(fake.sent).toHaveLength(1);
  });

  it("exhausts the bounded retry budget and rethrows the last preflight error", async () => {
    const fake = createFakeDlmmProPort();
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends >= 2) throw preflightOwnershipError("3007");
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    const sleeps: number[] = [];
    await expect(
      makeAdapter(
        { ...fake, port },
        {},
        {
          addRetryDelaysMs: [100, 200],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      ).openPosition(ENTER_REQUEST),
    ).rejects.toThrow(/addLiquidity failed.*3007/s);
    expect(sleeps).toEqual([100, 200]);
    expect(sends).toBe(4);
    expect(fake.sent).toHaveLength(1);
  });

  it("does not retry a visibility error that was not a preflight failure", async () => {
    const fake = createFakeDlmmProPort({ positionAccountVisibility: [true, true] });
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) {
          // A confirmation timeout can carry the program error in its logs but
          // never proves the transaction was rejected before broadcast.
          throw new Error(
            "Transaction was not confirmed in 30.00 seconds: AccountOwnedByWrongProgram (3007 / 0xbbf)",
          );
        }
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    await expect(makeAdapter({ ...fake, port }).openPosition(ENTER_REQUEST)).rejects.toThrow(
      /created position .* addLiquidity failed/,
    );
    expect(fake.callsTo("waitForPositionAccount")).toHaveLength(1);
  });

  it("does not retry a non-visibility add failure", async () => {
    const fake = createFakeDlmmProPort({ positionAccountVisibility: [true, true] });
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) {
          throw new Error("Transaction simulation failed: custom program error: 0x1");
        }
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    await expect(makeAdapter({ ...fake, port }).openPosition(ENTER_REQUEST)).rejects.toThrow(
      /created position .* addLiquidity failed/,
    );
    expect(fake.callsTo("waitForPositionAccount")).toHaveLength(1);
  });

  it("refuses to submit addLiquidity when the position account never becomes program-owned", async () => {
    const fake = createFakeDlmmProPort({ positionAccountVisibility: [false] });
    await expect(makeAdapter(fake).openPosition(ENTER_REQUEST)).rejects.toThrow(
      /did not become visible .* addLiquidity was not submitted/,
    );
    // The open landed, but no add transaction was ever handed to the sender.
    expect(fake.sent).toHaveLength(1);
  });

  it("surfaces a partial open when addLiquidity fails after the NFT landed", async () => {
    const fake = createFakeDlmmProPort({ zeroLiquidity: true });
    await expect(makeAdapter(fake).openPosition(ENTER_REQUEST)).rejects.toThrow(
      /failed.*zero liquidity|failed before liquidity|deposit produces zero liquidity/s,
    );
    expect(fake.sent).toHaveLength(0);
  });

  it("surfaces a partial open when the add transaction fails after open landed", async () => {
    const fake = createFakeDlmmProPort();
    let sends = 0;
    const port: DlmmProSdkPort = {
      ...fake.port,
      async sendAndConfirmTransaction(transaction) {
        sends += 1;
        if (sends === 2) throw new Error("add send failed");
        return fake.port.sendAndConfirmTransaction(transaction);
      },
    };
    const adapter = makeAdapter({ ...fake, port });
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(
      /created position .* addLiquidity failed/,
    );
  });
});

describe("DLMM Pro live adapter entry funding", () => {
  const SOL_POOL = poolRead({
    tokenY: { mint: SOL_MINT, decimals: 9, tokenProgram: TOKEN_PROGRAM_ID.toBase58() },
  });
  // 100% token Y (SOL), range strictly below the active tick (0): the SDK's
  // `tickCurrentId >= tickUpperId` branch derives liquidity from Y only, so
  // token X is never required.
  const SINGLE_SIDED_Y_ENTER = {
    poolAddress: FAKE_POOL,
    range: { kind: "ticks", lowerTick: -2000, upperTick: -10 },
    sizeUsd: 1,
    amountXAtomic: "0",
    amountYAtomic: "1000000000",
    base: "y",
    slippageBps: 100,
  } as const;

  it("accepts a below-market single-sided Y deposit with amountXAtomic = 0", async () => {
    const fake = createFakeDlmmProPort({ pool: SOL_POOL });
    const result = await makeAdapter(fake).openPosition(SINGLE_SIDED_Y_ENTER);
    expect(fake.callsTo("buildOpenPosition")[0]?.input).toMatchObject({
      tickLowerId: -2000,
      tickUpperId: -10,
      amountXAtomic: "0",
      amountYAtomic: "1000000000",
    });
    expect(fake.sent).toHaveLength(2);
    expect(result.txSignatures).toHaveLength(2);
  });

  it("refuses both-zero legs before any build", async () => {
    const fake = createFakeDlmmProPort({ pool: SOL_POOL });
    await expect(
      makeAdapter(fake).openPosition({
        ...SINGLE_SIDED_Y_ENTER,
        amountYAtomic: "0",
      }),
    ).rejects.toThrow(/base leg amount must be positive/);
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
  });

  it("refuses insufficient native SOL (deposit + fee/rent reserve) before build or intent", async () => {
    const fake = createFakeDlmmProPort({ pool: SOL_POOL });
    // 1.04 SOL: covers the 1 SOL deposit but not the 0.05 SOL reserve.
    fake.solLamports.current = 1_040_000_000n;
    const intents: string[] = [];
    const adapter = makeAdapter(
      fake,
      {},
      {
        onEntryIntent: async (intent) => {
          intents.push(intent.positionAddress);
        },
      },
    );
    await expect(adapter.openPosition(SINGLE_SIDED_Y_ENTER)).rejects.toThrow(
      /\[insufficient-balance\].*native SOL/s,
    );
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(intents).toEqual([]);
  });

  it("counts an existing wSOL balance toward the SOL deposit", async () => {
    const fake = createFakeDlmmProPort({ pool: SOL_POOL });
    // 0.9 SOL already wrapped + 0.2 native SOL: the 0.1 SOL top-up fits.
    fake.solLamports.current = 250_000_000n;
    fake.tokenAtomic.set(SOL_MINT, 900_000_000n);
    await expect(makeAdapter(fake).openPosition(SINGLE_SIDED_Y_ENTER)).resolves.toMatchObject({
      txSignatures: ["fake-tx-1", "fake-tx-2"],
    });
  });

  it("refuses an underfunded non-SOL quote leg before build or intent", async () => {
    const fake = createFakeDlmmProPort();
    fake.tokenAtomic.set(FAKE_MINT_Y, 49_000_000n);
    const intents: string[] = [];
    const adapter = makeAdapter(
      fake,
      {},
      {
        onEntryIntent: async (intent) => {
          intents.push(intent.positionAddress);
        },
      },
    );
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(
      /\[insufficient-balance\].*token Y/s,
    );
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
    expect(intents).toEqual([]);
  });

  it("refuses an underfunded base token leg before build or intent", async () => {
    const fake = createFakeDlmmProPort();
    fake.tokenAtomic.set(FAKE_MINT_X, 500_000_000n);
    const intents: string[] = [];
    const adapter = makeAdapter(
      fake,
      {},
      {
        onEntryIntent: async (intent) => {
          intents.push(intent.positionAddress);
        },
      },
    );
    await expect(adapter.openPosition(ENTER_REQUEST)).rejects.toThrow(
      /\[insufficient-balance\].*token X/s,
    );
    expect(fake.callsTo("buildOpenPosition")).toHaveLength(0);
    expect(intents).toEqual([]);
  });

  it("pins the SDK's single-sided Y liquidity path below the active tick", () => {
    // Current tick 0, range [-2000, -10): `tickCurrentId >= tickUpperId`, so
    // the SDK must derive liquidity from maxTokenY alone and report zero X.
    const maxTokenY = new BN("1000000000");
    const liquidity = getLiquidityFromAmounts({
      maxTokenX: new BN(0),
      maxTokenY,
      tickLowerId: -2000,
      tickUpperId: -10,
      tickCurrentId: 0,
      currentSqrtPrice: new BN("18446744073709551616"), // 2^64 = price 1.0
    });
    expect(liquidity.isZero()).toBe(false);
    const amounts = getAmountsFromLiquidity({
      tickCurrentId: 0,
      tickLowerId: -2000,
      tickUpperId: -10,
      currentSqrtPrice: new BN("18446744073709551616"),
      liquidity,
    });
    expect(amounts.amountX.isZero()).toBe(true);
    expect(amounts.amountY.gt(new BN(0))).toBe(true);
    expect(amounts.amountY.lte(maxTokenY)).toBe(true);
  });
});

describe("DLMM Pro live adapter increase / decrease / claim", () => {
  it("increasePosition adds to a single-range position with capped other leg", async () => {
    const fake = createFakeDlmmProPort();
    const result = await makeAdapter(fake).increasePosition({
      reference: REF,
      amountXAtomic: "100000000",
      amountYAtomic: "5000000",
      base: "y",
      slippageBps: 50,
    });
    expect(fake.callsTo("buildIncreasePosition")[0]?.input).toMatchObject({
      amountXAtomic: "100500000",
      amountYAtomic: "5000000",
    });
    expect(result.txSignatures).toHaveLength(1);
  });

  it("increasePosition refuses when deposits are paused and on a missing position", async () => {
    const paused = createFakeDlmmProPort({ pool: poolRead({ addLiquidityEnabled: false }) });
    await expect(
      makeAdapter(paused).increasePosition({
        reference: REF,
        amountXAtomic: "1",
        amountYAtomic: "1",
        base: "x",
        slippageBps: 10,
      }),
    ).rejects.toThrow(/add-liquidity is disabled/);
    expect(paused.callsTo("buildIncreasePosition")).toHaveLength(0);

    const missing = createFakeDlmmProPort({ position: null });
    await expect(
      makeAdapter(missing).increasePosition({
        reference: REF,
        amountXAtomic: "1",
        amountYAtomic: "1",
        base: "x",
        slippageBps: 10,
      }),
    ).rejects.toThrow(/not found on-chain/);
  });

  it("decreasePosition preserves exit sovereignty when add-liquidity is disabled", async () => {
    const fake = createFakeDlmmProPort({ pool: poolRead({ addLiquidityEnabled: false }) });
    const result = await makeAdapter(fake).decreasePosition({
      reference: REF,
      liquidityAtomic: "500000",
      amountMinXAtomic: "0",
      amountMinYAtomic: "0",
    });
    expect(result.txSignatures).toHaveLength(1);
    expect(fake.callsTo("buildDecreasePosition")).toHaveLength(1);
  });

  it("decreasePosition enforces 0 < liquidity <= position and its own action gate", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake);
    await expect(
      adapter.decreasePosition({
        reference: REF,
        liquidityAtomic: "999999999",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).rejects.toThrow(/exceeds position/);
    await expect(
      adapter.decreasePosition({
        reference: REF,
        liquidityAtomic: "0",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).rejects.toThrow(/liquidity > 0/);
    const blocked = makeAdapter(
      createFakeDlmmProPort({ pool: poolRead({ removeLiquidityEnabled: false }) }),
    );
    await expect(
      blocked.decreasePosition({
        reference: REF,
        liquidityAtomic: "1",
        amountMinXAtomic: "0",
        amountMinYAtomic: "0",
      }),
    ).rejects.toThrow(/remove-liquidity is disabled/);
  });

  it("claimFees claims fees and rewards, prices both, and leaves principal untouched", async () => {
    const fake = createFakeDlmmProPort();
    const result = await makeAdapter(fake).claimFees(REF);
    expect(fake.callsTo("buildClaimFees")).toHaveLength(1);
    expect(fake.sent).toHaveLength(2);
    expect(result.feeXAtomic).toBe("1000");
    expect(result.feeYAtomic).toBe("2000");
    expect(result.feesUsd).toBeCloseTo(0.0001 + 0.002);
    expect(result.rewards).toHaveLength(1);
    expect(result.rewards[0]?.amountUsd).toBeCloseTo(1);
    expect(fake.position?.liquidityAtomic).toBe("1000000");
  });

  it("claimFees is an idempotent no-op when nothing is owed", async () => {
    const fake = createFakeDlmmProPort({
      position: positionRead({ feeXAtomic: "0", feeYAtomic: "0", rewards: [] }),
    });
    const result = await makeAdapter(fake).claimFees(REF);
    expect(result).toMatchObject({
      txSignatures: [],
      feeXAtomic: "0",
      feeYAtomic: "0",
      feesUsd: 0,
    });
    expect(fake.callsTo("buildClaimFees")).toHaveLength(0);
  });

  it("claimFees refuses unreadable owed balances and skips when claims are disabled", async () => {
    for (const position of [
      positionRead({ feeXAtomic: "bad" }),
      positionRead({
        rewards: [{ index: 0, mint: FAKE_REWARD_MINT, amountAtomic: "bad", decimals: 6 }],
      }),
    ]) {
      const fake = createFakeDlmmProPort({ position });
      await expect(makeAdapter(fake).claimFees(REF)).rejects.toThrow(
        /owed balances are unreadable/,
      );
      expect(fake.callsTo("buildClaimFees")).toHaveLength(0);
    }
    const disabled = createFakeDlmmProPort({ pool: poolRead({ claimFeesEnabled: false }) });
    await expect(makeAdapter(disabled).claimFees(REF)).rejects.toThrow(/fee claims are disabled/);
  });

  it("claimFees prices unpriceable rewards as null but still claims", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake, {}, { priceUsd: async () => null });
    const result = await adapter.claimFees(REF);
    expect(result.feesUsd).toBeNull();
    expect(result.rewards[0]?.amountUsd).toBeNull();
    expect(result.txSignatures).toHaveLength(2);
  });
});

describe("DLMM Pro live adapter close", () => {
  const CLOSE_REQUEST = {
    reference: REF,
    depositedUsd: 150,
    priorFeesUsd: 5,
    priorRewardsUsd: 0,
    closeCostsUsd: 2,
    entryOverheadUsd: 12,
  } as const;

  it("claims, decreases fully, closes, and books wallet-delta withdrawals once", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake);
    const result = await adapter.closePosition(CLOSE_REQUEST);
    const methods = fake.calls.map((call) => call.method);
    expect(methods.indexOf("buildClaimFees")).toBeLessThan(methods.indexOf("buildClosePosition"));
    expect(fake.callsTo("buildClosePosition")[0]?.input).toMatchObject({
      amountMinXAtomic: "0",
      amountMinYAtomic: "0",
    });
    // Claim fee + claim reward + remove liquidity + close.
    expect(result.txSignatures).toHaveLength(4);
    // Withdrawn X = principal 1 + claimed fee 0.000001; Y = 50 + 0.002.
    expect(result.withdrawnXAtomic).toBe("1000001000");
    expect(result.withdrawnYAtomic).toBe("50002000");
    expect(result.tokenXMint).toBe(FAKE_MINT_X);
    expect(result.tokenYMint).toBe(FAKE_MINT_Y);
    // Gross = token legs (100.0001 + 50.002) + the native-SOL delta (0.003
    // SOL rent refund at $100). The native leg is real cash and belongs in the
    // realized identity; the stablecoin Y leg is already inside the token legs
    // and is NOT re-added from the direct-leg composition.
    expect(result.grossWithdrawnUsd).toBeCloseTo(100.0001 + 50.002 + 0.3);
    expect(result.withdrawnUsd).toBeCloseTo(150.3021 - 12);
    expect(result.realizedPnlUsd).toBeCloseTo(150.3021 - 12 + 5 - 150 - 2);
    expect(result.pendingFeeUsd).toBeCloseTo(0.0021);
    expect(result.sweptRewards).toHaveLength(1);
    expect(result.sweptRewards[0]?.amountUsd).toBeCloseTo(1);
    // Direct leg: native SOL rent delta 0.003 SOL ($0.30) + stable Y leg $50.002.
    expect(result.directLegProceedsUsd).toBeCloseTo(50.302);
  });

  it("closes a zero-liquidity orphan by burning the NFT without a remove transaction", async () => {
    const fake = createFakeDlmmProPort({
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
        feeXAtomic: "0",
        feeYAtomic: "0",
        principalXAtomic: "0",
        principalYAtomic: "0",
        rewards: [],
      }),
    });
    const result = await makeAdapter(fake).closePosition({
      reference: REF,
      depositedUsd: 0,
      priorFeesUsd: 0,
      priorRewardsUsd: 0,
      closeCostsUsd: 0,
      entryOverheadUsd: null,
    });
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
    expect(fake.callsTo("buildClosePosition")[0]?.input).toMatchObject({
      position: { liquidityAtomic: "0" },
    });
    // Only the close tx: zero liquidity means no removal, and there is nothing to claim.
    expect(result.txSignatures).toHaveLength(1);
  });

  it("keeps EXIT working when add-liquidity is paused", async () => {
    const fake = createFakeDlmmProPort({ pool: poolRead({ addLiquidityEnabled: false }) });
    const result = await makeAdapter(fake).closePosition(CLOSE_REQUEST);
    expect(result.txSignatures.length).toBeGreaterThanOrEqual(2);
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
  });

  it("blocks close on its own PositionManagement group only", async () => {
    const fake = createFakeDlmmProPort({ pool: poolRead({ closePositionEnabled: false }) });
    await expect(makeAdapter(fake).closePosition(CLOSE_REQUEST)).rejects.toThrow(
      /position management is disabled/,
    );
    expect(fake.callsTo("buildClosePosition")).toHaveLength(0);
  });

  it("refuses an unreadable liquidity counter instead of burning a funded position", async () => {
    const fake = createFakeDlmmProPort({
      position: positionRead({ liquidityAtomic: "bad" }),
    });
    await expect(makeAdapter(fake).closePosition(CLOSE_REQUEST)).rejects.toThrow(
      /position liquidity is unreadable/,
    );
    expect(fake.callsTo("buildClosePosition")).toHaveLength(0);
  });

  it("surfaces a partial close when the NFT close fails after liquidity was removed", async () => {
    const fake = createFakeDlmmProPort({ failCloseSend: true });
    await expect(makeAdapter(fake).closePosition(CLOSE_REQUEST)).rejects.toThrow(
      /liquidity was already removed.*zero liquidity/s,
    );
    expect(fake.callsTo("buildClosePosition")).toHaveLength(1);
  });

  it("never blocks the close on pricing, but books USD fields null unpriced", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(
      fake,
      {},
      { priceUsd: async () => null, solPriceUsd: async () => null },
    );
    const result = await adapter.closePosition(CLOSE_REQUEST);
    expect(result.txSignatures).toHaveLength(4);
    expect(result.withdrawnXAtomic).toBe("1000001000");
    expect(result.grossWithdrawnUsd).toBeNull();
    expect(result.withdrawnUsd).toBeNull();
    expect(result.realizedPnlUsd).toBeNull();
    expect(result.directLegProceedsUsd).toBeNull();
  });

  it("skips pending claims when the claim group is disabled but still exits", async () => {
    const fake = createFakeDlmmProPort({ pool: poolRead({ claimFeesEnabled: false }) });
    const result = await makeAdapter(fake).closePosition(CLOSE_REQUEST);
    // remove + close only; the claim plan was skipped.
    expect(fake.callsTo("buildClaimFees")).toHaveLength(0);
    expect(result.txSignatures).toHaveLength(2);
    expect(result.sweptRewards).toEqual([]);
  });
});

describe("DLMM Pro live adapter signer integration", () => {
  it("the enabled guard accepts DPRO + access registry instructions", async () => {
    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake);
    const result = await adapter.openPosition(ENTER_REQUEST);
    expect(result.txSignatures).toHaveLength(2);
    expect(fake.sent).toHaveLength(2);
  });

  it("openPosition carries valid wallet AND ephemeral NFT-mint ed25519 signatures", async () => {
    const fake = createFakeDlmmProPort();
    const result = await makeAdapter(fake).openPosition(ENTER_REQUEST);
    const openTransaction = fake.sent[0];
    expect(openTransaction).toBeDefined();
    if (openTransaction === undefined) return;
    expect(result.reference.kind).toBe("position-nft");
    if (result.reference.kind !== "position-nft" || result.reference.nftMint === null) return;
    const nftMint = result.reference.nftMint;
    // The SDK's openPosition mints a brand-new position NFT, so the transaction
    // requires BOTH the operator wallet (fee payer) and the ephemeral NFT-mint
    // keypair. No signature may be dropped.
    expect(openTransaction.signatures.map(({ publicKey }) => publicKey.toBase58())).toEqual([
      OWNER_KEYPAIR.publicKey.toBase58(),
      nftMint,
    ]);
    for (const { signature } of openTransaction.signatures) {
      expect(signature).not.toBeNull();
    }
    // Real ed25519 verification: `serialize` checks every signature against the
    // compiled message before emitting wire bytes (`verifySignatures` does the
    // same check without serializing).
    expect(openTransaction.verifySignatures(true)).toBe(true);
    expect(openTransaction.serialize({ requireAllSignatures: true }).length).toBeGreaterThan(0);
  });

  it("openMultiRangePosition carries valid wallet AND ephemeral NFT-mint ed25519 signatures", async () => {
    const fake = createFakeDlmmProPort();
    const result = await makeAdapter(fake).openMultiRangePosition({
      poolAddress: FAKE_POOL,
      ranges: TWO_RANGES,
      sizeUsd: 150,
      amountXAtomic: "1000000000",
      amountYAtomic: "50000000",
      base: "x",
      slippageBps: 100,
    });
    const openTransaction = fake.sent[0];
    expect(openTransaction).toBeDefined();
    if (openTransaction === undefined) return;
    expect(result.reference.kind).toBe("position-nft");
    if (result.reference.kind !== "position-nft" || result.reference.nftMint === null) return;
    expect(openTransaction.signatures.map(({ publicKey }) => publicKey.toBase58())).toEqual([
      OWNER_KEYPAIR.publicKey.toBase58(),
      result.reference.nftMint,
    ]);
    for (const { signature } of openTransaction.signatures) {
      expect(signature).not.toBeNull();
    }
    expect(openTransaction.verifySignatures(true)).toBe(true);
    expect(openTransaction.serialize({ requireAllSignatures: true }).length).toBeGreaterThan(0);
  });
});

describe("DLMM Pro multi-range validation", () => {
  it("pins the SDK-verified limits", () => {
    expect(POSITION_MAX_RANGE).toBe(45);
    expect(LIMIT_ORDER_MAX_TICK).toBe(25);
    const fortyFive = Array.from({ length: 45 }, (_, index) => ({
      tickLowerId: index * 20,
      tickUpperId: index * 20 + 10,
    }));
    expect(validateDlmmProRanges(fortyFive, 10).ok).toBe(true);
    const fortySix = [...fortyFive, { tickLowerId: 900, tickUpperId: 910 }];
    expect(validateDlmmProRanges(fortySix, 10)).toMatchObject({
      ok: false,
      code: "too-many-ranges",
    });
  });

  it("admits one range and rejects zero, inverted, unaligned, unsorted, overlapping and bad spacing", () => {
    expect(validateDlmmProRanges([{ tickLowerId: -10, tickUpperId: 10 }], 10)).toEqual({
      ok: true,
      ranges: [{ tickLowerId: -10, tickUpperId: 10 }],
    });
    const cases: Array<[ReadonlyArray<DlmmProTickRange>, number, string]> = [
      [[], 10, "no-ranges"],
      [[{ tickLowerId: 10, tickUpperId: 10 }], 10, "inverted-range"],
      [[{ tickLowerId: -10, tickUpperId: 15 }], 10, "unaligned-tick"],
      [
        [
          { tickLowerId: 10, tickUpperId: 20 },
          { tickLowerId: 0, tickUpperId: 10 },
        ],
        10,
        "ranges-not-ascending",
      ],
      [
        [
          { tickLowerId: 0, tickUpperId: 20 },
          { tickLowerId: 10, tickUpperId: 30 },
        ],
        10,
        "ranges-overlap",
      ],
      [[{ tickLowerId: -10, tickUpperId: 10 }], 0, "invalid-tick-spacing"],
      [[{ tickLowerId: -443_640, tickUpperId: 10 }], 10, "tick-out-of-bounds"],
    ];
    for (const [ranges, spacing, code] of cases) {
      expect(validateDlmmProRanges(ranges, spacing)).toMatchObject({ ok: false, code });
    }
  });
});

describe("DLMM Pro live adapter multi-range", () => {
  const MULTI_ENTER = {
    poolAddress: FAKE_POOL,
    ranges: TWO_RANGES,
    sizeUsd: 150,
    amountXAtomic: "1000000000",
    amountYAtomic: "50000000",
    base: "x",
    slippageBps: 100,
  } as const;

  it("openMultiRangePosition requires the live gate and a valid 1..45 range set", async () => {
    const disabled = makeAdapter(createFakeDlmmProPort(), { enabled: false });
    await expect(disabled.openMultiRangePosition(MULTI_ENTER)).rejects.toThrow(/disabled/);

    const fake = createFakeDlmmProPort();
    const adapter = makeAdapter(fake);
    await expect(adapter.openMultiRangePosition({ ...MULTI_ENTER, ranges: [] })).rejects.toThrow(
      /no-ranges/,
    );
    await expect(
      adapter.openMultiRangePosition({
        ...MULTI_ENTER,
        ranges: [
          { tickLowerId: 0, tickUpperId: 20 },
          { tickLowerId: 10, tickUpperId: 30 },
        ],
      }),
    ).rejects.toThrow(/ranges-overlap/);
    expect(fake.callsTo("buildOpenMultiRangePosition")).toHaveLength(0);
  });

  it("openMultiRangePosition opens and adds 1..45 ranges, measuring overhead", async () => {
    const fake = createFakeDlmmProPort();
    const result = await makeAdapter(fake).openMultiRangePosition(MULTI_ENTER);
    expect(fake.callsTo("buildOpenMultiRangePosition")[0]?.input).toMatchObject({
      poolAddress: FAKE_POOL,
      ranges: TWO_RANGES,
      amountXAtomic: "1000000000",
      amountYAtomic: "50500000",
    });
    expect(fake.sent).toHaveLength(2);
    expect(result.txSignatures).toHaveLength(2);
    expect(result.entryOverheadUsd).toBeCloseTo(1);
  });

  it("addMultiRangeLiquidity requires the live gate, add-liquidity and matching slots", async () => {
    const request = {
      reference: REF,
      ranges: TWO_RANGES,
      amountXAtomic: "100000000",
      amountYAtomic: "5000000",
      base: "x",
      slippageBps: 100,
    } as const;
    const position = multiRangePositionRead();
    const disabled = makeAdapter(createFakeDlmmProPort({ position }), { enabled: false });
    await expect(disabled.addMultiRangeLiquidity(request)).rejects.toThrow(/disabled/);

    const paused = createFakeDlmmProPort({
      position,
      pool: poolRead({ addLiquidityEnabled: false }),
    });
    await expect(makeAdapter(paused).addMultiRangeLiquidity(request)).rejects.toThrow(
      /add-liquidity is disabled/,
    );

    const mismatch = createFakeDlmmProPort({ position });
    await expect(
      makeAdapter(mismatch).addMultiRangeLiquidity({
        ...request,
        ranges: [
          { tickLowerId: 0, tickUpperId: 10 },
          { tickLowerId: 10, tickUpperId: 20 },
        ],
      }),
    ).rejects.toThrow(/does not match the on-chain position slot/);
    expect(mismatch.callsTo("buildAddMultiRangeLiquidity")).toHaveLength(0);

    const fake = createFakeDlmmProPort({ position });
    const result = await makeAdapter(fake).addMultiRangeLiquidity(request);
    expect(fake.callsTo("buildAddMultiRangeLiquidity")).toHaveLength(1);
    expect(result.txSignatures).toHaveLength(1);
  });

  it("removeMultiRangeLiquidity is EXIT-sovereign and only needs its on-chain group", async () => {
    const position = multiRangePositionRead();
    const request = {
      reference: REF,
      ranges: TWO_RANGES,
      liquidityAtomic: "1500000",
      amountMinXAtomic: "0",
      amountMinYAtomic: "0",
    } as const;

    // Live flag off and add-liquidity paused must not block the exit.
    const exitSovereign = createFakeDlmmProPort({
      position,
      pool: poolRead({ addLiquidityEnabled: false }),
    });
    const result = await makeAdapter(exitSovereign, { enabled: false }).removeMultiRangeLiquidity(
      request,
    );
    expect(result.txSignatures).toHaveLength(1);
    expect(exitSovereign.callsTo("buildRemoveMultiRangeLiquidity")).toHaveLength(1);

    const blocked = createFakeDlmmProPort({
      position,
      pool: poolRead({ removeLiquidityEnabled: false }),
    });
    await expect(
      makeAdapter(blocked, { enabled: false }).removeMultiRangeLiquidity(request),
    ).rejects.toThrow(/remove-liquidity is disabled/);

    const mismatch = createFakeDlmmProPort({ position });
    await expect(
      makeAdapter(mismatch, { enabled: false }).removeMultiRangeLiquidity({
        ...request,
        ranges: TWO_RANGES.slice(0, 1),
      }),
    ).rejects.toThrow(/do not match/);
    expect(mismatch.callsTo("buildRemoveMultiRangeLiquidity")).toHaveLength(0);

    const foreign = createFakeDlmmProPort({ position, unknownProgramOnRemove: true });
    await expect(
      makeAdapter(foreign, { enabled: false }).removeMultiRangeLiquidity(request),
    ).rejects.toBeInstanceOf(SignerPolicyViolationError);
    expect(foreign.sent).toHaveLength(0);
  });
});
