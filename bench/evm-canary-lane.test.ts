/**
 * Wave 9C-1: autonomous Base/BSC EVM micro-canary lane.
 *
 * Failure modes pinned:
 *  - the lane is idle when disabled, paper, pool-less, or missing a gas price;
 *  - open happy path writes one ledger row with measured deposit/gas and the
 *    plan's shadow fields (paper PnL stays NULL);
 *  - the one-open invariant survives ticks, ambiguous mints and recovery;
 *  - EXIT sovereignty: age, measured loss, two consecutive adverse-side ticks
 *    and an externally vanished position all close, even while disabled or
 *    after daily caps are exhausted;
 *  - daily entry/gas/loss caps derive from the ledger and block ENTER only;
 *  - valuation vectors (below/inside/above/zero) and bad inputs;
 *  - `prism evm lane status --json` is read-only and reports the live state.
 */
import { Database } from "bun:sqlite";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import { decodeFunctionData, encodeAbiParameters, parseAbi, type Address, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { drainEvmCanaryLaneFiber, runEvmCanaryLaneLoop } from "../engine/cycle/evm-canary-loop.js";
import { createDatabase } from "../engine/db.js";
import {
  evmCanaryGasComponentsMigration,
  evmCanaryPreMintGasMigration,
  evmCanaryTradeQueryIndexesMigration,
  evmCanaryTradesMigration,
} from "../engine/db/tail-migrations.js";
import { parseEvmPoolAddressList } from "../engine/config/parse.js";
import { EVM_LIVE_DEFAULTS } from "../engine/config/evm-live-defaults.js";
import { loadEvmLiveSection } from "../engine/config/sections/evm-live.js";
import type { ConfigLoadHelpers } from "../engine/config/load-helpers.js";
import { evmCanaryCapsFromConfig } from "../engine/evm-canary-status.js";
import {
  createEvmCanaryLedger,
  summarizeEvmCanaryDay,
  type EvmCanaryLedger,
  type EvmCanaryTradeInsert,
  type EvmCanaryTradePatch,
  type EvmCanaryTradeRecord,
  type EvmCanaryTradeStatus,
} from "../engine/evm-canary-ledger.js";
import {
  decideEvmCanaryAction,
  type EvmCanaryCloseReason,
  type EvmCanaryDecisionState,
  type EvmCanaryIdleCode,
  type EvmCanaryPolicy,
  type EvmCanaryOpenPositionState,
} from "../engine/venues/evm-canary-decision.js";
import {
  runEvmCanaryTick,
  utcDayStartMs,
  type EvmCanaryTickDecision,
  type EvmCanaryTickDeps,
} from "../engine/venues/evm-canary-lane.js";
import {
  evmAmountUsd,
  evmBasePriceSettlement,
  evmClmmPositionValue,
} from "../engine/venues/evm-clmm-position-value.js";
import { evmOwnerStatusFromRevert } from "../engine/venues/evm-owner-status.js";
import {
  computeBelowSpotSingleSidedTicks,
  type EvmClmmLivePort,
} from "../engine/venues/evm-clmm-live.js";
import {
  evmLiquidityForAmount0,
  evmLiquidityForAmount1,
  evmSqrtRatioAtTick,
} from "../engine/venues/evm-clmm-math.js";
import {
  EVM_LIVE_SETTLEMENT_TOKENS,
  createSequentialNonceManager,
} from "../engine/venues/evm-live-guardrails.js";
import {
  EVM_CLMM_CONTRACTS,
  EvmReplacementRejectedError,
  type EvmNpmPositionState,
  type EvmPoolMeta,
  type EvmPoolSlot0,
  type EvmReceiptReplacementHint,
  type EvmTxLog,
  type EvmTxReceipt,
} from "../engine/venues/evm-viem-port.js";
import type { EvmTransactionWithFees } from "../engine/venues/evm-live-guardrails.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT = path.join(__dirname, "tmp-e2e", "evm-canary-lane-status.json");

const WETH: Address = "0x4200000000000000000000000000000000000006";
const BASE_USDC: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const OWNER: Address = "0x2222222222222222222222222222222222222222";
const POOL: Address = "0x00000000000000000000000000000000000000aa";
const NPM: Address = EVM_CLMM_CONTRACTS.base.nonfungiblePositionManager;
const TOKEN_ID = 4242n;
const GAS_PER_TX = 60_000n;
const GAS_PRICE_WEI = 1_000_000_000n;
const NATIVE_PRICE_USD = 3_000;
const ENTRY_TICK = 80_073;
const ENTRY_DEPOSIT_ATOMIC = 20_000_000n; // $20 USDC
const NOW = Date.UTC(2027, 0, 1, 12, 0, 0);
const SETTLEMENT = EVM_LIVE_SETTLEMENT_TOKENS.base;

function requireNonNull<T>(value: T | null, message: string): T {
  if (value === null) throw new Error(message);
  return value;
}

const TICKS = requireNonNull(
  computeBelowSpotSingleSidedTicks({
    currentTick: ENTRY_TICK,
    tickSpacing: 10,
    lowerDropPct: 0.25,
    upperDropPct: 0.01,
    quoteIsToken0: false,
  }),
  "test range is unusable",
);
const SQRT_LOWER = requireNonNull(evmSqrtRatioAtTick(TICKS.tickLower), "lower sqrt unusable");
const SQRT_UPPER = requireNonNull(evmSqrtRatioAtTick(TICKS.tickUpper), "upper sqrt unusable");
const POSITION_LIQUIDITY = evmLiquidityForAmount1(ENTRY_DEPOSIT_ATOMIC, SQRT_LOWER, SQRT_UPPER);
const ENTRY_SQRT = requireNonNull(evmSqrtRatioAtTick(ENTRY_TICK), "entry sqrt unusable");

/** Mirrored band for settlement-as-token0 pools (band ABOVE spot). */
const Q0_TICKS = requireNonNull(
  computeBelowSpotSingleSidedTicks({
    currentTick: ENTRY_TICK,
    tickSpacing: 10,
    lowerDropPct: 0.25,
    upperDropPct: 0.01,
    quoteIsToken0: true,
  }),
  "quote-is-token0 range is unusable",
);
const Q0_LIQUIDITY = evmLiquidityForAmount0(
  ENTRY_DEPOSIT_ATOMIC,
  requireNonNull(evmSqrtRatioAtTick(Q0_TICKS.tickLower), "q0 lower sqrt unusable"),
  requireNonNull(evmSqrtRatioAtTick(Q0_TICKS.tickUpper), "q0 upper sqrt unusable"),
);
const Q0_POOL: EvmPoolMeta = {
  token0: BASE_USDC,
  token1: WETH,
  fee: 500,
  tickSpacing: 10,
};

const TRANSFER_TOPIC: Hex = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_TOPIC: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
const INCREASE_LIQUIDITY_TOPIC: Hex =
  "0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f";
const COLLECT_TOPIC: Hex = "0x40d0efd1a53d60ecbf40971b9daf7dc90178c3aadc7aab1765632738fa8b8f01";
const MINT_SELECTOR = "0x88316456";
const APPROVE_SELECTOR = "0x095ea7b3";
const DECREASE_SELECTOR = "0x0c49ccbe";
const COLLECT_SELECTOR = "0xfc6f7865";
const BURN_SELECTOR = "0x42966c68";

const NPM_ABI = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
]);

const BASE_POOL: EvmPoolMeta = { token0: WETH, token1: BASE_USDC, fee: 500, tickSpacing: 10 };

function selectorOf(data: string): string {
  return data.slice(0, 10).toLowerCase();
}

function addressTopic(address: string): Hex {
  // SAFETY: the template is exactly 0x + 64 lower-cased hex chars.
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}` as Hex;
}

function bigintTopic(value: bigint): Hex {
  // SAFETY: uint256 hex is padded to exactly 64 chars; the template is 0x + hex.
  return `0x${value.toString(16).padStart(64, "0")}` as Hex;
}

// ---------------------------------------------------------------------------
// Fake transport port
// ---------------------------------------------------------------------------

interface FakeState {
  chainId: number;
  pool: EvmPoolMeta;
  slot0: EvmPoolSlot0;
  position: EvmNpmPositionState;
  signerAddress: Address | null;
  positionOwner: Address;
  ownerOfReverts: boolean;
  factoryPool: Address;
  allowanceAtomic: bigint;
  quoteBalanceAtomic: bigint;
  nativeBalanceWei: bigint;
  gasPerTx: bigint;
  gasPriceWei: bigint;
  l1FeeWei: bigint | null;
  /** Selectors whose receipt status is `reverted`. */
  revertSelectors: Set<string>;
  /** Selectors whose pre-flight `eth_call` reverts (nothing is broadcast). */
  preflightRevertSelectors: Set<string>;
  /** Selectors whose first receipt wait throws (node lag), then recovers. */
  unreadableOnceSelectors: Set<string>;
  /** Selectors whose broadcast throws (ambiguous submitted outcome). */
  failSendSelectors: Set<string>;
  poolReadFails: boolean;
  /** Collect-log cash returned by a close. */
  collect0: bigint;
  collect1: bigint;
  sent: Array<{ readonly data: string; readonly selector: string }>;
  receipts: Map<string, EvmTxReceipt>;
  extraReceipts: Map<string, EvmTxReceipt>;
  consumedUnreadable: Set<string>;
  pendingNonce: number;
  /** Artificial broadcast latency for shutdown-drain tests. */
  sendDelayMs: number;
  /** Make the mint receipt wait throw a replacement (a different call mined). */
  replaceMintReceipt: boolean;
  /** Selectors whose receipt omits the OP-stack L1 fee (gas unmeasurable). */
  l1FeeNullSelectors: Set<string>;
}

interface FakePort {
  readonly port: EvmClmmLivePort;
  readonly state: FakeState;
}

function buildReceipt(state: FakeState, tx: EvmTransactionWithFees, txHash: string): EvmTxReceipt {
  const selector = selectorOf(tx.data);
  const logs: EvmTxLog[] = [];
  if (selector === MINT_SELECTOR) {
    // SAFETY: every transaction in this fake is ABI-encoded 0x calldata.
    const decoded = decodeFunctionData({ abi: NPM_ABI, data: tx.data as Hex });
    if (decoded.functionName !== "mint") throw new Error("not a mint calldata");
    logs.push({
      address: NPM,
      topics: [TRANSFER_TOPIC, ZERO_TOPIC, addressTopic(OWNER), bigintTopic(TOKEN_ID)],
      data: "0x",
    });
    logs.push({
      address: NPM,
      topics: [INCREASE_LIQUIDITY_TOPIC, bigintTopic(TOKEN_ID)],
      data: encodeAbiParameters(
        [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
        [POSITION_LIQUIDITY, decoded.args[0].amount0Desired, decoded.args[0].amount1Desired],
      ),
    });
    state.position = {
      ...state.position,
      liquidity: POSITION_LIQUIDITY,
    };
  }
  if (selector === COLLECT_SELECTOR) {
    logs.push({
      address: NPM,
      topics: [COLLECT_TOPIC, bigintTopic(TOKEN_ID)],
      data: encodeAbiParameters(
        [{ type: "address" }, { type: "uint256" }, { type: "uint256" }],
        [OWNER, state.collect0, state.collect1],
      ),
    });
  }
  return {
    status: state.revertSelectors.has(selector) ? "reverted" : "success",
    transactionHash: txHash,
    gasUsed: state.gasPerTx,
    effectiveGasPriceWei: state.gasPriceWei,
    l1FeeWei: state.l1FeeNullSelectors.has(selector) ? null : state.l1FeeWei,
    logs,
    blockNumber: 1n,
  };
}

function createFakePort(overrides: Partial<FakeState> = {}): FakePort {
  const state: FakeState = {
    chainId: SETTLEMENT.chainId,
    pool: BASE_POOL,
    slot0: { sqrtPriceX96: ENTRY_SQRT, tick: ENTRY_TICK },
    position: {
      token0: WETH,
      token1: BASE_USDC,
      fee: 500,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
      liquidity: POSITION_LIQUIDITY,
      tokensOwed0: 0n,
      tokensOwed1: 0n,
    },
    signerAddress: OWNER,
    positionOwner: OWNER,
    ownerOfReverts: false,
    factoryPool: POOL,
    allowanceAtomic: 0n,
    quoteBalanceAtomic: 100_000_000n,
    nativeBalanceWei: 10n ** 18n,
    gasPerTx: GAS_PER_TX,
    gasPriceWei: GAS_PRICE_WEI,
    l1FeeWei: 0n,
    revertSelectors: new Set(),
    preflightRevertSelectors: new Set(),
    unreadableOnceSelectors: new Set(),
    failSendSelectors: new Set(),
    poolReadFails: false,
    collect0: 0n,
    collect1: 10_000_000n,
    sent: [],
    receipts: new Map(),
    extraReceipts: new Map(),
    consumedUnreadable: new Set(),
    pendingNonce: 0,
    sendDelayMs: 0,
    replaceMintReceipt: false,
    l1FeeNullSelectors: new Set(),
    ...overrides,
  };
  const port: EvmClmmLivePort = {
    signerAddress: state.signerAddress,
    getChainId: async () => state.chainId,
    ethCall: async (tx) =>
      state.preflightRevertSelectors.has(selectorOf(tx.data))
        ? { ok: false, revertReason: "execution reverted" }
        : { ok: true, returnData: "0x" },
    estimateGas: async () => state.gasPerTx,
    getGasPriceWei: async () => state.gasPriceWei,
    sendTransaction: async (tx) => {
      if (state.sendDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.sendDelayMs));
      }
      const selector = selectorOf(tx.data);
      if (state.failSendSelectors.has(selector)) {
        throw new Error("node dropped the connection after accepting the payload");
      }
      const txHash = `0x${(state.sent.length + 1).toString(16).padStart(64, "0")}`;
      state.sent.push({ data: tx.data, selector });
      state.receipts.set(txHash, buildReceipt(state, tx, txHash));
      state.pendingNonce += 1;
      return { txHash };
    },
    getPendingTransactionCount: async () => state.pendingNonce,
    readErc20Allowance: async () => state.allowanceAtomic,
    readErc20Balance: async () => state.quoteBalanceAtomic,
    readNativeBalance: async () => state.nativeBalanceWei,
    readErc20Decimals: async (token) => {
      const normalized = token.toLowerCase();
      if (normalized === WETH.toLowerCase()) return 18;
      if (normalized === BASE_USDC.toLowerCase()) return 6;
      throw new Error("unknown token decimals");
    },
    readPoolSlot0: async () => {
      if (state.poolReadFails) throw new Error("rpc unavailable");
      return state.slot0;
    },
    readPoolMeta: async () => state.pool,
    readFactoryPool: async () => state.factoryPool,
    readNpmPosition: async () => state.position,
    readNpmOwner: async () => {
      if (state.ownerOfReverts) throw new Error("execution reverted: nonexistent token");
      return state.positionOwner;
    },
    readNpmOwnerStatus: async () => (state.ownerOfReverts ? "missing" : "owned"),
    waitForReceipt: async (txHash: string, _hint?: EvmReceiptReplacementHint) => {
      if (state.replaceMintReceipt && findSelector(state, txHash) === MINT_SELECTOR) {
        // SAFETY: 0x + 64 hex chars is a transaction hash.
        const replacementHash = `0x${"ef".repeat(32)}` as Hex;
        const replacement: EvmTxReceipt = {
          status: "success",
          transactionHash: replacementHash,
          gasUsed: GAS_PER_TX,
          effectiveGasPriceWei: GAS_PRICE_WEI,
          l1FeeWei: 0n,
          logs: [],
          blockNumber: 1n,
        };
        state.extraReceipts.set(replacementHash, replacement);
        throw new EvmReplacementRejectedError("nonce consumed by a different call", replacement);
      }
      const receipt = state.extraReceipts.get(txHash) ?? state.receipts.get(txHash);
      if (receipt === undefined) throw new Error("no receipt recorded");
      const selector = findSelector(state, txHash);
      if (state.unreadableOnceSelectors.has(selector) && !state.consumedUnreadable.has(txHash)) {
        state.consumedUnreadable.add(txHash);
        throw new Error("receipt temporarily unavailable");
      }
      return receipt;
    },
  };
  return { port, state };
}

function findSelector(state: FakeState, txHash: string): string {
  const index = Number.parseInt(txHash.slice(2), 16) - 1;
  return state.sent[index]?.selector ?? "";
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

interface Harness {
  readonly db: Database;
  readonly ledger: EvmCanaryLedger;
  readonly port: EvmClmmLivePort;
  readonly state: FakeState;
  readonly nonceManager: ReturnType<typeof createSequentialNonceManager>;
  readonly adverseStreak: Map<string, number>;
}

function createHarness(overrides: Partial<FakeState> = {}): Harness {
  const db = new Database(":memory:");
  evmCanaryTradesMigration.up(db);
  evmCanaryTradeQueryIndexesMigration.up(db);
  evmCanaryPreMintGasMigration.up(db);
  evmCanaryGasComponentsMigration.up(db);
  const fake = createFakePort(overrides);
  const ledger = createEvmCanaryLedger(db);
  const nonceManager = createSequentialNonceManager({
    chainId: SETTLEMENT.chainId,
    ownerAddress: OWNER,
    port: fake.port,
  });
  return {
    db,
    ledger,
    port: fake.port,
    state: fake.state,
    nonceManager,
    adverseStreak: new Map(),
  };
}

function testPolicy(overrides: Partial<EvmCanaryPolicy> = {}): EvmCanaryPolicy {
  return {
    enabled: true,
    paperTrading: false,
    chain: "base",
    pools: [POOL],
    maxSizeUsd: 20,
    maxGasUsd: 0.5,
    maxHoldMs: 7_200_000,
    entryCooldownMs: 1_800_000,
    maxDailyEntries: 12,
    maxDailyLossUsd: 5,
    maxDailyGasUsd: 2,
    exitLossPct: 0.1,
    lowerDropPct: 0.25,
    upperDropPct: 0.01,
    nativePriceUsd: NATIVE_PRICE_USD,
    ...overrides,
  };
}

function depsFor(harness: Harness, policy: EvmCanaryPolicy = testPolicy()): EvmCanaryTickDeps {
  return {
    policy,
    ledger: harness.ledger,
    port: harness.port,
    nonceManager: harness.nonceManager,
    adverseStreak: harness.adverseStreak,
  };
}

async function tick(harness: Harness, nowMs: number, policy?: EvmCanaryPolicy) {
  return Effect.runPromise(runEvmCanaryTick(depsFor(harness, policy), nowMs));
}

function baseTrade(overrides: Partial<EvmCanaryTradeInsert> = {}): EvmCanaryTradeInsert {
  return {
    tradeId: `row-${Math.random().toString(16).slice(2)}`,
    chain: "base",
    chainId: SETTLEMENT.chainId,
    protocol: "uniswap-v3",
    poolAddress: POOL.toLowerCase(),
    tokenId: TOKEN_ID.toString(),
    settlementSymbol: SETTLEMENT.symbol,
    status: "open",
    openedAtMs: NOW - 60_000,
    closedAtMs: null,
    depositedUsd: 20,
    liveFillPriceUsd: null,
    liveGasUsd: 0.0002,
    liveFeesUsd: null,
    liveNetPnlUsd: null,
    paperFillPriceUsd: null,
    paperGasUsd: null,
    openTxHash: null,
    closeTxHash: null,
    notes: null,
    ...overrides,
  };
}

async function seed(harness: Harness, trade: EvmCanaryTradeInsert): Promise<void> {
  await Effect.runPromise(harness.ledger.insertEvmCanaryTrade(trade));
}

async function readTrades(harness: Harness): Promise<ReadonlyArray<EvmCanaryTradeRecord>> {
  return Effect.runPromise(harness.ledger.listEvmCanaryTradesSince("base", 0));
}

async function readRow(harness: Harness, tradeId: string): Promise<EvmCanaryTradeRecord | null> {
  const rows = await readTrades(harness);
  return rows.find((row) => row.tradeId === tradeId) ?? null;
}

function setPriceTick(harness: Harness, tickValue: number): void {
  const sqrt = evmSqrtRatioAtTick(tickValue);
  if (sqrt === null) throw new Error("bad tick");
  harness.state.slot0 = { sqrtPriceX96: sqrt, tick: tickValue };
}

// ---------------------------------------------------------------------------
// Decision table (pure)
// ---------------------------------------------------------------------------

describe("EVM_LIVE_POOLS parsing", () => {
  it("normalizes, dedupes and case-folds the allowlist", () => {
    const parsed = parseEvmPoolAddressList(
      `${POOL}, 0x${POOL.slice(2).toUpperCase()}, 0x${"11".repeat(20)}`,
    );
    expect(parsed.ok).toBe(true);
    expect(parsed.addresses).toEqual([POOL, `0x${"11".repeat(20)}`]);
  });

  it("fails the whole list on an invalid or zero address", () => {
    expect(parseEvmPoolAddressList("").ok).toBe(true);
    const bad = parseEvmPoolAddressList(`${POOL},not-an-address`);
    expect(bad.ok).toBe(false);
    expect(bad.invalid).toEqual(["not-an-address"]);
    expect(bad.addresses).toEqual([]);
    expect(parseEvmPoolAddressList("0x0000000000000000000000000000000000000000").ok).toBe(false);
  });
});

function decisionState(overrides: Partial<EvmCanaryDecisionState> = {}): EvmCanaryDecisionState {
  return {
    openPositions: [],
    pendingTrades: [],
    caps: { entriesToday: 0, gasUsdToday: 0, realizedLossUsdToday: 0 },
    poolActivity: [],
    ...overrides,
  };
}

function openPositionState(
  trade: Partial<EvmCanaryTradeRecord>,
  tickValue: number,
  adverseStreak = 0,
): EvmCanaryOpenPositionState {
  return {
    trade: {
      tradeId: "decision-row",
      chain: "base",
      chainId: SETTLEMENT.chainId,
      protocol: "uniswap-v3",
      poolAddress: POOL.toLowerCase(),
      tokenId: TOKEN_ID.toString(),
      settlementSymbol: SETTLEMENT.symbol,
      status: "open",
      openedAtMs: NOW - 60_000,
      closedAtMs: null,
      depositedUsd: 20,
      liveFillPriceUsd: null,
      liveGasUsd: 0.0002,
      liveFeesUsd: null,
      liveNetPnlUsd: null,
      preMintGasUsd: null,
      entryGasUsd: null,
      closeGasUsd: null,
      lastCloseAttemptAtMs: null,
      paperFillPriceUsd: null,
      paperGasUsd: null,
      paperFeesUsd: null,
      paperNetPnlUsd: null,
      openTxHash: null,
      closeTxHash: null,
      notes: null,
      ...trade,
    },
    observation: {
      kind: "tracked",
      markUsd: 20,
      currentTick: tickValue,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
    },
    adverseStreak,
  };
}

describe("decideEvmCanaryAction", () => {
  it("is idle in paper mode before reading any position", () => {
    const action = decideEvmCanaryAction(decisionState(), testPolicy({ paperTrading: true }), NOW);
    expect(action.kind).toBe("idle");
    if (action.kind === "idle") expect(action.code).toBe("paper-mode");
  });

  it("is idle when disabled with nothing open", () => {
    const action = decideEvmCanaryAction(decisionState(), testPolicy({ enabled: false }), NOW);
    expect(action.kind).toBe("idle");
    if (action.kind === "idle") expect(action.code).toBe("lane-disabled");
  });

  it("never guesses a pool when EVM_LIVE_POOLS is empty", () => {
    const action = decideEvmCanaryAction(decisionState(), testPolicy({ pools: [] }), NOW);
    expect(action.kind).toBe("idle");
    if (action.kind === "idle") expect(action.code).toBe("no-pools");
  });

  it("idles without a native price instead of inventing one", () => {
    const action = decideEvmCanaryAction(decisionState(), testPolicy({ nativePriceUsd: 0 }), NOW);
    expect(action.kind).toBe("idle");
    if (action.kind === "idle") expect(action.code).toBe("native-price-unset");
  });

  it("clamps the ticket to the hard $20 guardrail ceiling", () => {
    const action = decideEvmCanaryAction(
      decisionState(),
      testPolicy({ maxSizeUsd: 500, maxDailyGasUsd: 10 }),
      NOW,
    );
    expect(action.kind).toBe("open");
    if (action.kind === "open") expect(action.sizeUsd).toBe(20);
  });

  it("closes a matured position before any ENTER gate and ignores caps", () => {
    const trade: Partial<EvmCanaryTradeRecord> = {
      tradeId: "aged",
      openedAtMs: NOW - 7_200_001,
    };
    const action = decideEvmCanaryAction(
      decisionState({
        openPositions: [openPositionState(trade, ENTRY_TICK)],
        caps: { entriesToday: 99, gasUsdToday: 99, realizedLossUsdToday: 99 },
      }),
      testPolicy({ enabled: false }),
      NOW,
    );
    expect(action.kind).toBe("close");
    if (action.kind === "close") expect(action.reason).toBe("max-hold");
  });

  it("needs two consecutive adverse-side ticks before closing", () => {
    const trade: Partial<EvmCanaryTradeRecord> = { tradeId: "below" };
    const first = decideEvmCanaryAction(
      decisionState({ openPositions: [openPositionState(trade, TICKS.tickLower - 10, 1)] }),
      testPolicy({ exitLossPct: 0.35 }),
      NOW,
    );
    expect(first.kind).toBe("hold");
    const second = decideEvmCanaryAction(
      decisionState({ openPositions: [openPositionState(trade, TICKS.tickLower - 10, 2)] }),
      testPolicy({ exitLossPct: 0.35 }),
      NOW,
    );
    expect(second.kind).toBe("close");
    if (second.kind === "close") expect(second.reason).toBe("adverse-range");
  });

  it("blocks ENTER on the daily loss cap for cap 0 only after an actual loss", () => {
    const zero = decideEvmCanaryAction(
      decisionState({
        caps: { entriesToday: 0, gasUsdToday: 0, realizedLossUsdToday: 0.01 },
      }),
      testPolicy({ maxDailyLossUsd: 0 }),
      NOW,
    );
    expect(zero.kind).toBe("idle");
    if (zero.kind === "idle") expect(zero.code).toBe("daily-loss-cap");
    const clean = decideEvmCanaryAction(decisionState(), testPolicy({ maxDailyLossUsd: 0 }), NOW);
    expect(clean.kind).toBe("open");
  });

  it("respects the per-pool entry cooldown", () => {
    const action = decideEvmCanaryAction(
      decisionState({ poolActivity: [{ poolAddress: POOL, atMs: NOW - 1_000 }] }),
      testPolicy({ entryCooldownMs: 1_800_000 }),
      NOW,
    );
    expect(action.kind).toBe("idle");
    if (action.kind === "idle") expect(action.code).toBe("cooldown");
  });
});

// ---------------------------------------------------------------------------
// Open / pending / recovery
// ---------------------------------------------------------------------------

describe("EVM canary lane open", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness();
  });
  afterEach(() => harness.db.close());

  it("opens one position and records measured deposit, gas and shadow fields", async () => {
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("open");
    expect(harness.state.sent.map((tx) => tx.selector)).toEqual(["0x095ea7b3", MINT_SELECTOR]);
    const rows = await readTrades(harness);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) return;
    expect(row.status).toBe("open");
    expect(row.tokenId).toBe(TOKEN_ID.toString());
    expect(row.depositedUsd).toBeCloseTo(20, 6);
    expect(row.liveGasUsd).toBeGreaterThan(0);
    // Approve + mint costs only (a normal open never double-counts).
    expect(row.liveGasUsd).toBeCloseTo(
      (Number(GAS_PER_TX) * 2 * Number(GAS_PRICE_WEI) * NATIVE_PRICE_USD) / 1e18,
      9,
    );
    expect(row.openTxHash).not.toBeNull();
    expect(row.liveNetPnlUsd).toBeNull();
    expect(row.paperNetPnlUsd).toBeNull();
    expect(row.paperGasUsd).toBeCloseTo(row.liveGasUsd ?? -1, 9);
    const entryPrice = evmBasePriceSettlement({
      sqrtPriceX96: ENTRY_SQRT,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    expect(row.liveFillPriceUsd).toBeCloseTo(entryPrice ?? -1, 6);
    expect(row.paperFillPriceUsd).toBeCloseTo(entryPrice ?? -1, 6);
    // Caps are snapshotted BEFORE the action, so this open is not yet counted.
    expect(result.caps.entriesToday).toBe(0);
  });

  it("never opens a second position while one is open", async () => {
    await seed(harness, baseTrade({ tradeId: "existing" }));
    const before = harness.state.sent.length;
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("hold");
    expect(harness.state.sent.length).toBe(before);
  });

  it("turns an ambiguous mint into a pending row and blocks another open", async () => {
    harness.state.failSendSelectors.add(MINT_SELECTOR);
    const first = await tick(harness, NOW);
    expect(first.decision).toBe("open");
    const rows = await readTrades(harness);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("pending");
    expect(rows[0]?.notes).toContain("attemptedNonce");
    const sentAfterFirst = harness.state.sent.length;
    const second = await tick(harness, NOW + 60_000);
    expect(second.decision).toBe("idle");
    if (second.decision === "idle") expect(second.code).toBe("pending-without-hash");
    expect(harness.state.sent.length).toBe(sentAfterFirst);
  });

  it("treats an ambiguous approval as failed, not as a pending mint", async () => {
    harness.state.failSendSelectors.add(APPROVE_SELECTOR);
    const first = await tick(harness, NOW);
    expect(first.decision).toBe("error");
    const rows = await readTrades(harness);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.status).toBe("failed");
    expect(row?.tokenId).toBeNull();
    expect(row?.openTxHash).toBeNull();
    // No pending-without-hash wedge: the next tick takes an explicit ENTER
    // gate (the failed attempt's gas is unmeasured today) instead of blocking
    // forever on an unrecoverable pending row.
    const second = await tick(harness, NOW + 60_000, testPolicy({ entryCooldownMs: 0 }));
    expect(second.decision).toBe("idle");
    if (second.decision === "idle") expect(second.code).toBe("daily-gas-unknown");
    expect(harness.state.sent).toHaveLength(0);
  });

  it("never records a replacement hash as the mint hash", async () => {
    harness.state.replaceMintReceipt = true;
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("error");
    const rows = await readTrades(harness);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.openTxHash).toBeNull();
    expect(rows[0]?.notes).toContain("replacementTxHash=");
    expect(rows[0]?.notes).not.toContain("status=pending");
    // The replacement call was not the mint, so a fresh attempt is allowed.
    harness.state.replaceMintReceipt = false;
    const retry = await tick(harness, NOW + 60_000, testPolicy({ entryCooldownMs: 0 }));
    expect(retry.decision).toBe("open");
  });

  it("records zero gas for a pre-broadcast failure so the day can retry", async () => {
    harness.state.preflightRevertSelectors.add(APPROVE_SELECTOR);
    const first = await tick(harness, NOW);
    expect(first.decision).toBe("error");
    const rows = await readTrades(harness);
    expect(rows[0]?.status).toBe("failed");
    expect(rows[0]?.liveGasUsd).toBe(0);
    expect(rows[0]?.entryGasUsd).toBe(0);
    harness.state.preflightRevertSelectors.clear();
    const retry = await tick(harness, NOW + 60_000, testPolicy({ entryCooldownMs: 0 }));
    expect(retry.decision).toBe("open");
    expect(harness.state.sent.some((tx) => tx.selector === MINT_SELECTOR)).toBe(true);
  });

  it("keeps the lifetime gas unknown when the mint reverted without a priceable L1 fee", async () => {
    const perTxGasUsd = (Number(GAS_PER_TX) * Number(GAS_PRICE_WEI) * NATIVE_PRICE_USD) / 1e18;
    harness.state.revertSelectors.add(MINT_SELECTOR);
    harness.state.l1FeeNullSelectors.add(MINT_SELECTOR);
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("error");
    const row = (await readTrades(harness))[0];
    expect(row?.status).toBe("failed");
    expect(row?.liveGasUsd).toBeNull();
    expect(row?.entryGasUsd).toBeNull();
    // The approval subtotal is preserved separately, never reported as total.
    expect(row?.preMintGasUsd).toBeCloseTo(perTxGasUsd, 9);
  });

  it("recovers a landed mint from previousMintTxHash without minting twice", async () => {
    harness.state.unreadableOnceSelectors.add(MINT_SELECTOR);
    const first = await tick(harness, NOW);
    expect(first.decision).toBe("open");
    const pending = (await readTrades(harness))[0];
    expect(pending?.status).toBe("pending");
    expect(pending?.openTxHash).not.toBeNull();
    const mintsBefore = harness.state.sent.filter((tx) => tx.selector === MINT_SELECTOR).length;
    const second = await tick(harness, NOW + 60_000);
    expect(second.decision).toBe("recover");
    const row = pending === undefined ? null : await readRow(harness, pending.tradeId);
    expect(row?.status).toBe("open");
    expect(row?.tokenId).toBe(TOKEN_ID.toString());
    expect(row?.depositedUsd).toBeCloseTo(20, 6);
    const mintsAfter = harness.state.sent.filter((tx) => tx.selector === MINT_SELECTOR).length;
    expect(mintsAfter).toBe(mintsBefore);
  });

  it("marks a reverted previous mint failed and allows a resend", async () => {
    const reverted: EvmTxReceipt = {
      status: "reverted",
      transactionHash: `0x${"ab".repeat(32)}`,
      gasUsed: GAS_PER_TX,
      effectiveGasPriceWei: GAS_PRICE_WEI,
      l1FeeWei: 0n,
      logs: [],
      blockNumber: 1n,
    };
    harness.state.extraReceipts.set(reverted.transactionHash, reverted);
    await seed(
      harness,
      baseTrade({
        tradeId: "pending-reverted",
        status: "pending",
        tokenId: null,
        depositedUsd: 20,
        liveGasUsd: 0.00018,
        preMintGasUsd: 0.00018,
        openTxHash: reverted.transactionHash,
        notes: "ambiguous broadcast",
      }),
    );
    const recovery = await tick(harness, NOW);
    expect(recovery.decision).toBe("recover");
    const failedRow = await readRow(harness, "pending-reverted");
    expect(failedRow?.status).toBe("failed");
    expect(failedRow?.depositedUsd).toBe(0);
    const resend = await tick(harness, NOW + 60_000, testPolicy({ entryCooldownMs: 0 }));
    expect(resend.decision).toBe("open");
    expect(harness.state.sent.some((tx) => tx.selector === MINT_SELECTOR)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Broadcast-hash persistence
// ---------------------------------------------------------------------------

describe("EVM canary lane broadcast durability", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness();
  });
  afterEach(() => harness.db.close());

  it("persists the mint hash before the receipt wait and recovers after a failed success write", async () => {
    const real = harness.ledger;
    const failing: EvmCanaryLedger = {
      ...real,
      updateEvmCanaryTrade: (tradeId, patch) =>
        patch.status === "open"
          ? Effect.fail(new Error("disk full"))
          : real.updateEvmCanaryTrade(tradeId, patch),
    };
    const first = await Effect.runPromise(
      runEvmCanaryTick({ ...depsFor(harness), ledger: failing }, NOW),
    );
    expect(first.decision).toBe("open");
    const pending = (await readTrades(harness))[0];
    expect(pending?.status).toBe("pending");
    expect(pending?.openTxHash).not.toBeNull();
    const mintsBefore = harness.state.sent.filter((tx) => tx.selector === MINT_SELECTOR).length;
    const second = await tick(harness, NOW + 60_000);
    expect(second.decision).toBe("recover");
    const row = pending === undefined ? null : await readRow(harness, pending.tradeId);
    expect(row?.status).toBe("open");
    expect(row?.tokenId).toBe(TOKEN_ID.toString());
    const mintsAfter = harness.state.sent.filter((tx) => tx.selector === MINT_SELECTOR).length;
    expect(mintsAfter).toBe(mintsBefore);
  });

  it("adds approval gas already paid exactly once when a recovered mint records gas", async () => {
    const perTxGasUsd = (Number(GAS_PER_TX) * Number(GAS_PRICE_WEI) * NATIVE_PRICE_USD) / 1e18;
    harness.state.unreadableOnceSelectors.add(MINT_SELECTOR);
    const first = await tick(harness, NOW);
    expect(first.decision).toBe("open");
    const pending = (await readTrades(harness))[0];
    expect(pending?.status).toBe("pending");
    // The lifetime total is unknown until the mint cost is known (NULL); the
    // approval subtotal stays visible in pre_mint_gas_usd.
    expect(pending?.liveGasUsd).toBeNull();
    expect(pending?.preMintGasUsd).toBeCloseTo(perTxGasUsd, 9);
    const second = await tick(harness, NOW + 60_000);
    expect(second.decision).toBe("recover");
    const row = pending === undefined ? null : await readRow(harness, pending.tradeId);
    expect(row?.status).toBe("open");
    expect(row?.liveGasUsd).toBeCloseTo(perTxGasUsd * 2, 9);
  });

  it("does not report a recovery when the lifecycle write fails", async () => {
    harness.state.unreadableOnceSelectors.add(MINT_SELECTOR);
    await tick(harness, NOW);
    const pending = (await readTrades(harness))[0];
    const real = harness.ledger;
    const failing: EvmCanaryLedger = {
      ...real,
      updateEvmCanaryTrade: (tradeId, patch) =>
        patch.status === "open"
          ? Effect.fail(new Error("disk full"))
          : real.updateEvmCanaryTrade(tradeId, patch),
    };
    const second = await Effect.runPromise(
      runEvmCanaryTick({ ...depsFor(harness), ledger: failing }, NOW + 60_000),
    );
    expect(second.decision).toBe("error");
    expect(second.reason).toContain("ledger write failed");
    expect(pending === undefined ? null : (await readRow(harness, pending.tradeId))?.status).toBe(
      "pending",
    );
  });
});

// ---------------------------------------------------------------------------
// Adverse-side geometry (settlement as token0)
// ---------------------------------------------------------------------------

describe("EVM canary lane settlement=token0 adverse side", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness({
      pool: Q0_POOL,
      slot0: { sqrtPriceX96: ENTRY_SQRT, tick: ENTRY_TICK },
      position: {
        token0: BASE_USDC,
        token1: WETH,
        fee: 500,
        tickLower: Q0_TICKS.tickLower,
        tickUpper: Q0_TICKS.tickUpper,
        liquidity: Q0_LIQUIDITY,
        tokensOwed0: 0n,
        tokensOwed1: 0n,
      },
      collect0: 10_000_000n,
      collect1: 0n,
    });
  });
  afterEach(() => harness.db.close());

  it("holds on the resting side and exits only above tickUpper twice", async () => {
    await seed(harness, baseTrade({ tradeId: "q0" }));
    // The band sits above spot, so `tick < tickLower` is the resting (all-USDC)
    // state and must never trigger the two-tick exit.
    const policy = testPolicy({ exitLossPct: 0.35 });
    const resting = await tick(harness, NOW, policy);
    expect(resting.decision).toBe("hold");
    expect(harness.state.sent).toHaveLength(0);
    // Above tickUpper the position is 100% volatile WETH: adverse.
    setPriceTick(harness, Q0_TICKS.tickUpper + 100);
    const first = await tick(harness, NOW + 60_000, policy);
    expect(first.decision).toBe("hold");
    expect(harness.state.sent).toHaveLength(0);
    const second = await tick(harness, NOW + 120_000, policy);
    expect(second.decision).toBe("close");
    if (second.decision === "close") expect(second.reason).toContain("adverse-range");
  });
});

// ---------------------------------------------------------------------------
// EXIT sovereignty across paper mode and read failures
// ---------------------------------------------------------------------------

describe("EVM canary lane exit sovereignty", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness();
  });
  afterEach(() => harness.db.close());

  it("closes an aged position in paper mode", async () => {
    await seed(harness, baseTrade({ tradeId: "paper-aged", openedAtMs: NOW - 7_200_001 }));
    const result = await tick(harness, NOW, testPolicy({ paperTrading: true }));
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "paper-aged");
    expect(row?.status).toBe("closed");
    expect(harness.state.sent.map((tx) => tx.selector)).toEqual([
      DECREASE_SELECTOR,
      COLLECT_SELECTOR,
      BURN_SELECTOR,
    ]);
  });

  it("surfaces close-blocked-no-price instead of idling silently", async () => {
    await seed(harness, baseTrade({ tradeId: "no-price", openedAtMs: NOW - 7_200_001 }));
    const result = await tick(harness, NOW, testPolicy({ paperTrading: true, nativePriceUsd: 0 }));
    expect(result.decision).toBe("idle");
    if (result.decision === "idle") expect(result.code).toBe("close-blocked-no-price");
    expect((await readRow(harness, "no-price"))?.status).toBe("open");
    expect(harness.state.sent).toHaveLength(0);
  });

  it("resets the adverse streak when a position/slot read fails", async () => {
    await seed(harness, baseTrade({ tradeId: "streak-reset" }));
    setPriceTick(harness, TICKS.tickLower - 20);
    const policy = testPolicy({ exitLossPct: 0.35 });
    expect((await tick(harness, NOW, policy)).decision).toBe("hold");
    harness.state.poolReadFails = true;
    expect((await tick(harness, NOW + 60_000, policy)).decision).toBe("hold");
    harness.state.poolReadFails = false;
    expect((await tick(harness, NOW + 120_000, policy)).decision).toBe("hold");
    const closes = await tick(harness, NOW + 180_000, policy);
    expect(closes.decision).toBe("close");
    if (closes.decision === "close") expect(closes.reason).toContain("adverse-range");
  });

  it("completes the economic close with NULL PnL when the burn fails and the market is unreadable", async () => {
    await seed(harness, baseTrade({ tradeId: "burn-no-market", openedAtMs: NOW - 7_200_001 }));
    harness.state.poolReadFails = true;
    harness.state.revertSelectors.add(BURN_SELECTOR);
    harness.state.collect0 = 0n;
    harness.state.collect1 = 10_000_000n;
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "burn-no-market");
    expect(row?.status).toBe("closed");
    expect(row?.liveNetPnlUsd).toBeNull();
    expect(row?.notes).toContain("burn failed");
    expect(row?.notes).toContain("token0=0,token1=10000000");
  });

  it("does not report a close when the lifecycle write fails", async () => {
    await seed(harness, baseTrade({ tradeId: "write-fail", openedAtMs: NOW - 7_200_001 }));
    const real = harness.ledger;
    const failing: EvmCanaryLedger = {
      ...real,
      updateEvmCanaryTrade: (tradeId, patch) =>
        patch.status === "closed"
          ? Effect.fail(new Error("disk full"))
          : real.updateEvmCanaryTrade(tradeId, patch),
    };
    const result = await Effect.runPromise(
      runEvmCanaryTick({ ...depsFor(harness), ledger: failing }, NOW),
    );
    expect(result.decision).toBe("error");
    expect(result.reason).toContain("ledger write failed");
    expect((await readRow(harness, "write-fail"))?.status).toBe("open");
  });

  it("persists measured gas from a failed close attempt", async () => {
    const perTxGasUsd = (Number(GAS_PER_TX) * Number(GAS_PRICE_WEI) * NATIVE_PRICE_USD) / 1e18;
    await seed(
      harness,
      baseTrade({
        tradeId: "close-gas",
        openedAtMs: NOW - 7_200_001,
        liveGasUsd: perTxGasUsd,
      }),
    );
    harness.state.preflightRevertSelectors.add(COLLECT_SELECTOR);
    const first = await tick(harness, NOW);
    expect(first.decision).toBe("error");
    const row = await readRow(harness, "close-gas");
    expect(row?.status).toBe("open");
    // Entry gas + the decrease that landed before the collect broadcast failed.
    expect(row?.liveGasUsd).toBeCloseTo(perTxGasUsd * 2, 9);
    expect(row?.notes).toContain("close (max-hold) failed at collect");
  });

  it("books collected cash when the burn step reverts", async () => {
    await seed(harness, baseTrade({ tradeId: "burn-revert", openedAtMs: NOW - 7_200_001 }));
    harness.state.revertSelectors.add(BURN_SELECTOR);
    harness.state.collect0 = 0n;
    harness.state.collect1 = 10_000_000n;
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "burn-revert");
    expect(row?.status).toBe("closed");
    expect(row?.liveNetPnlUsd).toBeLessThan(-9);
    if (row?.liveNetPnlUsd !== null && row?.liveNetPnlUsd !== undefined) {
      expect(row.liveNetPnlUsd).toBeGreaterThan(-11);
    }
    expect(row?.notes).toContain("burn failed");
    expect(row?.notes).toContain("empty NFT");
  });

  it("closes at max-hold even while the position read keeps failing", async () => {
    harness.state.poolReadFails = true;
    await seed(harness, baseTrade({ tradeId: "read-wedged", openedAtMs: NOW - 7_200_001 }));
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "read-wedged");
    expect(row?.status).toBe("closed");
    // The exit price came from the same failed read, so realized is unknown.
    expect(row?.liveNetPnlUsd).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// EXIT sovereignty
// ---------------------------------------------------------------------------

describe("EVM canary lane exits", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness();
  });
  afterEach(() => harness.db.close());

  it("closes a position past EVM_LIVE_MAX_HOLD_MS", async () => {
    await seed(harness, baseTrade({ tradeId: "aged", openedAtMs: NOW - 7_200_001 }));
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "aged");
    expect(row?.status).toBe("closed");
    expect(row?.closeTxHash).not.toBeNull();
    expect(harness.state.sent.map((tx) => tx.selector)).toEqual([
      DECREASE_SELECTOR,
      COLLECT_SELECTOR,
      BURN_SELECTOR,
    ]);
  });

  it("closes on a measured mark drawdown and books realized PnL from collected cash", async () => {
    await seed(harness, baseTrade({ tradeId: "loss" }));
    setPriceTick(harness, 76_000);
    harness.state.collect0 = 0n;
    harness.state.collect1 = 10_000_000n;
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    if (result.decision === "close") expect(result.reason).toContain("loss-cap");
    const row = await readRow(harness, "loss");
    expect(row?.status).toBe("closed");
    expect(row?.liveNetPnlUsd).not.toBeNull();
    if (row?.liveNetPnlUsd !== null && row?.liveNetPnlUsd !== undefined) {
      expect(row.liveNetPnlUsd).toBeLessThan(-9);
      expect(row.liveNetPnlUsd).toBeGreaterThan(-11);
    }
  });

  it("waits one tick below tickLower and closes on the second", async () => {
    await seed(harness, baseTrade({ tradeId: "below" }));
    setPriceTick(harness, TICKS.tickLower - 20);
    const policy = testPolicy({ exitLossPct: 0.35 });
    const first = await tick(harness, NOW, policy);
    expect(first.decision).toBe("hold");
    expect(harness.state.sent).toHaveLength(0);
    const second = await tick(harness, NOW + 60_000, policy);
    expect(second.decision).toBe("close");
    if (second.decision === "close") expect(second.reason).toContain("adverse-range");
    expect(harness.state.sent.map((tx) => tx.selector)).toEqual([
      DECREASE_SELECTOR,
      COLLECT_SELECTOR,
      BURN_SELECTOR,
    ]);
  });

  it("closes a row whose position vanished on chain with NULL realized PnL", async () => {
    harness.state.ownerOfReverts = true;
    await seed(harness, baseTrade({ tradeId: "vanished" }));
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    if (result.decision === "close") expect(result.reason).toContain("vanished");
    const row = await readRow(harness, "vanished");
    expect(row?.status).toBe("closed");
    expect(row?.liveNetPnlUsd).toBeNull();
    expect(row?.closeTxHash).toBeNull();
    expect(harness.state.sent).toHaveLength(0);
  });

  it("exits while the lane is disabled", async () => {
    await seed(harness, baseTrade({ tradeId: "disabled-exit", openedAtMs: NOW - 7_200_001 }));
    const result = await tick(harness, NOW, testPolicy({ enabled: false }));
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "disabled-exit");
    expect(row?.status).toBe("closed");
  });

  it("exits after every daily cap is exhausted", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "cap-exit",
        status: "closed",
        openedAtMs: NOW - 60_000,
        closedAtMs: NOW - 30_000,
        liveGasUsd: 9,
        liveNetPnlUsd: -30,
      }),
    );
    await seed(harness, baseTrade({ tradeId: "open", openedAtMs: NOW - 7_200_001 }));
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("close");
    const row = await readRow(harness, "open");
    expect(row?.status).toBe("closed");
  });

  it("holds without a close when the chain read fails", async () => {
    harness.state.poolReadFails = true;
    await seed(harness, baseTrade({ tradeId: "read-failure" }));
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("hold");
    expect(harness.state.sent).toHaveLength(0);
    expect((await readRow(harness, "read-failure"))?.status).toBe("open");
  });
});

// ---------------------------------------------------------------------------
// Daily caps
// ---------------------------------------------------------------------------

describe("EVM canary lane daily caps", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness();
  });
  afterEach(() => harness.db.close());

  it("derives the UTC-day caps from ledger rows", () => {
    const dayStart = utcDayStartMs(NOW);
    const rows: EvmCanaryTradeRecord[] = [
      {
        ...baseTradeRow("a", "closed", NOW - 1_000, NOW - 500),
        liveGasUsd: 0.5,
        liveNetPnlUsd: -2,
      },
      {
        ...baseTradeRow("b", "closed", NOW - 2_000, NOW - 1_500),
        liveGasUsd: 0.25,
        liveNetPnlUsd: null,
      },
      {
        ...baseTradeRow("c", "closed", dayStart - 1, dayStart - 10),
        liveGasUsd: 7,
        liveNetPnlUsd: -100,
      },
      {
        ...baseTradeRow("f", "failed", NOW - 3_000, null),
        liveGasUsd: 0.1,
      },
    ];
    const caps = summarizeEvmCanaryDay(rows, dayStart);
    // Open/closed/failed attempts all count; the null-PnL close makes loss unknown.
    expect(caps.entriesToday).toBe(3);
    expect(caps.gasUsdToday).toBeCloseTo(0.85, 9);
    expect(caps.realizedLossUsdToday).toBeNull();
  });

  it("blocks ENTER inside the per-pool cooldown derived from the ledger", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "recent-failed",
        status: "failed",
        tokenId: null,
        openedAtMs: NOW - 1_000,
        liveGasUsd: 0.1,
        notes: "previous attempt failed",
      }),
    );
    const result = await tick(harness, NOW);
    expect(result.decision).toBe("idle");
    if (result.decision === "idle") expect(result.code).toBe("cooldown");
    expect(harness.state.sent).toHaveLength(0);
  });

  it("counts pending-with-hash, failed, open and closed attempts as entries", () => {
    const dayStart = utcDayStartMs(NOW);
    const rows: EvmCanaryTradeRecord[] = [
      baseTradeRow("closed", "closed", NOW - 1_000, NOW - 500),
      baseTradeRow("failed", "failed", NOW - 2_000, null),
      { ...baseTradeRow("pending-hash", "pending", NOW - 3_000, null), openTxHash: "0xabc" },
      baseTradeRow("pending-intent", "pending", NOW - 4_000, null),
    ];
    const caps = summarizeEvmCanaryDay(rows, dayStart);
    expect(caps.entriesToday).toBe(3);
  });

  it("treats an unmeasured closed PnL as unknown loss and an unmeasured gas row as unknown gas", () => {
    const dayStart = utcDayStartMs(NOW);
    const rows: EvmCanaryTradeRecord[] = [
      {
        ...baseTradeRow("priced", "closed", NOW - 1_000, NOW - 500),
        liveNetPnlUsd: -2,
        liveGasUsd: 0.5,
      },
      {
        ...baseTradeRow("unpriced", "closed", NOW - 2_000, NOW - 1_500),
        liveNetPnlUsd: null,
        liveGasUsd: null,
      },
    ];
    const caps = summarizeEvmCanaryDay(rows, dayStart);
    expect(caps.realizedLossUsdToday).toBeNull();
    expect(caps.gasUsdToday).toBeNull();
  });

  it("sums only priced losses when every close is measured", () => {
    const dayStart = utcDayStartMs(NOW);
    const rows: EvmCanaryTradeRecord[] = [
      {
        ...baseTradeRow("loss", "closed", NOW - 1_000, NOW - 500),
        liveNetPnlUsd: -2,
        liveGasUsd: 0.5,
      },
      {
        ...baseTradeRow("win", "closed", NOW - 2_000, NOW - 1_500),
        liveNetPnlUsd: 4,
        liveGasUsd: 0.25,
      },
    ];
    const caps = summarizeEvmCanaryDay(rows, dayStart);
    expect(caps.realizedLossUsdToday).toBeCloseTo(2, 9);
    expect(caps.gasUsdToday).toBeCloseTo(0.75, 9);
  });

  it("counts only the close-day gas for a position opened the day before", () => {
    const dayStart = utcDayStartMs(NOW);
    const row: EvmCanaryTradeRecord = {
      ...baseTradeRow("midnight", "closed", dayStart - 3_600_000, NOW - 1_000),
      entryGasUsd: 0.2,
      closeGasUsd: 0.1,
      liveGasUsd: 0.3,
      lastCloseAttemptAtMs: NOW - 1_000,
    };
    const caps = summarizeEvmCanaryDay([row], dayStart);
    expect(caps.gasUsdToday).toBeCloseTo(0.1, 9);
  });

  it("blocks ENTER on the daily entry cap but still exits", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "done",
        status: "closed",
        openedAtMs: NOW - 60_000,
        closedAtMs: NOW - 30_000,
        liveNetPnlUsd: 1,
      }),
    );
    const blocked = await tick(harness, NOW, testPolicy({ maxDailyEntries: 1 }));
    expect(blocked.decision).toBe("idle");
    if (blocked.decision === "idle") expect(blocked.code).toBe("daily-entry-cap");
    expect(harness.state.sent).toHaveLength(0);
    await seed(harness, baseTrade({ tradeId: "open", openedAtMs: NOW - 7_200_001 }));
    const exit = await tick(harness, NOW, testPolicy({ maxDailyEntries: 1 }));
    expect(exit.decision).toBe("close");
  });

  it("projects this entry's gas ceiling into the daily gas cap", () => {
    const action = decideEvmCanaryAction(
      decisionState({ caps: { entriesToday: 0, gasUsdToday: 1.8, realizedLossUsdToday: 0 } }),
      testPolicy({ maxDailyGasUsd: 2, maxGasUsd: 0.5 }),
      NOW,
    );
    expect(action.kind).toBe("idle");
    if (action.kind === "idle") expect(action.code).toBe("daily-gas-cap");
  });

  it("blocks ENTER with an explicit code when today's gas or loss is unknown", () => {
    const gas = decideEvmCanaryAction(
      decisionState({ caps: { entriesToday: 0, gasUsdToday: null, realizedLossUsdToday: 0 } }),
      testPolicy(),
      NOW,
    );
    expect(gas.kind).toBe("idle");
    if (gas.kind === "idle") expect(gas.code).toBe("daily-gas-unknown");
    const loss = decideEvmCanaryAction(
      decisionState({ caps: { entriesToday: 0, gasUsdToday: 0, realizedLossUsdToday: null } }),
      testPolicy(),
      NOW,
    );
    expect(loss.kind).toBe("idle");
    if (loss.kind === "idle") expect(loss.code).toBe("daily-loss-unknown");
  });

  it("blocks ENTER on a failed attempt inside the daily entry cap", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "failed-attempt",
        status: "failed",
        tokenId: null,
        openedAtMs: NOW - 1_000,
        liveGasUsd: 0.1,
      }),
    );
    const result = await tick(harness, NOW, testPolicy({ maxDailyEntries: 1, entryCooldownMs: 0 }));
    expect(result.decision).toBe("idle");
    if (result.decision === "idle") expect(result.code).toBe("daily-entry-cap");
    expect(harness.state.sent).toHaveLength(0);
  });

  it("opens when the remaining budget exactly covers the projected gas ceiling", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "gas-prior",
        status: "closed",
        openedAtMs: NOW - 7_200_000,
        closedAtMs: NOW - 3_600_000,
        liveGasUsd: 1.5,
        liveNetPnlUsd: 1,
      }),
    );
    const result = await tick(
      harness,
      NOW,
      testPolicy({ maxDailyGasUsd: 2, maxGasUsd: 0.5, entryCooldownMs: 0 }),
    );
    expect(result.decision).toBe("open");
    expect(harness.state.sent.some((tx) => tx.selector === MINT_SELECTOR)).toBe(true);
  });

  it("blocks ENTER on the daily gas cap", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "gas",
        status: "closed",
        openedAtMs: NOW - 60_000,
        closedAtMs: NOW - 30_000,
        liveGasUsd: 2,
        liveNetPnlUsd: 1,
      }),
    );
    const result = await tick(harness, NOW, testPolicy({ maxDailyGasUsd: 2 }));
    expect(result.decision).toBe("idle");
    if (result.decision === "idle") expect(result.code).toBe("daily-gas-cap");
    expect(harness.state.sent).toHaveLength(0);
  });

  it("blocks ENTER on the daily realized-loss cap", async () => {
    await seed(
      harness,
      baseTrade({
        tradeId: "loss-cap",
        status: "closed",
        openedAtMs: NOW - 60_000,
        closedAtMs: NOW - 30_000,
        liveNetPnlUsd: -5,
      }),
    );
    const result = await tick(harness, NOW, testPolicy({ maxDailyLossUsd: 5 }));
    expect(result.decision).toBe("idle");
    if (result.decision === "idle") expect(result.code).toBe("daily-loss-cap");
    expect(harness.state.sent).toHaveLength(0);
  });
});

function baseTradeRow(
  tradeId: string,
  status: EvmCanaryTradeRecord["status"],
  openedAtMs: number,
  closedAtMs: number | null,
): EvmCanaryTradeRecord {
  return {
    tradeId,
    chain: "base",
    chainId: SETTLEMENT.chainId,
    protocol: "uniswap-v3",
    poolAddress: POOL.toLowerCase(),
    tokenId: TOKEN_ID.toString(),
    settlementSymbol: "USDC",
    status,
    openedAtMs,
    closedAtMs,
    depositedUsd: 20,
    liveFillPriceUsd: null,
    liveGasUsd: null,
    liveFeesUsd: null,
    liveNetPnlUsd: null,
    preMintGasUsd: null,
    entryGasUsd: null,
    closeGasUsd: null,
    lastCloseAttemptAtMs: null,
    paperFillPriceUsd: null,
    paperGasUsd: null,
    paperFeesUsd: null,
    paperNetPnlUsd: null,
    openTxHash: null,
    closeTxHash: null,
    notes: null,
  };
}

// ---------------------------------------------------------------------------
// Valuation
// ---------------------------------------------------------------------------

describe("evmClmmPositionValue", () => {
  it("marks a below-range position as all base token", () => {
    const sqrt = evmSqrtRatioAtTick(76_000);
    if (sqrt === null) throw new Error("bad tick");
    const value = evmClmmPositionValue({
      sqrtPriceX96: sqrt,
      liquidity: POSITION_LIQUIDITY,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    expect(value).not.toBeNull();
    if (value === null) return;
    expect(value.rangeSide).toBe("below");
    expect(value.amount1).toBe(0n);
    expect(value.baseAtomic).toBe(value.amount0);
    const expected = (Number(value.amount0) / 1e18) * (value.basePriceSettlement ?? Number.NaN);
    expect(value.totalUsd).toBeCloseTo(expected, 6);
    expect(value.totalUsd).toBeLessThan(20);
    expect(value.totalUsd).toBeGreaterThan(15);
  });

  it("marks an above-range position as all settlement", () => {
    const value = evmClmmPositionValue({
      sqrtPriceX96: ENTRY_SQRT,
      liquidity: POSITION_LIQUIDITY,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    expect(value).not.toBeNull();
    if (value === null) return;
    expect(value.rangeSide).toBe("above");
    expect(value.amount0).toBe(0n);
    expect(value.settlementAtomic).toBe(value.amount1);
    expect(value.totalUsd).toBeCloseTo(20, 4);
  });

  it("marks an inside-range position with both legs", () => {
    const sqrt = evmSqrtRatioAtTick(78_500);
    if (sqrt === null) throw new Error("bad tick");
    const value = evmClmmPositionValue({
      sqrtPriceX96: sqrt,
      liquidity: POSITION_LIQUIDITY,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    expect(value).not.toBeNull();
    if (value === null) return;
    expect(value.rangeSide).toBe("inside");
    expect(value.inRange).toBe(true);
    expect(value.amount0).toBeGreaterThan(0n);
    expect(value.amount1).toBeGreaterThan(0n);
    expect(value.totalUsd).not.toBeNull();
    if (value.totalUsd !== null) {
      expect(value.totalUsd).toBeGreaterThan(15);
      expect(value.totalUsd).toBeLessThan(25);
    }
  });

  it("treats zero liquidity as a measured zero", () => {
    const value = evmClmmPositionValue({
      sqrtPriceX96: ENTRY_SQRT,
      liquidity: 0n,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    });
    expect(value?.totalUsd).toBe(0);
    expect(value?.amount0).toBe(0n);
    expect(value?.amount1).toBe(0n);
  });

  it("returns null for bad ticks, prices and decimals", () => {
    const good = {
      sqrtPriceX96: ENTRY_SQRT,
      liquidity: POSITION_LIQUIDITY,
      tickLower: TICKS.tickLower,
      tickUpper: TICKS.tickUpper,
      settlementDecimals: 6,
      baseDecimals: 18,
      quoteIsToken0: false,
    };
    expect(evmClmmPositionValue({ ...good, tickLower: TICKS.tickUpper })).toBeNull();
    expect(evmClmmPositionValue({ ...good, tickLower: 900_000 })).toBeNull();
    expect(evmClmmPositionValue({ ...good, sqrtPriceX96: 0n })).toBeNull();
    expect(evmClmmPositionValue({ ...good, settlementDecimals: 99 })).toBeNull();
    expect(evmClmmPositionValue({ ...good, baseDecimals: -1 })).toBeNull();
  });

  it("keeps amount/price invariants across random inside ticks (property)", async () => {
    await fc.assert(
      fc.property(fc.integer({ min: TICKS.tickLower, max: TICKS.tickUpper - 10 }), (tickValue) => {
        const sqrt = evmSqrtRatioAtTick(tickValue);
        if (sqrt === null) return;
        const value = evmClmmPositionValue({
          sqrtPriceX96: sqrt,
          liquidity: POSITION_LIQUIDITY,
          tickLower: TICKS.tickLower,
          tickUpper: TICKS.tickUpper,
          settlementDecimals: 6,
          baseDecimals: 18,
          quoteIsToken0: false,
        });
        expect(value).not.toBeNull();
        if (value === null) return;
        expect(value.rangeSide).toBe("inside");
        expect(value.amount0 >= 0n).toBe(true);
        expect(value.amount1 >= 0n).toBe(true);
        expect(value.totalUsd).not.toBeNull();
        if (value.totalUsd !== null) {
          // Inside-range USD value is bounded by the all-quote upper edge
          // (~$20) and the all-base lower-edge value (~$17.4); it is NOT
          // constant because the inventory mix moves with the price.
          expect(value.totalUsd).toBeGreaterThan(17);
          expect(value.totalUsd).toBeLessThanOrEqual(20.1);
        }
      }),
      { numRuns: 50 },
    );
  });

  it("prices raw amounts through evmAmountUsd without fabricating values", () => {
    expect(evmAmountUsd(1_000_000n, 6, 1)).toBeCloseTo(1, 9);
    expect(evmAmountUsd(1_000_000n, 6, 0)).toBeNull();
    expect(evmAmountUsd(-1n, 6, 1)).toBeNull();
    expect(evmAmountUsd(1_000_000n, 99, 1)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Ledger surface / migration
// ---------------------------------------------------------------------------

describe("EVM canary ledger", () => {
  it("returns the latest row per requested pool in ONE read", async () => {
    const harness = createHarness();
    const poolB = `0x${"22".repeat(20)}`;
    try {
      await seed(harness, baseTrade({ tradeId: "a-earlier", openedAtMs: NOW - 3_000 }));
      await seed(
        harness,
        baseTrade({
          tradeId: "a-latest",
          status: "closed",
          openedAtMs: NOW - 1_000,
          closedAtMs: NOW - 500,
        }),
      );
      await seed(
        harness,
        baseTrade({
          tradeId: "b-only",
          poolAddress: poolB.toLowerCase(),
          openedAtMs: NOW - 2_000,
        }),
      );
      const latest = await Effect.runPromise(
        harness.ledger.getLatestEvmCanaryTradesForPools("base", [
          POOL,
          poolB,
          `0x${"33".repeat(20)}`,
        ]),
      );
      expect(latest.size).toBe(2);
      expect(latest.get(POOL.toLowerCase())?.tradeId).toBe("a-latest");
      expect(latest.get(poolB.toLowerCase())?.tradeId).toBe("b-only");
      expect(latest.has(`0x${"33".repeat(20)}`)).toBe(false);
    } finally {
      harness.db.close();
    }
  });

  it("round-trips optional paper shadow money columns", async () => {
    const harness = createHarness();
    try {
      await seed(
        harness,
        baseTrade({ tradeId: "paper-fields", paperFeesUsd: 0.12, paperNetPnlUsd: -1.5 }),
      );
      const rows = await readTrades(harness);
      const row = rows.find((entry) => entry.tradeId === "paper-fields");
      expect(row?.paperFeesUsd).toBeCloseTo(0.12, 9);
      expect(row?.paperNetPnlUsd).toBeCloseTo(-1.5, 9);
    } finally {
      harness.db.close();
    }
    const unmeasured = createHarness();
    try {
      await seed(unmeasured, baseTrade({ tradeId: "paper-null" }));
      const rows = await readTrades(unmeasured);
      expect(rows[0]?.paperFeesUsd).toBeNull();
      expect(rows[0]?.paperNetPnlUsd).toBeNull();
    } finally {
      unmeasured.db.close();
    }
  });

  it("exposes the lane unions so consumers can name them", () => {
    const idle: EvmCanaryIdleCode = "paper-mode";
    const closeReason: EvmCanaryCloseReason = "max-hold";
    const status: EvmCanaryTradeStatus = "closed";
    const patch: EvmCanaryTradePatch = { status: "failed" };
    const decision: EvmCanaryTickDecision = "idle";
    expect([idle, closeReason, status, patch.status, decision]).toEqual([
      "paper-mode",
      "max-hold",
      "closed",
      "failed",
      "idle",
    ]);
  });

  it("v68 adds the lane query indexes", () => {
    const db = new Database(":memory:");
    try {
      evmCanaryTradesMigration.up(db);
      evmCanaryTradeQueryIndexesMigration.up(db);
      // SAFETY: sqlite_master rows always carry a string `name`.
      const names = (
        db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
          name: string;
        }>
      ).map((row) => row.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "idx_evm_canary_trades_chain_pool",
          "idx_evm_canary_trades_chain_opened",
          "idx_evm_canary_trades_chain_closed",
        ]),
      );
    } finally {
      db.close();
    }
  });
});

describe("EVM canary status defaults", () => {
  it("reports EVM_LIVE_DEFAULTS when the config fields are absent", () => {
    const caps = evmCanaryCapsFromConfig({});
    expect(caps.scanIntervalMs).toBe(EVM_LIVE_DEFAULTS.scanIntervalMs);
    expect(caps.maxHoldMs).toBe(EVM_LIVE_DEFAULTS.maxHoldMs);
    expect(caps.entryCooldownMs).toBe(EVM_LIVE_DEFAULTS.entryCooldownMs);
    expect(caps.maxDailyEntries).toBe(EVM_LIVE_DEFAULTS.maxDailyEntries);
    expect(caps.maxDailyLossUsd).toBe(EVM_LIVE_DEFAULTS.maxDailyLossUsd);
    expect(caps.maxDailyGasUsd).toBe(EVM_LIVE_DEFAULTS.maxDailyGasUsd);
    expect(caps.exitLossPct).toBe(EVM_LIVE_DEFAULTS.exitLossPct);
    expect(caps.rangeLowerDropPct).toBe(EVM_LIVE_DEFAULTS.rangeLowerDropPct);
    expect(caps.rangeUpperDropPct).toBe(EVM_LIVE_DEFAULTS.rangeUpperDropPct);
    expect(caps.nativePriceUsd).toBe(EVM_LIVE_DEFAULTS.nativePriceUsd);
    // Size/slot/gas fall back to the execution guardrails' hard ceilings.
    expect(caps.maxSizeUsd).toBe(20);
    expect(caps.maxOpenPositions).toBe(1);
    expect(caps.maxGasUsd).toBe(0.5);
  });
});

// ---------------------------------------------------------------------------
// Owner revert classification
// ---------------------------------------------------------------------------

describe("evmOwnerStatusFromRevert", () => {
  it("recognizes the Base legacy string but not the same string on BSC", () => {
    expect(
      evmOwnerStatusFromRevert({
        chain: "base",
        errorName: null,
        reason: "ERC721: owner query for nonexistent token",
        raw: null,
      }),
    ).toBe("missing");
    expect(
      evmOwnerStatusFromRevert({
        chain: "bsc",
        errorName: null,
        reason: "ERC721: owner query for nonexistent token",
        raw: null,
      }),
    ).toBe("unknown");
  });

  it("recognizes the structured custom error and selector, and rejects unknown strings", () => {
    expect(
      evmOwnerStatusFromRevert({
        chain: "bsc",
        errorName: "ERC721NonexistentToken",
        reason: null,
        raw: null,
      }),
    ).toBe("missing");
    expect(
      evmOwnerStatusFromRevert({
        chain: "base",
        errorName: null,
        reason: null,
        raw: `0x7e273289${"00".repeat(32)}`,
      }),
    ).toBe("missing");
    expect(
      evmOwnerStatusFromRevert({
        chain: "base",
        errorName: null,
        reason: "ERC721: invalid token ID",
        raw: null,
      }),
    ).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// Shutdown drain
// ---------------------------------------------------------------------------

describe("EVM canary lane shutdown drain", () => {
  let harness: Harness;
  beforeEach(() => {
    harness = createHarness();
  });
  afterEach(() => harness.db.close());

  async function drainWithInFlightTick(): Promise<void> {
    let shuttingDown = false;
    const fiber = Effect.runFork(
      runEvmCanaryLaneLoop({
        deps: depsFor(harness),
        intervalMs: 60_000,
        isShuttingDown: () => shuttingDown,
        hasWork: () => Effect.succeed(true),
        now: () => NOW,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    shuttingDown = true;
    await Effect.runPromise(drainEvmCanaryLaneFiber(fiber, 5_000));
  }

  it("drains an in-flight mint tick and keeps its ledger write", async () => {
    harness.state.sendDelayMs = 30;
    await drainWithInFlightTick();
    const rows = await readTrades(harness);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("open");
    expect(rows[0]?.tokenId).toBe(TOKEN_ID.toString());
  });

  it("drains an in-flight close tick and keeps its ledger write", async () => {
    await seed(harness, baseTrade({ tradeId: "drain-close", openedAtMs: NOW - 7_200_001 }));
    harness.state.sendDelayMs = 30;
    await drainWithInFlightTick();
    expect((await readRow(harness, "drain-close"))?.status).toBe("closed");
  });

  it("interrupts a fiber that outlives the grace window", async () => {
    const fiber = Effect.runFork(Effect.sleep("1 hour"));
    await Effect.runPromise(drainEvmCanaryLaneFiber(fiber, 10));
    const finished = await Effect.runPromise(
      Fiber.await(fiber).pipe(Effect.timeoutOption(100), Effect.map(Option.isSome)),
    );
    expect(finished).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Strict reload
// ---------------------------------------------------------------------------

interface WarnRejectCall {
  readonly strict: boolean;
  readonly name: string;
  readonly raw: string;
  readonly applied: string;
}

function evmLiveTestHelpers(calls: WarnRejectCall[]): ConfigLoadHelpers {
  return {
    registerConfigDefault: () => undefined,
    validatedNumber: (name, _min, fallback) =>
      Effect.succeed(
        name === "EVM_LIVE_RANGE_LOWER_DROP_PCT"
          ? 0.1
          : name === "EVM_LIVE_RANGE_UPPER_DROP_PCT"
            ? 0.2
            : fallback,
      ),
    validatedBoolean: (_name, fallback) => Effect.succeed(fallback),
    configKeyProvided: () => Effect.succeed(false),
    validatedEnum: (_name, _allowed, fallback) => Effect.succeed(fallback),
    validatedNonNegativeOrFallback: (_name, fallback) => Effect.succeed(fallback),
    loadAgentProposalMode: () => Effect.die("unused in this test"),
    dieIfNonFiniteNumberEnv: () => Effect.void,
    dieIfNotIntegerEnv: () => Effect.void,
    parsePublicKeyList: () => Effect.succeed([]),
    parseCopySignalV2PubkeyList: () => Effect.succeed([]),
    parseEvmAddressList: () => Effect.succeed([]),
    parseCopySignalV2FeedId: () => Effect.succeed(""),
    parseAutonomousTokenMode: () => Effect.die("unused in this test"),
    loadWalletPrivateKey: () => Effect.succeed(""),
    requireAgentInstanceId: () => Effect.succeed("primary"),
    assertSolBidResearchPaperOnly: () => Effect.void,
    assertHedgeShadowPaperOnly: () => Effect.void,
    warnOrRejectConfigValue: (strict, name, raw, applied) => {
      calls.push({ strict, name, raw, applied });
    },
    loadSystemOneSettings: () => Effect.die("unused in this test"),
  };
}

describe("EVM live section strict reload", () => {
  it("asks the reload path to reject an inverted range pair and keeps the defaults", async () => {
    const calls: WarnRejectCall[] = [];
    const saved = process.env.EVM_LIVE_POOLS;
    delete process.env.EVM_LIVE_POOLS;
    try {
      const strict = await Effect.runPromise(loadEvmLiveSection(evmLiveTestHelpers(calls), true));
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        strict: true,
        name: "EVM_LIVE_RANGE_UPPER_DROP_PCT",
      });
      expect(strict.fields.evmLiveRangeLowerDropPct).toBe(EVM_LIVE_DEFAULTS.rangeLowerDropPct);
      expect(strict.fields.evmLiveRangeUpperDropPct).toBe(EVM_LIVE_DEFAULTS.rangeUpperDropPct);
      const startupCalls: WarnRejectCall[] = [];
      const startup = await Effect.runPromise(
        loadEvmLiveSection(evmLiveTestHelpers(startupCalls), false),
      );
      expect(startupCalls[0]?.strict).toBe(false);
      expect(startup.fields.evmLiveRangeLowerDropPct).toBe(EVM_LIVE_DEFAULTS.rangeLowerDropPct);
    } finally {
      if (saved === undefined) delete process.env.EVM_LIVE_POOLS;
      else process.env.EVM_LIVE_POOLS = saved;
    }
  });
});

// ---------------------------------------------------------------------------
// CLI status E2E
// ---------------------------------------------------------------------------

describe("prism evm lane status", () => {
  it("reports readiness and open rows read-only as JSON", async () => {
    fs.mkdirSync(path.join(__dirname, "tmp-e2e"), { recursive: true });
    const dir = fs.mkdtempSync(path.join(__dirname, "tmp-e2e", "evm-lane-"));
    const dbPath = path.join(dir, "prism.db");
    const db = createDatabase(dbPath);
    db.close();
    const env = {
      ...process.env,
      PRISM_CONFIG_DIR: dir,
      SQLITE_DB_PATH: dbPath,
      EVM_LIVE_ENABLED: "true",
      EVM_LIVE_CHAIN: "base",
      EVM_LIVE_POOLS: POOL,
      EVM_LIVE_NATIVE_PRICE_USD: "3000",
      EVM_LIVE_RANGE_LOWER_DROP_PCT: "0.25",
      EVM_LIVE_RANGE_UPPER_DROP_PCT: "0.01",
      BASE_RPC_URL: "http://127.0.0.1:1",
      PRISM_FEEDBACK_OPT_OUT: "true",
      PAPER_TRADING: "false",
      WALLET_PRIVATE_KEY: "",
      EVM_PRIVATE_KEY: "",
    };
    const proc = Bun.spawnSync(["bun", CLI, "evm", "lane", "status", "--json"], {
      cwd: path.join(__dirname, ".."),
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = new TextDecoder().decode(proc.stdout);
    if (proc.exitCode !== 0) {
      throw new Error(
        `lane status failed (${proc.exitCode}): ${stdout} ${new TextDecoder().decode(proc.stderr)}`,
      );
    }
    // SAFETY: the command emits exactly this JSON envelope (asserted field by field below).
    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      enabled: boolean;
      chain: string;
      pools: string[];
      positions: { open: unknown[]; pending: unknown[] };
      readiness: { rpcConfigured: boolean; ledgerTablePresent: boolean };
      caps: { maxSizeUsd: number };
      exitState: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.enabled).toBe(true);
    expect(parsed.chain).toBe("base");
    expect(parsed.pools).toEqual([POOL]);
    expect(parsed.positions.open).toHaveLength(0);
    expect(parsed.readiness.rpcConfigured).toBe(true);
    expect(parsed.readiness.ledgerTablePresent).toBe(true);
    expect(parsed.caps.maxSizeUsd).toBe(20);
    expect(parsed.exitState).toBe("idle");
    fs.mkdirSync(path.dirname(ARTIFACT), { recursive: true });
    fs.writeFileSync(ARTIFACT, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o600 });
    fs.rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  it("resolves a stranded pending row and refuses an ambiguous mint hash", async () => {
    fs.mkdirSync(path.join(__dirname, "tmp-e2e"), { recursive: true });
    const dir = fs.mkdtempSync(path.join(__dirname, "tmp-e2e", "evm-resolve-"));
    const dbPath = path.join(dir, "prism.db");
    const db = createDatabase(dbPath);
    try {
      const ledger = createEvmCanaryLedger(db);
      const now = Date.now();
      await Effect.runPromise(
        ledger.insertEvmCanaryTrade({
          ...baseTrade({
            tradeId: "stranded-1",
            status: "pending",
            tokenId: null,
            depositedUsd: 20,
            liveGasUsd: null,
            openTxHash: null,
            notes: "intent=pre-broadcast mint; deposit unmeasured",
          }),
          openedAtMs: now - 60_000,
        }),
      );
      await Effect.runPromise(
        ledger.insertEvmCanaryTrade({
          ...baseTrade({
            tradeId: "ambiguous-1",
            status: "pending",
            tokenId: null,
            depositedUsd: 20,
            liveGasUsd: null,
            openTxHash: `0x${"ab".repeat(32)}`,
            notes: "ambiguous broadcast",
          }),
          openedAtMs: now - 30_000,
        }),
      );
    } finally {
      db.close();
    }
    const env = {
      ...process.env,
      PRISM_CONFIG_DIR: dir,
      SQLITE_DB_PATH: dbPath,
      EVM_LIVE_ENABLED: "false",
      EVM_LIVE_CHAIN: "base",
      EVM_LIVE_POOLS: POOL,
      PRISM_FEEDBACK_OPT_OUT: "true",
      PAPER_TRADING: "false",
      WALLET_PRIVATE_KEY: "",
      EVM_PRIVATE_KEY: "",
    };
    const spawn = (args: ReadonlyArray<string>) =>
      Bun.spawnSync(["bun", CLI, "evm", "lane", ...args], {
        cwd: path.join(__dirname, ".."),
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
    try {
      const before = spawn(["status", "--json"]);
      // SAFETY: the CLI emits exactly this JSON envelope (asserted field by field).
      const beforeJson = JSON.parse(new TextDecoder().decode(before.stdout)) as {
        strandedPendingCount: number;
        exitState: string;
        positions: { pending: Array<{ tradeId: string; needsResolution: boolean }> };
      };
      expect(beforeJson.exitState).toBe("active");
      expect(beforeJson.strandedPendingCount).toBe(1);
      expect(beforeJson.positions.pending).toHaveLength(2);
      expect(beforeJson.positions.pending.filter((row) => row.needsResolution)).toHaveLength(1);

      const refusedNoForce = spawn(["resolve", "stranded-1", "--json"]);
      // SAFETY: the CLI emits exactly this JSON envelope (asserted field by field).
      const refusedNoForceJson = JSON.parse(new TextDecoder().decode(refusedNoForce.stdout)) as {
        ok: boolean;
        error: { code: string };
      };
      expect(refusedNoForce.exitCode).toBe(1);
      expect(refusedNoForceJson.ok).toBe(false);
      expect(refusedNoForceJson.error.code).toBe("needs_force");

      const resolved = spawn(["resolve", "stranded-1", "--force", "--json"]);
      // SAFETY: the CLI emits exactly this JSON envelope (asserted field by field).
      const resolvedJson = JSON.parse(new TextDecoder().decode(resolved.stdout)) as {
        ok: boolean;
        tradeId: string;
        status: string;
      };
      if (resolved.exitCode !== 0) {
        throw new Error(
          `force resolve failed (${resolved.exitCode}): ${new TextDecoder().decode(resolved.stdout)} ${new TextDecoder().decode(resolved.stderr)}`,
        );
      }
      expect(resolved.exitCode).toBe(0);
      expect(resolvedJson).toMatchObject({ ok: true, tradeId: "stranded-1", status: "failed" });

      const refused = spawn(["resolve", "ambiguous-1", "--json"]);
      // SAFETY: the CLI emits exactly this JSON envelope (asserted field by field).
      const refusedJson = JSON.parse(new TextDecoder().decode(refused.stdout)) as {
        ok: boolean;
        error: { code: string };
      };
      expect(refused.exitCode).toBe(1);
      expect(refusedJson.ok).toBe(false);
      expect(refusedJson.error.code).toBe("ambiguous_broadcast");

      const after = spawn(["status", "--json"]);
      // SAFETY: the CLI emits exactly this JSON envelope (asserted field by field).
      const afterJson = JSON.parse(new TextDecoder().decode(after.stdout)) as {
        strandedPendingCount: number;
        positions: { pending: unknown[] };
      };
      expect(afterJson.strandedPendingCount).toBe(0);
      expect(afterJson.positions.pending).toHaveLength(1);

      const checkDb = createDatabase(dbPath);
      try {
        const checkLedger = createEvmCanaryLedger(checkDb);
        const stranded = await Effect.runPromise(checkLedger.getEvmCanaryTrade("stranded-1"));
        const ambiguous = await Effect.runPromise(checkLedger.getEvmCanaryTrade("ambiguous-1"));
        expect(stranded?.status).toBe("failed");
        expect(stranded?.notes).toContain("FORCED");
        expect(stranded?.depositedUsd).toBe(0);
        expect(ambiguous?.status).toBe("pending");
        fs.mkdirSync(path.dirname(ARTIFACT), { recursive: true });
        fs.writeFileSync(
          path.join(__dirname, "tmp-e2e", "evm-canary-lane-resolve.json"),
          `${JSON.stringify({ before: beforeJson, refusedNoForce: refusedNoForceJson, resolved: resolvedJson, refused: refusedJson, after: afterJson }, null, 2)}\n`,
          { mode: 0o600 },
        );
      } finally {
        checkDb.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
