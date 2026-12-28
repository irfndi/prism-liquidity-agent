import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, Transaction, TransactionInstruction } from "@solana/web3.js";
import type { MakerUnwindInput } from "../engine/maker-unwind.js";
import { LocalKeypairSigner } from "../engine/signer-service.js";
import { SignerPolicyViolationError } from "../engine/signer-policy.js";
import type { VenueLiveGateInput } from "../engine/venue-execution.js";
import {
  executeDlmmProLimitUnwind,
  inspectLimitUnwindFill,
  planDlmmProLimitUnwind,
  type DlmmProLimitUnwindDeps,
  type DlmmProLimitUnwindPlan,
} from "../engine/venues/dlmm-pro-limit-orders.js";
import type {
  DlmmProBuiltTransaction,
  DlmmProLimitOrderRead,
  DlmmProPoolRead,
  DlmmProSdkPort,
} from "../engine/venues/dlmm-pro-sdk-port.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PACKAGE_DIR = join(ROOT, "native/blood");

function hasBloodToolchain(): boolean {
  try {
    execFileSync("blood", ["--version"], { encoding: "utf8", timeout: 30_000, stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

let binaryDir = "";
let worker: ReturnType<typeof createBloodKernelWorker>;

beforeAll(() => {
  if (!hasBloodToolchain()) return;
  binaryDir = mkdtempSync(join(tmpdir(), "blood-dlmm-pro-"));
  const binary = join(binaryDir, "prism-blood-kernels");
  execFileSync("blood", ["build", "-o", binary], {
    cwd: PACKAGE_DIR,
    stdio: "pipe",
    timeout: 180_000,
  });
  worker = createBloodKernelWorker({ binary });
}, 240_000);

afterAll(() => {
  worker?.close();
  if (binaryDir.length > 0) rmSync(binaryDir, { recursive: true, force: true });
});

function kernelDeps() {
  return { worker, env: {} };
}

const DPRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";
const UNKNOWN_PROGRAM_ID = Keypair.generate().publicKey.toBase58();
const FAKE_POOL = "FakeDlmmProPool1111111111111111111111111111";
const FAKE_MINT_X = "FakeMintX1111111111111111111111111111111111";
const FAKE_MINT_Y = "FakeMintY1111111111111111111111111111111111";
const FAKE_LIMIT_ORDER = "FakeLimitOrder1111111111111111111111111111";
const FAKE_NFT = "FakeNft1111111111111111111111111111111111";
const FAKE_NFT_ACCOUNT = "FakeNftAccount111111111111111111111111111";
const OWNER_KEYPAIR = Keypair.generate();
const FAKE_OWNER = OWNER_KEYPAIR.publicKey.toBase58();

const LIVE_GATE: VenueLiveGateInput = {
  enabled: true,
  paperTrading: false,
  hasWallet: true,
  executionPortAvailable: true,
};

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

function orderRead(overrides: Partial<DlmmProLimitOrderRead> = {}): DlmmProLimitOrderRead {
  return {
    poolAddress: FAKE_POOL,
    limitOrderAddress: FAKE_LIMIT_ORDER,
    nftMint: FAKE_NFT,
    nftAccount: FAKE_NFT_ACCOUNT,
    ownerAddress: FAKE_OWNER,
    tokenXMint: FAKE_MINT_X,
    tokenYMint: FAKE_MINT_Y,
    isAskSide: true,
    lowerTickId: 10,
    upperTickId: 60,
    depositedAtomic: "1000000",
    remainingAtomic: "1000000",
    filledAtomic: "0",
    filled: false,
    cancelled: false,
    activeTickCount: 6,
    ticks: [
      {
        tickId: 10,
        depositedAtomic: "1000000",
        remainingAtomic: "1000000",
        filledAtomic: "0",
        isAsk: true,
      },
    ],
    ...overrides,
  };
}

function policyInput(overrides: Partial<MakerUnwindInput> = {}): MakerUnwindInput {
  return {
    oorSide: "below",
    activeBinId: 0,
    binStep: 10,
    hasTokenX: true,
    isQuoteStableOrSolX: false,
    positionSizeUsd: 100,
    unrealizedPnlBps: -100,
    recentDriftBps: -50,
    estimatedTakerImpactBps: 80,
    baseFeeRateBps: 20,
    relistGasCostUsd: 0.01,
    unwindStartedAtMs: null,
    nowMs: 1_000_000,
    lossCapBreached: false,
    ...overrides,
  };
}

interface FakePortOptions {
  readonly order?: DlmmProLimitOrderRead | null;
  readonly failOpenBuild?: boolean;
  readonly unknownProgramOnOpen?: boolean;
}

interface FakePort {
  readonly port: DlmmProSdkPort;
  readonly calls: Array<{ method: string; input: unknown }>;
  readonly sent: Transaction[];
  readonly order: { current: DlmmProLimitOrderRead | null };
}

const ENABLED_CONFIG = { enabled: true } as const;

function built(
  action: DlmmProBuiltTransaction["action"],
  programId: string = DPRO_PROGRAM_ID,
  extraSigners: ReadonlyArray<PublicKey> = [],
): DlmmProBuiltTransaction {
  return {
    action,
    feePayer: FAKE_OWNER,
    instructions: [
      new TransactionInstruction({
        keys: [
          { pubkey: OWNER_KEYPAIR.publicKey, isSigner: true, isWritable: true },
          ...extraSigners.map((pubkey) => ({ pubkey, isSigner: true, isWritable: true })),
        ],
        programId: new PublicKey(programId),
        data: Buffer.from([1]),
      }),
    ],
  };
}

function createFakePort(options: FakePortOptions = {}): FakePort {
  const calls: Array<{ method: string; input: unknown }> = [];
  const sent: Transaction[] = [];
  const order = { current: options.order ?? null };
  let txCounter = 0;
  const unavailable = async (): Promise<never> => {
    throw new Error("fake port: unavailable");
  };
  const port: DlmmProSdkPort = {
    readPool: unavailable,
    readPosition: unavailable,
    getLatestBlockhash: async () => "11111111111111111111111111111111",
    waitForPositionAccount: unavailable,
    sendAndConfirmTransaction: async (transaction) => {
      sent.push(transaction);
      // Real ed25519 verification: every adapter-sent transaction must be
      // fully signed, including the ephemeral NFT-mint co-signer a limit-order
      // open requires.
      transaction.serialize({ requireAllSignatures: true });
      txCounter += 1;
      return `limit-tx-${txCounter}`;
    },
    getNativeSolLamports: unavailable,
    getTokenAtomic: unavailable,
    buildOpenPosition: unavailable,
    buildOpenMultiRangePosition: unavailable,
    buildIncreasePosition: unavailable,
    buildAddMultiRangeLiquidity: unavailable,
    buildDecreasePosition: unavailable,
    buildRemoveMultiRangeLiquidity: unavailable,
    buildClaimFees: unavailable,
    buildClosePosition: unavailable,
    async readLimitOrder(input) {
      calls.push({ method: "readLimitOrder", input });
      return order.current;
    },
    async buildOpenLimitOrder(input) {
      calls.push({ method: "buildOpenLimitOrder", input });
      if (options.failOpenBuild === true) {
        throw new Error("fake port: limit order build refused");
      }
      return {
        ...built(
          "open-limit-order",
          options.unknownProgramOnOpen === true ? UNKNOWN_PROGRAM_ID : DPRO_PROGRAM_ID,
          [new PublicKey(input.nftMint)],
        ),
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
  return {
    port,
    calls,
    sent,
    order,
  };
}

function makeDeps(fake: FakePort, overrides: Partial<DlmmProLimitUnwindDeps> = {}) {
  const marketExit = vi.fn(async (reason: string) => ({
    txSignatures: [`market-exit:${reason}`],
  }));
  return {
    deps: {
      port: fake.port,
      gate: LIVE_GATE,
      signer: LocalKeypairSigner.fromKeypair(OWNER_KEYPAIR),
      ownerAddress: FAKE_OWNER,
      marketExit,
      ...overrides,
    },
    marketExit,
  };
}

async function placePlan(
  policyOverrides: Partial<MakerUnwindInput> = {},
  amountXAtomic = "1000000",
): Promise<DlmmProLimitUnwindPlan> {
  return planDlmmProLimitUnwind(
    policyInput(policyOverrides),
    poolRead({ tickSpacing: 1 }),
    { amountXAtomic, existingOrder: null },
    ENABLED_CONFIG,
    kernelDeps(),
  );
}

describe.skipIf(!hasBloodToolchain())("DLMM Pro limit-order planner", () => {
  it("places a spacing-aligned ask strictly above the active tick", async () => {
    const plan = await placePlan();
    expect(plan.kind).toBe("place-limit-order");
    if (plan.kind !== "place-limit-order") return;
    expect(plan.isAskSide).toBe(true);
    expect(plan.lowerTickId).toBe(1);
    expect(plan.upperTickId).toBe(6);
    expect(plan.lowerTickId).toBeGreaterThan(poolRead({ tickSpacing: 1 }).tickCurrentId ?? 0);
    expect(plan.ticks.map((tick) => tick.tickId)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const tick of plan.ticks) {
      expect(tick.tickId % 1).toBe(0);
      expect(BigInt(tick.amountAtomic)).toBeGreaterThan(0n);
    }
    expect(BigInt(plan.maxAmountAtomic)).toBe(1_000_000n);
    expect(plan.expectedEdgeBps).toBeGreaterThan(0);
  });

  it("falls back to market exit for every maker safety reason", async () => {
    const cases: Array<[Partial<MakerUnwindInput>, string]> = [
      [{ isQuoteStableOrSolX: true }, "quote-leg-x"],
      [{ hasTokenX: false }, "no-token-x"],
      [{ oorSide: "in" }, "not-oor-below"],
      [{ lossCapBreached: true }, "loss-cap"],
      [{ recentDriftBps: -400 }, "downtrend-break"],
      [{ estimatedTakerImpactBps: 1 }, "unprofitable-vs-gas"],
    ];
    for (const [overrides, reason] of cases) {
      const plan = await placePlan(overrides);
      expect(plan).toEqual({ kind: "fallback-market-exit", reason });
    }
  });

  it("cancels an open order on loss cap, timeout and downtrend (EXIT sovereignty)", async () => {
    const lossCap = await planDlmmProLimitUnwind(
      policyInput({ lossCapBreached: true }),
      poolRead(),
      { amountXAtomic: "1000000", existingOrder: orderRead() },
      ENABLED_CONFIG,
      kernelDeps(),
    );
    expect(lossCap).toEqual({ kind: "cancel-and-market-exit", reason: "loss-cap" });

    const timeout = await planDlmmProLimitUnwind(
      policyInput({ nowMs: 2_000_000, unwindStartedAtMs: 0 }),
      poolRead(),
      { amountXAtomic: "1000000", existingOrder: orderRead() },
      ENABLED_CONFIG,
      kernelDeps(),
    );
    expect(timeout).toEqual({ kind: "cancel-and-market-exit", reason: "timeout" });

    const downtrend = await planDlmmProLimitUnwind(
      policyInput({ recentDriftBps: -400 }),
      poolRead(),
      { amountXAtomic: "1000000", existingOrder: orderRead() },
      ENABLED_CONFIG,
      kernelDeps(),
    );
    expect(downtrend).toEqual({ kind: "cancel-and-market-exit", reason: "downtrend-break" });
  });

  it("holds an open order inside its window and cancels when the order is filled", async () => {
    const hold = await planDlmmProLimitUnwind(
      policyInput({ unwindStartedAtMs: 999_000 }),
      poolRead(),
      { amountXAtomic: "1000000", existingOrder: orderRead() },
      ENABLED_CONFIG,
      kernelDeps(),
    );
    expect(hold.kind).toBe("hold-limit-order");
    if (hold.kind === "hold-limit-order") expect(hold.remainingMs).toBeGreaterThan(0);

    const filled = await planDlmmProLimitUnwind(
      policyInput({ unwindStartedAtMs: 999_000 }),
      poolRead(),
      {
        amountXAtomic: "1000000",
        existingOrder: orderRead({ filled: true, remainingAtomic: "0" }),
      },
      ENABLED_CONFIG,
      kernelDeps(),
    );
    expect(filled).toEqual({ kind: "cancel-and-market-exit", reason: "filled" });
  });

  it("rejects unusable geometry, pools and amounts before any SDK call", async () => {
    expect(await placePlan({}, "3")).toEqual({
      kind: "fallback-market-exit",
      reason: "amount-unusable",
    });
    expect(
      await planDlmmProLimitUnwind(
        policyInput(),
        { tickSpacing: null, tickCurrentId: 0 },
        { amountXAtomic: "1000000", existingOrder: null },
        ENABLED_CONFIG,
        kernelDeps(),
      ),
    ).toEqual({ kind: "fallback-market-exit", reason: "invalid-pool" });
    const tooWide = await planDlmmProLimitUnwind(
      policyInput(),
      poolRead(),
      { amountXAtomic: "1000000", existingOrder: null },
      { enabled: true, widthBins: 300 },
      kernelDeps(),
    );
    expect(tooWide).toEqual({ kind: "fallback-market-exit", reason: "span-too-wide" });
  });
});

describe.skipIf(!hasBloodToolchain())("DLMM Pro limit-order execution", () => {
  it("places through the policy-guarded signer when every live gate holds", async () => {
    const fake = createFakePort();
    const { deps, marketExit } = makeDeps(fake);
    const plan = await placePlan();
    const result = await executeDlmmProLimitUnwind(deps, {
      plan,
      pool: poolRead({ tickSpacing: 1 }),
      existingOrder: null,
    });
    expect(result.kind).toBe("placed");
    expect(fake.sent).toHaveLength(1);
    expect(marketExit).not.toHaveBeenCalled();
    if (result.kind !== "placed") return;
    const openTransaction = fake.sent[0];
    expect(openTransaction).toBeDefined();
    if (openTransaction === undefined) return;
    // The SDK's openLimitOrder mints a brand-new NFT, so both the operator
    // wallet and the ephemeral NFT-mint keypair must have valid signatures.
    expect(openTransaction.signatures.map(({ publicKey }) => publicKey.toBase58())).toEqual([
      OWNER_KEYPAIR.publicKey.toBase58(),
      result.nftMint,
    ]);
    for (const { signature } of openTransaction.signatures) {
      expect(signature).not.toBeNull();
    }
    expect(openTransaction.verifySignatures(true)).toBe(true);
    expect(openTransaction.serialize({ requireAllSignatures: true }).length).toBeGreaterThan(0);
    const call = fake.calls.find((entry) => entry.method === "buildOpenLimitOrder");
    expect(call?.input).toMatchObject({
      poolAddress: FAKE_POOL,
      tokenMint: FAKE_MINT_X,
      isAskSide: true,
      maxAmountAtomic: "1000000",
    });
    if (call === undefined) return;
    // SAFETY: the fake port records the exact request object it was called
    // with; this test constructed that object with a `ticks` array above.
    const ticks = (call.input as { ticks: Array<{ tickId: number }> }).ticks;
    expect(ticks.map((tick) => tick.tickId)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("falls back to market exit when the live gate or add side is off", async () => {
    for (const [gate, pool, reason] of [
      [{ ...LIVE_GATE, enabled: false }, poolRead(), "live-gate"],
      [LIVE_GATE, poolRead({ addLiquidityEnabled: false }), "add-liquidity-disabled"],
      [
        LIVE_GATE,
        poolRead({ circuitBreaker: { initialized: true, disabledActionsMask: "8" } }),
        "open-limit-order-disabled",
      ],
    ] as const) {
      const fake = createFakePort();
      const { deps, marketExit } = makeDeps(fake, { gate });
      const result = await executeDlmmProLimitUnwind(deps, {
        plan: await placePlan(),
        pool,
        existingOrder: null,
      });
      expect(result.kind).toBe("market-exit");
      if (result.kind !== "market-exit") continue;
      expect(result.reason).toContain(reason);
      expect(fake.calls.some((entry) => entry.method === "buildOpenLimitOrder")).toBe(false);
      expect(marketExit).toHaveBeenCalledOnce();
    }
  });

  it("falls back to market exit when placement is rejected by the SDK", async () => {
    const fake = createFakePort({ failOpenBuild: true });
    const { deps, marketExit } = makeDeps(fake);
    const result = await executeDlmmProLimitUnwind(deps, {
      plan: await placePlan(),
      pool: poolRead({ tickSpacing: 1 }),
      existingOrder: null,
    });
    expect(result.kind).toBe("market-exit");
    if (result.kind !== "market-exit") return;
    expect(result.reason).toContain("placement-rejected");
    expect(marketExit).toHaveBeenCalledOnce();
  });

  it("cancels and closes an open order with the live flag off and deposits paused", async () => {
    const fake = createFakePort({ order: orderRead() });
    const { deps, marketExit } = makeDeps(fake, {
      gate: { ...LIVE_GATE, enabled: false },
    });
    const result = await executeDlmmProLimitUnwind(deps, {
      plan: { kind: "cancel-and-market-exit", reason: "loss-cap" },
      pool: poolRead({ addLiquidityEnabled: false }),
      existingOrder: orderRead(),
    });
    expect(result.kind).toBe("cancelled");
    if (result.kind !== "cancelled") return;
    expect(result.txSignatures).toHaveLength(2);
    expect(fake.calls.map((entry) => entry.method)).toEqual([
      "buildCancelLimitOrder",
      "buildCloseLimitOrder",
    ]);
    expect(fake.sent).toHaveLength(2);
    expect(marketExit).toHaveBeenCalledWith("loss-cap");
  });

  it("holds a live order and cancels it on the next read when filled", async () => {
    const open = createFakePort({ order: orderRead() });
    const held = await executeDlmmProLimitUnwind(makeDeps(open).deps, {
      plan: { kind: "hold-limit-order", remainingMs: 1000, reason: "holding" },
      pool: poolRead(),
      existingOrder: orderRead(),
    });
    expect(held.kind).toBe("holding");
    expect(open.sent).toHaveLength(0);

    const filled = createFakePort({
      order: orderRead({ filled: true, remainingAtomic: "0", filledAtomic: "1000000" }),
    });
    const closed = await executeDlmmProLimitUnwind(makeDeps(filled).deps, {
      plan: { kind: "hold-limit-order", remainingMs: 1000, reason: "holding" },
      pool: poolRead(),
      existingOrder: orderRead(),
    });
    expect(closed.kind).toBe("cancelled");
    if (closed.kind === "cancelled") expect(closed.reason).toBe("filled");
  });

  it("never cancels when the on-chain close group is disabled", async () => {
    const fake = createFakePort({ order: orderRead() });
    const { deps } = makeDeps(fake);
    await expect(
      executeDlmmProLimitUnwind(deps, {
        plan: { kind: "cancel-and-market-exit", reason: "timeout" },
        pool: poolRead({
          circuitBreaker: { initialized: true, disabledActionsMask: "16" },
        }),
        existingOrder: orderRead(),
      }),
    ).rejects.toThrow(/close-limit-order is disabled on-chain/);
    expect(fake.sent).toHaveLength(0);
  });

  it("enforces the DLMM Pro signer allowlist on placement", async () => {
    const fake = createFakePort({ unknownProgramOnOpen: true });
    const { deps, marketExit } = makeDeps(fake);
    await expect(
      executeDlmmProLimitUnwind(deps, {
        plan: await placePlan(),
        pool: poolRead({ tickSpacing: 1 }),
        existingOrder: null,
      }),
    ).rejects.toBeInstanceOf(SignerPolicyViolationError);
    expect(fake.sent).toHaveLength(0);
    expect(marketExit).not.toHaveBeenCalled();
  });

  it("reads fill state via inspectLimitUnwindFill", async () => {
    const fake = createFakePort({ order: orderRead() });
    expect(
      await inspectLimitUnwindFill(fake.port, {
        poolAddress: FAKE_POOL,
        nftMint: FAKE_NFT,
        ownerAddress: FAKE_OWNER,
      }),
    ).toMatchObject({ filled: false, cancelled: false });
    const missing = createFakePort({ order: null });
    expect(
      await inspectLimitUnwindFill(missing.port, {
        poolAddress: FAKE_POOL,
        nftMint: FAKE_NFT,
        ownerAddress: FAKE_OWNER,
      }),
    ).toBeNull();
  });
});
