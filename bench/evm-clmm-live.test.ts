/**
 * Wave 9B: Base/BSC CLMM live micro-canary executor, viem transport port and
 * the `prism evm` CLI surface.
 *
 * Failure modes pinned:
 *  - single-sided range math: tick-spacing aligned, quote-side strict, and a
 *    collapse / crossing / non-finite input fails closed;
 *  - local signer loading: `EVM_PRIVATE_KEY` wins over the keystore, a
 *    malformed env key fails closed (never falls back), live mode refuses a
 *    group/world-readable keystore, and the key never reaches an error;
 *  - dry-run: read-only (zero broadcasts, zero nonce reservations), an exact
 *    finite approval plan (BSC USDT zero-reset), the mint simulation deferred
 *    until the allowance covers, and the gas cap enforced only once the mint
 *    is measurable;
 *  - open: caps before any send, exact approvals, guarded mint, ERC-721
 *    tokenId extraction, measured gas USD, partial broadcasts reported;
 *  - close: EXIT-sovereign (the entry gas cap rejects, the exit still lands),
 *    decrease -> collect -> burn ordering, empty positions are no-ops;
 *  - CLI E2E: a real loopback JSON-RPC server drives `prism evm status` and
 *    `prism evm dry-run`; no RPC URL leaks and nothing is ever broadcast.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeFunctionData, encodeAbiParameters, parseAbi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  generateEvmWalletFile,
  getEvmWalletKeystorePath,
  loadEvmLocalAccount,
} from "../engine/evm-wallet-keystore.js";
import type { JsonValue } from "../engine/types.js";
import {
  EVM_LIVE_SETTLEMENT_TOKENS,
  createSequentialNonceManager,
} from "../engine/venues/evm-live-guardrails.js";
import {
  closeMicroCanaryPosition,
  computeBelowSpotSingleSidedTicks,
  dryRunMicroCanaryOpen,
  openMicroCanaryPosition,
  type BelowSpotTicks,
  type BelowSpotTicksInput,
  type EvmClmmLivePort,
} from "../engine/venues/evm-clmm-live.js";
import type {
  EvmMicroCanaryApprovalOutcome,
  EvmMicroCanaryApprovalPlanView,
  EvmMicroCanaryApproveStepView,
  EvmMicroCanaryCloseAction,
  EvmMicroCanaryCloseSuccess,
  EvmMicroCanaryDryRunSuccess,
  EvmMicroCanaryExecutionStage,
  EvmMicroCanaryFailure,
  EvmMicroCanaryGasView,
  EvmMicroCanaryOpenSuccess,
  EvmMicroCanaryPlanStage,
  EvmMicroCanaryPoolView,
  EvmMicroCanarySettlementView,
  EvmMicroCanaryStage,
} from "../engine/venues/evm-clmm-result.js";
import {
  evmAmount0Delta,
  evmAmount1Delta,
  evmLiquidityForAmount0,
  evmLiquidityForAmount1,
  evmSingleSidedQuoteMinimums,
  evmSqrtRatioAtTick,
} from "../engine/venues/evm-clmm-math.js";
import {
  replacementRejection,
  type EvmReplacementTransactionView,
} from "../engine/venues/evm-tx-replacement.js";
import {
  EVM_CLMM_CONTRACTS,
  EvmReplacementRejectedError,
  createViemEvmExecutionPort,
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
const ARTIFACT = path.join(__dirname, "tmp-e2e", "evm-clmm-live-dry-run.json");

const WETH: Address = "0x4200000000000000000000000000000000000006";
const BASE_USDC: Address = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const BSC_USDT: Address = "0x55d398326f99059ff775485246999027b3197955";
const WBNB: Address = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const BASE_NPM: Address = EVM_CLMM_CONTRACTS.base.nonfungiblePositionManager;
const BSC_NPM: Address = EVM_CLMM_CONTRACTS.bsc.nonfungiblePositionManager;
const OWNER: Address = "0x2222222222222222222222222222222222222222";
const OTHER_OWNER: Address = "0x3333333333333333333333333333333333333333";
const POOL: Address = "0x00000000000000000000000000000000000000aa";
const TRANSFER_TOPIC: Hex = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_TOPIC: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
const INCREASE_LIQUIDITY_TOPIC: Hex =
  "0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f";
const MINT_SELECTOR = "0x88316456";
const DECREASE_SELECTOR = "0x0c49ccbe";
const COLLECT_SELECTOR = "0xfc6f7865";
const BURN_SELECTOR = "0x42966c68";
const APPROVE_SELECTOR = "0x095ea7b3";
const TOKEN_ID = 4242n;
const GAS_PER_TX = 60_000n;
const GAS_PRICE_WEI = 1_000_000_000n;
const NATIVE_PRICE_USD = 3_000;
const PREVIOUS_MINT_HASH: Hex = `0x${"ab".repeat(32)}`;
const UNKNOWN_MINT_HASH: Hex = `0x${"cd".repeat(32)}`;
const ORIGINAL_TX_HASH: Hex = `0x${"11".repeat(32)}`;
const REPLACEMENT_TX_HASH: Hex = `0x${"22".repeat(32)}`;
const BLOCK_HASH: Hex = `0x${"33".repeat(32)}`;
const CALLDATA: Hex = "0xdeadbeef";
const EMPTY_BLOOM: Hex = `0x${"00".repeat(256)}`;

const NPM_TEST_ABI = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
]);

const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function isHex(value: string): value is Hex {
  return HEX_BYTES_RE.test(value);
}

function requireHex(value: string): Hex {
  if (!isHex(value)) throw new Error(`not hex: ${value}`);
  return value;
}

function isAddress(value: string): value is Address {
  return ADDRESS_RE.test(value);
}

function requireAddress(value: string): Address {
  if (!isAddress(value)) throw new Error(`not an address: ${value}`);
  return value;
}

function isStringValue(value: unknown): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isJsonObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function selectorOf(data: string): string {
  return data.slice(0, 10).toLowerCase();
}

function addressTopic(address: string): Hex {
  return requireHex(`0x${address.slice(2).toLowerCase().padStart(64, "0")}`);
}

function bigintTopic(value: bigint): Hex {
  return requireHex(`0x${value.toString(16).padStart(64, "0")}`);
}

// ---------------------------------------------------------------------------
// Pure range math
// ---------------------------------------------------------------------------

describe("computeBelowSpotSingleSidedTicks", () => {
  it("aligns a below-spot band strictly below the active tick when quote is token1", () => {
    const input: BelowSpotTicksInput = {
      currentTick: 80_073,
      tickSpacing: 10,
      lowerDropPct: 0.25,
      upperDropPct: 0.01,
      quoteIsToken0: false,
    };
    const ticks: BelowSpotTicks | null = computeBelowSpotSingleSidedTicks(input);
    expect(ticks).toEqual({ tickLower: 77_190, tickUpper: 79_970 });
    if (ticks === null) return;
    expect(ticks.tickUpper).toBeLessThan(80_073);
  });

  it("mirrors the band above the active tick when quote is token0", () => {
    const ticks = computeBelowSpotSingleSidedTicks({
      currentTick: 200_000,
      tickSpacing: 1,
      lowerDropPct: 0.25,
      upperDropPct: 0.01,
      quoteIsToken0: true,
    });
    expect(ticks).toEqual({ tickLower: 200_101, tickUpper: 202_877 });
    if (ticks === null) return;
    expect(ticks.tickLower).toBeGreaterThan(200_000);
  });

  it("fails closed on a collapsed band", () => {
    expect(
      computeBelowSpotSingleSidedTicks({
        currentTick: 80_073,
        tickSpacing: 100_000,
        lowerDropPct: 0.25,
        upperDropPct: 0.01,
        quoteIsToken0: false,
      }),
    ).toBeNull();
  });

  it("fails closed on invalid ticks, spacing and drop fractions", () => {
    const base = {
      currentTick: 80_073,
      tickSpacing: 10,
      lowerDropPct: 0.25,
      upperDropPct: 0.01,
      quoteIsToken0: false,
    };
    expect(computeBelowSpotSingleSidedTicks({ ...base, currentTick: 999_999 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, currentTick: Number.NaN })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, currentTick: 1.5 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, tickSpacing: 0 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, tickSpacing: 0.5 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, upperDropPct: 0 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, lowerDropPct: 1 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, upperDropPct: 0.5 })).toBeNull();
    expect(computeBelowSpotSingleSidedTicks({ ...base, lowerDropPct: 0.01 })).toBeNull();
  });

  it("fails closed when the mirrored band leaves the tick range", () => {
    expect(
      computeBelowSpotSingleSidedTicks({
        currentTick: 885_000,
        tickSpacing: 1,
        lowerDropPct: 0.9,
        upperDropPct: 0.5,
        quoteIsToken0: true,
      }),
    ).toBeNull();
  });

  it("keeps every valid band spaced, ordered and strictly quote-side (property)", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -800_000, max: 800_000 }),
        fc.integer({ min: 1, max: 200 }),
        fc.double({ min: 0.001, max: 0.95, noNaN: true }),
        fc.double({ min: 0.0001, max: 0.95, noNaN: true }),
        fc.boolean(),
        (currentTick, tickSpacing, first, second, quoteIsToken0) => {
          const lowerDropPct = Math.max(first, second);
          const upperDropPct = Math.min(first, second);
          fc.pre(upperDropPct < lowerDropPct);
          const ticks = computeBelowSpotSingleSidedTicks({
            currentTick,
            tickSpacing,
            lowerDropPct,
            upperDropPct,
            quoteIsToken0,
          });
          if (ticks === null) return;
          expect(Number.isInteger(ticks.tickLower / tickSpacing)).toBe(true);
          expect(Number.isInteger(ticks.tickUpper / tickSpacing)).toBe(true);
          expect(ticks.tickLower).toBeLessThan(ticks.tickUpper);
          if (quoteIsToken0) {
            expect(ticks.tickLower).toBeGreaterThan(currentTick);
          } else {
            expect(ticks.tickUpper).toBeLessThan(currentTick);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});

// ---------------------------------------------------------------------------
// Local signer loading
// ---------------------------------------------------------------------------

describe("loadEvmLocalAccount", () => {
  let dir: string;
  let ambientEvmKey: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-evm-live-signer-"));
    // Isolate the signer loader from an ambient EVM_PRIVATE_KEY: every test
    // passes its own `env` instead of mutating global process state, so a
    // developer's shell key (or another test's) can never leak into a case.
    ambientEvmKey = process.env.EVM_PRIVATE_KEY;
    delete process.env.EVM_PRIVATE_KEY;
    process.env.PRISM_CONFIG_DIR = dir;
  });

  afterEach(() => {
    delete process.env.PRISM_CONFIG_DIR;
    if (ambientEvmKey === undefined) delete process.env.EVM_PRIVATE_KEY;
    else process.env.EVM_PRIVATE_KEY = ambientEvmKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const EMPTY_ENV: Record<string, string> = {};

  function readStoredKey(): string {
    const parsed: JsonValue = JSON.parse(fs.readFileSync(getEvmWalletKeystorePath(), "utf8"));
    if (!isJsonObject(parsed)) throw new Error("bad keystore");
    const key = parsed["privateKey"];
    if (!isStringValue(key)) throw new Error("bad keystore key");
    return key;
  }

  it("returns the keystore account and never exposes the raw key", () => {
    const generated = generateEvmWalletFile();
    const storedKey = readStoredKey();
    const loaded = loadEvmLocalAccount({ env: EMPTY_ENV });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.source).toBe("keystore");
    expect(loaded.account.address).toBe(generated.address);
    expect(JSON.stringify(loaded)).not.toContain(storedKey);
  });

  it("prefers EVM_PRIVATE_KEY over the keystore file", () => {
    generateEvmWalletFile();
    const envKey = generatePrivateKey();
    const envAccount = privateKeyToAccount(envKey);
    const loaded = loadEvmLocalAccount({ env: { EVM_PRIVATE_KEY: envKey } });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.source).toBe("env");
    expect(loaded.account.address).toBe(envAccount.address);
  });

  it("fails closed on a malformed env key without echoing it or using the file", () => {
    generateEvmWalletFile();
    const loaded = loadEvmLocalAccount({ env: { EVM_PRIVATE_KEY: "0xnot-a-private-key" } });
    expect(loaded.ok).toBe(false);
    if (loaded.ok) return;
    expect(loaded.error).toContain("EVM_PRIVATE_KEY");
    expect(loaded.error).not.toContain("0xnot-a-private-key");
  });

  it("refuses a loose keystore in live mode and loads it in paper mode", () => {
    generateEvmWalletFile();
    fs.chmodSync(getEvmWalletKeystorePath(), 0o644);
    if (process.platform !== "win32") {
      // Windows has no POSIX mode bits; the live loader skips that check there.
      const live = loadEvmLocalAccount({ env: EMPTY_ENV, live: true });
      expect(live.ok).toBe(false);
      if (!live.ok) expect(live.error).toContain("Live trading refuses");
    }
    expect(loadEvmLocalAccount({ env: EMPTY_ENV }).ok).toBe(true);
  });

  it("reports a missing signer without inventing one", () => {
    const loaded = loadEvmLocalAccount({ env: EMPTY_ENV });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("no EVM signer configured");
  });

  it("rejects a keystore whose stored address does not match its key", () => {
    generateEvmWalletFile();
    const storedKey = readStoredKey();
    const tampered = { address: OTHER_OWNER, privateKey: storedKey };
    fs.writeFileSync(getEvmWalletKeystorePath(), JSON.stringify(tampered), { mode: 0o600 });
    const loaded = loadEvmLocalAccount({ env: EMPTY_ENV });
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("does not match");
  });
});

// ---------------------------------------------------------------------------
// Fake transport port
// ---------------------------------------------------------------------------

interface FakePortState {
  chainId: number;
  npm: Address;
  signerAddress: Address | null;
  pool: EvmPoolMeta;
  slot0: EvmPoolSlot0;
  nativeBalanceWei: bigint;
  quoteBalanceAtomic: bigint;
  allowanceAtomic: bigint;
  position: EvmNpmPositionState;
  positionOwner: Address;
  ownerOfReverts: boolean;
  factoryPool: Address;
  revertingSelectors: ReadonlyArray<string>;
  revertReason: string;
  gasPerTx: bigint;
  gasPriceWei: bigint;
  /** Per-receipt OP-stack L1 data fee; null models a node omitting it. */
  l1FeeWei: bigint | null;
  receiptStatus: "success" | "reverted";
  /** Selectors whose receipt never becomes readable (receipt-wait failure). */
  unreadableReceiptSelectors: ReadonlyArray<string>;
  /** Selectors whose broadcast throws, modelling an unknown send outcome. */
  sendFailureSelectors: Array<string>;
  includeMintLog: boolean;
  tokenId: bigint;
  sent: Array<{ readonly to: Address; readonly data: string }>;
  nonceReads: number;
  /** Pending nonce the chain reports before the first broadcast. */
  startNonce: number;
  receipts: Map<string, EvmTxReceipt>;
  /** Receipts that predate this attempt (mint recovery fixtures). */
  extraReceipts: Map<string, EvmTxReceipt>;
}

interface FakePort {
  readonly port: EvmClmmLivePort;
  readonly state: FakePortState;
}

const BASE_POOL: EvmPoolMeta = { token0: WETH, token1: BASE_USDC, fee: 500, tickSpacing: 10 };
const BSC_POOL: EvmPoolMeta = { token0: BSC_USDT, token1: WBNB, fee: 100, tickSpacing: 1 };
const EMPTY_POSITION: EvmNpmPositionState = {
  token0: WETH,
  token1: BASE_USDC,
  fee: 500,
  tickLower: 77_190,
  tickUpper: 79_970,
  liquidity: 0n,
  tokensOwed0: 0n,
  tokensOwed1: 0n,
};

function approvalLogs(state: FakePortState, tx: EvmTransactionWithFees): EvmTxLog[] {
  const logs: EvmTxLog[] = [];
  if (state.includeMintLog && selectorOf(tx.data) === MINT_SELECTOR) {
    const decoded = decodeFunctionData({ abi: NPM_TEST_ABI, data: requireHex(tx.data) });
    if (decoded.functionName !== "mint") throw new Error("not a mint calldata");
    const recipient = decoded.args[0].recipient;
    logs.push({
      address: state.npm,
      topics: [TRANSFER_TOPIC, ZERO_TOPIC, addressTopic(recipient), bigintTopic(state.tokenId)],
      data: "0x",
    });
    logs.push({
      address: state.npm,
      topics: [INCREASE_LIQUIDITY_TOPIC, bigintTopic(state.tokenId)],
      data: encodeAbiParameters(
        [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
        [1n, decoded.args[0].amount0Desired, decoded.args[0].amount1Desired],
      ),
    });
  }
  return logs;
}

function buildReceipt(
  state: FakePortState,
  tx: EvmTransactionWithFees,
  txHash: string,
): EvmTxReceipt {
  return {
    status: state.receiptStatus,
    transactionHash: txHash,
    gasUsed: state.gasPerTx,
    effectiveGasPriceWei: state.gasPriceWei,
    l1FeeWei: state.l1FeeWei,
    logs: approvalLogs(state, tx),
    blockNumber: 1n,
  };
}

function createFakePort(overrides: Partial<FakePortState> = {}): FakePort {
  const state: FakePortState = {
    chainId: EVM_LIVE_SETTLEMENT_TOKENS.base.chainId,
    npm: BASE_NPM,
    signerAddress: OWNER,
    pool: BASE_POOL,
    slot0: { sqrtPriceX96: 1n << 96n, tick: 80_073 },
    nativeBalanceWei: 10n ** 18n,
    quoteBalanceAtomic: 50_000_000n,
    allowanceAtomic: 0n,
    position: EMPTY_POSITION,
    positionOwner: OWNER,
    ownerOfReverts: false,
    factoryPool: POOL,
    revertingSelectors: [],
    revertReason: "execution reverted: STF",
    gasPerTx: GAS_PER_TX,
    gasPriceWei: GAS_PRICE_WEI,
    l1FeeWei: 0n,
    receiptStatus: "success",
    unreadableReceiptSelectors: [],
    sendFailureSelectors: [],
    includeMintLog: true,
    tokenId: TOKEN_ID,
    sent: [],
    nonceReads: 0,
    startNonce: 0,
    receipts: new Map(),
    extraReceipts: new Map(),
    ...overrides,
  };
  let pendingNonce = state.startNonce;
  const port: EvmClmmLivePort = {
    signerAddress: state.signerAddress,
    getChainId: async () => state.chainId,
    ethCall: async (tx) =>
      state.revertingSelectors.includes(selectorOf(tx.data))
        ? { ok: false, revertReason: state.revertReason }
        : { ok: true, returnData: "0x" },
    estimateGas: async () => state.gasPerTx,
    getGasPriceWei: async () => state.gasPriceWei,
    sendTransaction: async (tx) => {
      const to = requireAddress(tx.to);
      if (state.sendFailureSelectors.includes(selectorOf(tx.data))) {
        throw new Error("node dropped the connection after accepting the payload");
      }
      state.sent.push({ to, data: tx.data });
      const txHash = requireHex(`0x${state.sent.length.toString(16).padStart(64, "0")}`);
      if (!state.unreadableReceiptSelectors.includes(selectorOf(tx.data))) {
        state.receipts.set(txHash, buildReceipt(state, tx, txHash));
      }
      pendingNonce += 1;
      return { txHash };
    },
    getPendingTransactionCount: async () => {
      state.nonceReads += 1;
      return pendingNonce;
    },
    readErc20Allowance: async () => state.allowanceAtomic,
    readErc20Balance: async () => state.quoteBalanceAtomic,
    readErc20Decimals: async (token) => {
      const normalized = token.toLowerCase();
      return normalized === WETH.toLowerCase() || normalized === WBNB.toLowerCase() ? 18 : 6;
    },
    readNativeBalance: async () => state.nativeBalanceWei,
    readPoolSlot0: async () => state.slot0,
    readPoolMeta: async () => state.pool,
    readFactoryPool: async () => state.factoryPool,
    readNpmPosition: async () => state.position,
    readNpmOwner: async () => {
      if (state.ownerOfReverts) throw new Error("execution reverted: nonexistent token");
      return state.positionOwner;
    },
    readNpmOwnerStatus: async () => (state.ownerOfReverts ? "missing" : "owned"),
    waitForReceipt: async (txHash) => {
      const receipt = state.extraReceipts.get(txHash) ?? state.receipts.get(txHash);
      if (receipt === undefined) throw new Error("no receipt recorded");
      return receipt;
    },
  };
  return { port, state };
}

function nonceManagerFor(port: EvmClmmLivePort, chainId = EVM_LIVE_SETTLEMENT_TOKENS.base.chainId) {
  return createSequentialNonceManager({ chainId, ownerAddress: OWNER, port });
}

/** A landed micro-canary mint receipt, as a crash-recovery attempt would find it. */
function recoveredMintReceipt(): EvmTxReceipt {
  return {
    status: "success",
    transactionHash: PREVIOUS_MINT_HASH,
    gasUsed: GAS_PER_TX,
    effectiveGasPriceWei: GAS_PRICE_WEI,
    l1FeeWei: 0n,
    logs: [
      {
        address: BASE_NPM,
        topics: [TRANSFER_TOPIC, ZERO_TOPIC, addressTopic(OWNER), bigintTopic(TOKEN_ID)],
        data: "0x",
      },
      {
        address: BASE_NPM,
        topics: [INCREASE_LIQUIDITY_TOPIC, bigintTopic(TOKEN_ID)],
        data: encodeAbiParameters(
          [{ type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
          [1n, 0n, 20_000_000n],
        ),
      },
    ],
    blockNumber: 1n,
  };
}

const BASE_DRY_RUN = {
  chain: "base",
  enabled: true,
  poolAddress: POOL,
  ownerAddress: OWNER,
  sizeUsd: 20,
  openPositions: 0,
  lowerDropPct: 0.25,
  upperDropPct: 0.01,
  nativePriceUsd: NATIVE_PRICE_USD,
  configMaxSizeUsd: 20,
  configMaxOpenPositions: 1,
  maxGasUsd: 0.5,
};

function baseOpenInput(port: EvmClmmLivePort) {
  return {
    ...BASE_DRY_RUN,
    port,
    nonceManager: nonceManagerFor(port),
  };
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

describe("dryRunMicroCanaryOpen", () => {
  it("plans the exact approval without broadcasting or reserving a nonce", async () => {
    const { port, state } = createFakePort();
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ticks.tickUpper).toBeLessThan(result.currentTick);
    expect(result.quoteAmountAtomic).toBe("20000000");
    expect(result.approvalPlan.requiredAtomic).toBe("20000000");
    expect(result.approvalPlan.steps).toEqual([
      { kind: "exact-approve", amountAtomic: "20000000" },
    ]);
    expect(result.approvalPlan.zeroResetRequired).toBe(false);
    expect(result.gas.mintSimulationDeferred).toBe(true);
    expect(result.gas.mintUsd).toBeNull();
    expect(result.gas.totalUsd).toBeNull();
    expect(result.gasCapEvaluated).toBe(false);
    expect(result.gas.approvalUsd).not.toBeNull();
    expect(state.sent).toEqual([]);
    expect(state.nonceReads).toBe(0);
  });

  it("simulates the mint and prices gas once the allowance covers the deposit", async () => {
    const { port, state } = createFakePort({ allowanceAtomic: 50_000_000n });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.approvalPlan.steps).toEqual([]);
    expect(result.gas.mintSimulationDeferred).toBe(false);
    expect(result.gas.totalUsd).toBeCloseTo(0.18, 6);
    expect(result.gasCapEvaluated).toBe(true);
    expect(state.sent).toEqual([]);
    expect(state.nonceReads).toBe(0);
  });

  it("shows the BSC USDT zero-reset before the exact approval", async () => {
    const { port } = createFakePort({
      chainId: EVM_LIVE_SETTLEMENT_TOKENS.bsc.chainId,
      npm: BSC_NPM,
      pool: BSC_POOL,
      slot0: { sqrtPriceX96: 1n << 96n, tick: 200_000 },
      allowanceAtomic: 5n * 10n ** 18n,
      quoteBalanceAtomic: 50n * 10n ** 18n,
    });
    const result = await dryRunMicroCanaryOpen({
      ...BASE_DRY_RUN,
      chain: "bsc",
      port,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quoteIsToken0).toBe(true);
    expect(result.ticks.tickLower).toBeGreaterThan(result.currentTick);
    expect(result.approvalPlan.zeroResetRequired).toBe(true);
    expect(result.approvalPlan.steps.map((step) => step.kind)).toEqual([
      "reset-zero",
      "exact-approve",
    ]);
    expect(result.approvalPlan.steps[0]?.amountAtomic).toBe("0");
    expect(result.approvalPlan.steps[1]?.amountAtomic).toBe((20n * 10n ** 18n).toString());
    // The exact approval runs after the reset, so it cannot be simulated
    // against the pre-reset allowance; its gas is deferred, never invented.
    expect(result.gas.approvalSimulationDeferred).toBe(true);
    expect(result.gas.approvalUsd).toBeNull();
    expect(result.gas.totalUsd).toBeNull();
    expect(result.gasCapEvaluated).toBe(false);
    expect(result.warnings.join(" ")).toContain("approve simulation deferred");
  });

  it("fails a dry-run with the shared failure envelope", async () => {
    const { port } = createFakePort({ quoteBalanceAtomic: 1_000_000n });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("funding");
    expect(result.txHashes).toEqual([]);
    expect(result.gasPaidUsd).toBeNull();
    expect(result.submitted).toBe(false);
    expect(result.attemptedNonce).toBeNull();
  });

  it("rejects an oversized entry, a full slot and a disabled lane before reads", async () => {
    const oversized = createFakePort();
    const size = await dryRunMicroCanaryOpen({
      ...BASE_DRY_RUN,
      sizeUsd: 25,
      port: oversized.port,
    });
    expect(size.ok).toBe(false);
    if (!size.ok) expect(size.stage).toBe("guard");

    const full = createFakePort();
    const slot = await dryRunMicroCanaryOpen({
      ...BASE_DRY_RUN,
      openPositions: 1,
      port: full.port,
    });
    expect(slot.ok).toBe(false);
    if (!slot.ok) expect(slot.stage).toBe("guard");

    const off = createFakePort();
    const disabled = await dryRunMicroCanaryOpen({
      ...BASE_DRY_RUN,
      enabled: false,
      port: off.port,
    });
    expect(disabled.ok).toBe(false);
    if (!disabled.ok) expect(disabled.stage).toBe("guard");
    expect(off.state.nonceReads).toBe(0);
  });

  it("rejects a pool that does not hold the canonical settlement token", async () => {
    const { port } = createFakePort({
      pool: { token0: WETH, token1: WBNB, fee: 500, tickSpacing: 10 },
    });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe("range");
  });

  it("rejects a lookalike pool the factory does not report for its token0/token1/fee", async () => {
    const { port, state } = createFakePort({ factoryPool: OTHER_OWNER });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("range");
      expect(result.reason).toContain("not the canonical");
    }
    expect(state.sent).toEqual([]);
  });

  it("reports a reverted approval simulation instead of broadcasting", async () => {
    const { port, state } = createFakePort({ revertingSelectors: [APPROVE_SELECTOR] });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("simulation");
      expect(result.reason).toContain("STF");
    }
    expect(state.sent).toEqual([]);
  });

  it("rejects a measurable gas bill above the cap", async () => {
    const { port } = createFakePort({
      allowanceAtomic: 50_000_000n,
      gasPerTx: 10_000_000n,
    });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("guard");
      expect(result.reason).toContain("gas-exceeds-cap");
    }
  });

  it("fails closed when the wallet cannot fund the quote leg", async () => {
    const { port } = createFakePort({ quoteBalanceAtomic: 1_000_000n });
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe("funding");
  });
});

// ---------------------------------------------------------------------------
// Entry gas budget
// ---------------------------------------------------------------------------

describe("openMicroCanaryPosition entry gas budget", () => {
  it("allows approvals plus the mint exactly at the budget boundary", async () => {
    const { port } = createFakePort();
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      entryGasBudgetUsd: 0.36,
    });
    expect(result.ok).toBe(true);
  });

  it("does not send the mint when the remaining budget is below its estimate", async () => {
    const { port, state } = createFakePort();
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      entryGasBudgetUsd: 0.27,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe("mint");
    expect(state.sent.map((tx) => tx.data.slice(0, 10))).toEqual([APPROVE_SELECTOR]);
  });
});

// ---------------------------------------------------------------------------
// Live open
// ---------------------------------------------------------------------------

describe("openMicroCanaryPosition", () => {
  it("approves exactly then mints a single-sided below-spot position", async () => {
    const { port, state } = createFakePort();
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tokenId).toBe(TOKEN_ID.toString());
    expect(result.approvalOutcomes).toEqual([
      {
        kind: "exact-approve",
        txHash: requireHex(`0x${(1).toString(16).padStart(64, "0")}`),
        gasPaidUsd: expect.closeTo(0.18, 6),
      },
    ]);
    expect(result.gasPaidUsd).toBeCloseTo(0.36, 6);
    expect(state.sent.map((tx) => selectorOf(tx.data))).toEqual([APPROVE_SELECTOR, MINT_SELECTOR]);
    const mint = decodeFunctionData({
      abi: NPM_TEST_ABI,
      data: requireHex(state.sent[1]?.data ?? ""),
    });
    if (mint.functionName !== "mint") throw new Error("expected a mint calldata");
    const params = mint.args[0];
    expect(params.token0.toLowerCase()).toBe(WETH);
    expect(params.token1.toLowerCase()).toBe(BASE_USDC);
    expect(params.amount0Desired).toBe(0n);
    expect(params.amount1Desired).toBe(20_000_000n);
    expect(params.amount0Min).toBe(0n);
    // Exact TickMath minimum for this band + desired amount (not the desired
    // amount by assumption; both happen to agree at this width).
    expect(params.amount1Min).toBe(20_000_000n);
    expect(params.tickUpper).toBeLessThan(80_073);
    expect(params.recipient).toBe(OWNER);
    expect(result.shadow).toBeNull();
  });

  it("runs the USDT zero-reset before the exact approval on BSC", async () => {
    const { port, state } = createFakePort({
      chainId: EVM_LIVE_SETTLEMENT_TOKENS.bsc.chainId,
      npm: BSC_NPM,
      pool: BSC_POOL,
      slot0: { sqrtPriceX96: 1n << 96n, tick: 200_000 },
      allowanceAtomic: 5n * 10n ** 18n,
      quoteBalanceAtomic: 50n * 10n ** 18n,
    });
    const result = await openMicroCanaryPosition({
      ...BASE_DRY_RUN,
      chain: "bsc",
      nativePriceUsd: 600,
      maxGasUsd: 1,
      port,
      nonceManager: nonceManagerFor(port, EVM_LIVE_SETTLEMENT_TOKENS.bsc.chainId),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.approvalOutcomes.map((approval) => approval.kind)).toEqual([
      "reset-zero",
      "exact-approve",
    ]);
    expect(state.sent.map((tx) => selectorOf(tx.data))).toEqual([
      APPROVE_SELECTOR,
      APPROVE_SELECTOR,
      MINT_SELECTOR,
    ]);
    const reset = decodeFunctionData({
      abi: parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]),
      data: requireHex(state.sent[0]?.data ?? ""),
    });
    expect(reset.args[1]).toBe(0n);
  });

  it("refuses an entry above the hard cap before any send", async () => {
    const { port, state } = createFakePort();
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      sizeUsd: 25,
      configMaxSizeUsd: 25,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe("guard");
    expect(state.sent).toEqual([]);
    expect(state.nonceReads).toBe(0);
  });

  it("refuses an owner the port cannot sign for", async () => {
    const { port, state } = createFakePort();
    const mismatch = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      ownerAddress: OTHER_OWNER,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toContain("does not match");
    const readOnly = createFakePort({ signerAddress: null });
    const unsigned = await openMicroCanaryPosition(baseOpenInput(readOnly.port));
    expect(unsigned.ok).toBe(false);
    if (!unsigned.ok) expect(unsigned.reason).toContain("no local EVM signer");
    expect(state.sent).toEqual([]);
  });

  it("fails closed when the quote balance is short", async () => {
    const { port, state } = createFakePort({ quoteBalanceAtomic: 1n });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.stage).toBe("funding");
    expect(state.sent).toEqual([]);
  });

  it("reports a reverted mint pre-flight with the landed approvals", async () => {
    const { port, state } = createFakePort({ revertingSelectors: [MINT_SELECTOR] });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("mint");
      expect(result.reason).toContain("preflight-revert");
      expect(result.txHashes).toHaveLength(1);
      expect(result.gasPaidUsd).toBeCloseTo(0.18, 6);
      // The mint never reached broadcast: settled, no attempted nonce.
      expect(result.submitted).toBe(false);
      expect(result.attemptedNonce).toBeNull();
    }
    expect(state.sent.map((tx) => selectorOf(tx.data))).toEqual([APPROVE_SELECTOR]);
  });

  it("reports a mint that reverted on chain with its hash and gas", async () => {
    const { port } = createFakePort({ receiptStatus: "reverted", allowanceAtomic: 50_000_000n });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("mint");
      expect(result.txHashes).toHaveLength(1);
      expect(result.gasPaidUsd).toBeCloseTo(0.18, 6);
      expect(result.reason).toContain("reverted on chain");
    }
  });

  it("refuses to book a mint without an ERC-721 Transfer log", async () => {
    const { port } = createFakePort({ includeMintLog: false });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("mint");
      expect(result.reason).toContain("tokenId");
      expect(result.gasPaidUsd).toBeCloseTo(0.36, 6);
    }
  });

  it("compares a supplied paper shadow without fabricating unmeasured legs", async () => {
    const { port } = createFakePort();
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      paperShadow: { fillPriceUsd: null, gasUsd: 1, feesUsd: 1, netPnlUsd: null },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.shadow?.gasDriftUsd).toBeCloseTo(0.36 - 1, 6);
    expect(result.shadow?.driftAlert).toBe(true);
    expect(result.shadow?.incomplete).toBe(true);
    expect(result.shadow?.fillPriceDriftBps).toBeNull();
  });

  it("retains the first transaction's gas when that transaction reverts", async () => {
    // Allowance is short, so the FIRST transaction is the approval; it lands
    // and reverts. Its gas is real and must not be dropped with the failure.
    const { port } = createFakePort({ receiptStatus: "reverted" });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("approval");
    expect(result.txHashes).toHaveLength(1);
    expect(result.gasPaidUsd).toBeCloseTo(0.18, 6);
    // A confirmed revert is settled, not an unknown broadcast.
    expect(result.submitted).toBe(false);
    expect(result.attemptedNonce).toBeNull();
  });

  it("reports unknown gas as null when a landed receipt cannot be read", async () => {
    const { port } = createFakePort({ unreadableReceiptSelectors: [MINT_SELECTOR] });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("mint");
    // The approval landed ($0.18) but the mint's gas is unknown: never book a
    // partial sum that pretends the unknown step cost nothing.
    expect(result.txHashes).toHaveLength(2);
    expect(result.gasPaidUsd).toBeNull();
    expect(result.reason).toContain("receipt wait failed");
    // The broadcast is known (its hash is reported); only the receipt is lost.
    expect(result.submitted).toBe(false);
    expect(result.attemptedNonce).toBeNull();
  });

  it("carries the attempted nonce in the result when a broadcast outcome is unknown", async () => {
    const { port, state } = createFakePort({
      allowanceAtomic: 50_000_000n,
      startNonce: 7,
      sendFailureSelectors: [MINT_SELECTOR],
    });
    const manager = nonceManagerFor(port);
    const first = await openMicroCanaryPosition({ ...baseOpenInput(port), nonceManager: manager });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.txHashes).toEqual([]);
      expect(first.gasPaidUsd).toBeNull();
      // Machine-readable, not just a sentence: a reconciliation loop keys on
      // these two fields to resync the exact nonce after an ambiguous send.
      expect(first.submitted).toBe("unknown");
      expect(first.attemptedNonce).toBe(7);
      expect(first.reason).toContain("broadcast outcome unknown at nonce 7");
      // The ambiguous broadcast sent nothing else: no hash, no receipt.
      expect(state.sent).toEqual([]);
      expect(state.receipts.size).toBe(0);
    }
    // The nonce manager invalidated itself: the retry resyncs from the chain
    // instead of guessing, and the same nonce is not silently reused.
    const readsAfterFailure = state.nonceReads;
    state.sendFailureSelectors = [];
    const retry = await openMicroCanaryPosition({ ...baseOpenInput(port), nonceManager: manager });
    expect(state.nonceReads).toBeGreaterThan(readsAfterFailure);
    expect(retry.ok).toBe(true);
  });

  it("prices the Base L1 data fee into the measured gas", async () => {
    const { port } = createFakePort({
      allowanceAtomic: 50_000_000n,
      // 6e13 wei of L2 gas + 4e13 wei of L1 data fee = 1e14 wei = $0.30.
      l1FeeWei: 40_000_000_000_000n,
    });
    const result = await openMicroCanaryPosition(baseOpenInput(port));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.gasPaidUsd).toBeCloseTo(0.3, 6);
  });

  it("recovers a previously broadcast mint instead of minting a second position", async () => {
    const recovered = recoveredMintReceipt();
    const { port, state } = createFakePort({
      extraReceipts: new Map([[PREVIOUS_MINT_HASH, recovered]]),
    });
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      previousMintTxHash: PREVIOUS_MINT_HASH,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.tokenId).toBe(TOKEN_ID.toString());
    expect(result.mintTxHash).toBe(PREVIOUS_MINT_HASH);
    expect(result.approvalOutcomes).toEqual([]);
    expect(result.quoteAmountAtomic).toBe("20000000");
    expect(result.ticks).toEqual({ tickLower: 77_190, tickUpper: 79_970 });
    expect(result.gasPaidUsd).toBeCloseTo(0.18, 6);
    expect(state.sent).toEqual([]);
  });

  it("refuses to reconstruct a recovered mint from a non-canonical pool", async () => {
    const recovered = recoveredMintReceipt();
    const { port, state } = createFakePort({
      extraReceipts: new Map([[PREVIOUS_MINT_HASH, recovered]]),
    });
    state.factoryPool = "0x00000000000000000000000000000000000000ff";
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      previousMintTxHash: PREVIOUS_MINT_HASH,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain("is not the canonical");
    expect(state.sent).toEqual([]);
  });

  it("fails closed when a previous mint's outcome is unknown", async () => {
    const { port, state } = createFakePort();
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      previousMintTxHash: UNKNOWN_MINT_HASH,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("mint");
    expect(result.txHashes).toEqual([UNKNOWN_MINT_HASH]);
    expect(result.gasPaidUsd).toBeNull();
    expect(result.reason).toContain("refusing to mint a second position");
    expect(state.sent).toEqual([]);
  });

  it("reports a reverted previous mint with its gas and never re-mints", async () => {
    const receipt: EvmTxReceipt = {
      status: "reverted",
      transactionHash: PREVIOUS_MINT_HASH,
      gasUsed: GAS_PER_TX,
      effectiveGasPriceWei: GAS_PRICE_WEI,
      l1FeeWei: 0n,
      logs: [],
      blockNumber: 1n,
    };
    const { port, state } = createFakePort({
      extraReceipts: new Map([[PREVIOUS_MINT_HASH, receipt]]),
    });
    const result = await openMicroCanaryPosition({
      ...baseOpenInput(port),
      previousMintTxHash: PREVIOUS_MINT_HASH,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.txHashes).toEqual([PREVIOUS_MINT_HASH]);
    expect(result.gasPaidUsd).toBeCloseTo(0.18, 6);
    expect(result.reason).toContain("retry without previousMintTxHash");
    expect(state.sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Live close
// ---------------------------------------------------------------------------

describe("closeMicroCanaryPosition", () => {
  it("decreases, collects and burns regardless of the entry gas cap", async () => {
    const { port, state } = createFakePort({
      position: {
        ...EMPTY_POSITION,
        liquidity: 1_000_000n,
        tokensOwed0: 0n,
        tokensOwed1: 2_000n,
      },
      gasPerTx: 333_333n,
    });
    const result = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      // An entry cap of $0.01 rejects a $1.00 tx; the exit ceiling must not.
      maxGasUsd: 0.01,
      burnEmptyPosition: true,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actions.map((action) => action.kind)).toEqual(["decrease", "collect", "burn"]);
    expect(state.sent.map((tx) => selectorOf(tx.data))).toEqual([
      DECREASE_SELECTOR,
      COLLECT_SELECTOR,
      BURN_SELECTOR,
    ]);
    expect(result.gasPaidUsd).toBeCloseTo(3, 5);
    const decrease = decodeFunctionData({
      abi: NPM_TEST_ABI,
      data: requireHex(state.sent[0]?.data ?? ""),
    });
    if (decrease.functionName !== "decreaseLiquidity") throw new Error("expected a decrease");
    expect(decrease.args[0].liquidity).toBe(1_000_000n);
  });

  it("is an idempotent no-op for an already empty position", async () => {
    const { port, state } = createFakePort();
    const result = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.actions).toEqual([]);
    expect(result.gasPaidUsd).toBe(0);
    expect(state.sent).toEqual([]);
  });

  it("burns an empty NFT when asked", async () => {
    const { port, state } = createFakePort();
    const result = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      burnEmptyPosition: true,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(result.ok).toBe(true);
    expect(state.sent.map((tx) => selectorOf(tx.data))).toEqual([BURN_SELECTOR]);
  });

  it("stops at the first failing close step and reports it", async () => {
    const { port, state } = createFakePort({
      position: { ...EMPTY_POSITION, liquidity: 1_000n },
      revertingSelectors: [COLLECT_SELECTOR],
    });
    const result = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.stage).toBe("collect");
      expect(result.txHashes).toHaveLength(1);
    }
    expect(state.sent.map((tx) => selectorOf(tx.data))).toEqual([DECREASE_SELECTOR]);
  });

  it("refuses an invalid recipient and a cross-chain exit", async () => {
    const { port } = createFakePort();
    const invalid = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: "0xnot-an-address",
      nativePriceUsd: NATIVE_PRICE_USD,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.stage).toBe("input");

    const wrongChain = createFakePort({ chainId: EVM_LIVE_SETTLEMENT_TOKENS.bsc.chainId });
    const guard = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      port: wrongChain.port,
      nonceManager: nonceManagerFor(wrongChain.port),
    });
    expect(guard.ok).toBe(false);
    if (!guard.ok) expect(guard.stage).toBe("guard");
    expect(wrongChain.state.sent).toEqual([]);
  });

  it("refuses a tokenId that does not exist instead of no-op'ing on zeroed state", async () => {
    const { port, state } = createFakePort({ ownerOfReverts: true });
    const result = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("reads");
    expect(result.reason).toContain("does not exist");
    expect(state.sent).toEqual([]);
  });

  it("refuses to close a position the configured signer does not own", async () => {
    const { port, state } = createFakePort({ positionOwner: OTHER_OWNER });
    const result = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      port,
      nonceManager: nonceManagerFor(port),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.stage).toBe("guard");
    expect(result.reason).toContain("not the configured signer");
    expect(state.sent).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Exported public surface
// ---------------------------------------------------------------------------

describe("exported surface types", () => {
  it("names the dry-run plan, gas and failure surface", async () => {
    const { port } = createFakePort();
    const result = await dryRunMicroCanaryOpen({ ...BASE_DRY_RUN, port });
    if (!result.ok) throw new Error("expected a successful dry-run");
    const success: EvmMicroCanaryDryRunSuccess = result;
    const plan: EvmMicroCanaryApprovalPlanView = success.approvalPlan;
    const step: EvmMicroCanaryApproveStepView | undefined = plan.steps[0];
    const gas: EvmMicroCanaryGasView = success.gas;
    const pool: EvmMicroCanaryPoolView = success.pool;
    const settlement: EvmMicroCanarySettlementView = success.settlementToken;
    expect(step?.kind).toBe("exact-approve");
    expect(gas.mintSimulationDeferred).toBe(true);
    expect(pool.fee).toBe(500);
    expect(settlement.symbol).toBe("USDC");

    const failing = await dryRunMicroCanaryOpen({
      ...BASE_DRY_RUN,
      port: createFakePort({ quoteBalanceAtomic: 1n }).port,
    });
    if (failing.ok) throw new Error("expected a failed dry-run");
    const failure: EvmMicroCanaryFailure = failing;
    const stage: EvmMicroCanaryStage = failure.stage;
    const planStage: EvmMicroCanaryPlanStage = "funding";
    const executionStage: EvmMicroCanaryExecutionStage = "mint";
    expect(stage).toBe(planStage);
    expect(executionStage).toBe("mint");
    expect(failure.txHashes).toEqual([]);
  });

  it("names the open and close success surface", async () => {
    const { port } = createFakePort();
    const opened = await openMicroCanaryPosition(baseOpenInput(port));
    if (!opened.ok) throw new Error("expected a successful open");
    const openSuccess: EvmMicroCanaryOpenSuccess = opened;
    const outcome: EvmMicroCanaryApprovalOutcome | undefined = openSuccess.approvalOutcomes[0];
    expect(outcome?.kind).toBe("exact-approve");

    const { port: closePort } = createFakePort({
      position: { ...EMPTY_POSITION, liquidity: 1_000n },
    });
    const closed = await closeMicroCanaryPosition({
      chain: "base",
      tokenId: TOKEN_ID,
      recipientAddress: OWNER,
      nativePriceUsd: NATIVE_PRICE_USD,
      port: closePort,
      nonceManager: nonceManagerFor(closePort),
    });
    if (!closed.ok) throw new Error("expected a successful close");
    const closeSuccess: EvmMicroCanaryCloseSuccess = closed;
    const action: EvmMicroCanaryCloseAction | undefined = closeSuccess.actions[0];
    expect(action?.kind).toBe("decrease");
  });

  it("keeps the replacement views assignable", () => {
    const call: EvmReplacementTransactionView = {
      input: CALLDATA,
      to: "0x00000000000000000000000000000000000000aa",
      value: 0n,
    };
    expect(
      replacementRejection({ reason: "repriced", replacedTransaction: call, transaction: call }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Exact TickMath amounts
// ---------------------------------------------------------------------------

describe("evm-clmm-math", () => {
  it("matches the canonical sqrt ratio at the tick bounds and at zero", () => {
    expect(evmSqrtRatioAtTick(0)?.toString()).toBe("79228162514264337593543950336");
    expect(evmSqrtRatioAtTick(-887_272)?.toString()).toBe("4295128739");
    expect(evmSqrtRatioAtTick(887_272)?.toString()).toBe(
      "1461446703485210103287273052203988822378723970342",
    );
    expect(evmSqrtRatioAtTick(887_273)).toBeNull();
    expect(evmSqrtRatioAtTick(0.5)).toBeNull();
    const negative = evmSqrtRatioAtTick(-1);
    const zero = evmSqrtRatioAtTick(0);
    const positive = evmSqrtRatioAtTick(1);
    if (negative === null || zero === null || positive === null) throw new Error("tick math");
    expect(negative).toBeLessThan(zero);
    expect(zero).toBeLessThan(positive);
  });

  it("uses the exact liquidity-derived minimum, not the desired amount", () => {
    // At this narrow high-price band the desired 999 atomic token1 buys
    // liquidity whose exact consumption is 998 — an `amountMin = 999` mint
    // would revert on the one-wei rounding.
    const minimums = evmSingleSidedQuoteMinimums({
      tickLower: 200_001,
      tickUpper: 200_003,
      quoteIsToken0: false,
      quoteAmountAtomic: 999n,
    });
    expect(minimums).toEqual({ amount0Min: 0n, amount1Min: 998n });
  });

  it("keeps the exact minimum within the desired amount for both quote sides", () => {
    const bands: ReadonlyArray<readonly [number, number]> = [
      [77_190, 79_970],
      [200_101, 202_877],
      [-10, 10],
      [0, 3],
    ];
    for (const [tickLower, tickUpper] of bands) {
      for (const quoteIsToken0 of [true, false]) {
        const sqrtLower = evmSqrtRatioAtTick(tickLower);
        const sqrtUpper = evmSqrtRatioAtTick(tickUpper);
        if (sqrtLower === null || sqrtUpper === null) throw new Error("tick math");
        const amount = 1_000_000n;
        const minimums = evmSingleSidedQuoteMinimums({
          tickLower,
          tickUpper,
          quoteIsToken0,
          quoteAmountAtomic: amount,
        });
        if (minimums === null) {
          throw new Error(
            `expected minimums for band ${tickLower}..${tickUpper} quoteIsToken0=${quoteIsToken0}`,
          );
        }
        if (quoteIsToken0) {
          expect(minimums.amount1Min).toBe(0n);
          expect(minimums.amount0Min).toBeGreaterThan(0n);
          expect(minimums.amount0Min).toBeLessThanOrEqual(amount);
          const liquidity = evmLiquidityForAmount0(amount, sqrtLower, sqrtUpper);
          expect(evmAmount0Delta(sqrtLower, sqrtUpper, liquidity, true)).toBe(minimums.amount0Min);
        } else {
          expect(minimums.amount0Min).toBe(0n);
          expect(minimums.amount1Min).toBeGreaterThan(0n);
          expect(minimums.amount1Min).toBeLessThanOrEqual(amount);
          const liquidity = evmLiquidityForAmount1(amount, sqrtLower, sqrtUpper);
          expect(evmAmount1Delta(sqrtLower, sqrtUpper, liquidity, true)).toBe(minimums.amount1Min);
        }
      }
    }
  });

  it("fails closed on an invalid band or a zero-liquidity amount", () => {
    expect(
      evmSingleSidedQuoteMinimums({
        tickLower: 10,
        tickUpper: 10,
        quoteIsToken0: false,
        quoteAmountAtomic: 1n,
      }),
    ).toBeNull();
    expect(
      evmSingleSidedQuoteMinimums({
        tickLower: 1,
        tickUpper: 2,
        quoteIsToken0: false,
        quoteAmountAtomic: 0n,
      }),
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Transaction replacement policy
// ---------------------------------------------------------------------------

describe("replacementRejection", () => {
  it("accepts a repriced re-send and refuses a cancel or a different call", () => {
    const same = {
      input: "0xdeadbeef",
      to: "0x00000000000000000000000000000000000000aa",
      value: 0n,
    };
    expect(
      replacementRejection({ reason: "repriced", replacedTransaction: same, transaction: same }),
    ).toBeNull();
    expect(
      replacementRejection({
        reason: "cancelled",
        replacedTransaction: same,
        transaction: { input: "0x", to: same.to, value: 0n },
      }),
    ).toContain("cancellation");
    expect(
      replacementRejection({
        reason: "replaced",
        replacedTransaction: same,
        transaction: { input: "0xfeedface", to: same.to, value: 0n },
      }),
    ).toContain("different call");
  });

  it("refuses a same-calldata replacement sent to a different recipient or value", () => {
    const same = {
      input: "0xdeadbeef",
      to: "0x00000000000000000000000000000000000000aa",
      value: 0n,
    };
    expect(
      replacementRejection({
        reason: "replaced",
        replacedTransaction: same,
        transaction: { ...same, to: "0x00000000000000000000000000000000000000bb" },
      }),
    ).toContain("different call");
    expect(
      replacementRejection({
        reason: "replaced",
        replacedTransaction: same,
        transaction: { ...same, value: 1n },
      }),
    ).toContain("different call");
    expect(
      replacementRejection({
        reason: "replaced",
        replacedTransaction: same,
        transaction: { ...same, to: null },
      }),
    ).toContain("different call");
  });
});

// ---------------------------------------------------------------------------
// viem receipt waiter: replacement + OP-stack L1 fee (E2E over JSON-RPC)
// ---------------------------------------------------------------------------

interface ReplacementFixture {
  /** Calldata the replacement was mined with. */
  readonly replacementInput: Hex;
  readonly replacementTo: Address;
  readonly replacementValue: bigint;
  readonly replacementGasPrice: bigint;
}

function rpcTransaction(
  input: Hex,
  hash: Hex,
  mined: boolean,
  to: Address,
  value: bigint,
  gasPrice: bigint,
) {
  return {
    blockHash: mined ? BLOCK_HASH : null,
    blockNumber: mined ? "0x1" : null,
    from: OWNER,
    gas: "0xea60",
    gasPrice: `0x${gasPrice.toString(16)}`,
    hash,
    input,
    nonce: "0x0",
    to,
    transactionIndex: mined ? "0x0" : null,
    value: `0x${value.toString(16)}`,
    type: "0x0",
    v: "0x1b",
    r: "0x1",
    s: "0x1",
  };
}

function createReplacementRpcServer(fixture: ReplacementFixture): FakeRpcServer {
  const methods: string[] = [];
  const replacementTx = rpcTransaction(
    fixture.replacementInput,
    REPLACEMENT_TX_HASH,
    true,
    fixture.replacementTo,
    fixture.replacementValue,
    fixture.replacementGasPrice,
  );
  const pendingOriginal = rpcTransaction(
    CALLDATA,
    ORIGINAL_TX_HASH,
    false,
    BASE_NPM,
    0n,
    GAS_PRICE_WEI,
  );
  const receipt = {
    transactionHash: REPLACEMENT_TX_HASH,
    transactionIndex: "0x0",
    blockHash: BLOCK_HASH,
    blockNumber: "0x1",
    from: OWNER,
    to: BASE_NPM,
    cumulativeGasUsed: "0xea60",
    gasUsed: "0xea60",
    contractAddress: null,
    logs: [],
    logsBloom: EMPTY_BLOOM,
    status: "0x1",
    type: "0x0",
    effectiveGasPrice: `0x${GAS_PRICE_WEI.toString(16)}`,
    // OP-stack L1 data fee: 4e13 wei on top of 6e13 wei of L2 gas.
    l1Fee: "0x" + 40_000_000_000_000n.toString(16),
  };
  const block = {
    number: "0x1",
    hash: BLOCK_HASH,
    parentHash: `0x${"44".repeat(32)}`,
    nonce: "0x0000000000000000",
    sha3Uncles: `0x${"55".repeat(32)}`,
    logsBloom: EMPTY_BLOOM,
    transactionsRoot: `0x${"66".repeat(32)}`,
    stateRoot: `0x${"77".repeat(32)}`,
    receiptsRoot: `0x${"88".repeat(32)}`,
    miner: OWNER,
    difficulty: "0x0",
    totalDifficulty: "0x0",
    extraData: "0x",
    size: "0x1000",
    gasLimit: "0x1c9c380",
    gasUsed: "0xea60",
    timestamp: "0x1",
    baseFeePerGas: `0x${GAS_PRICE_WEI.toString(16)}`,
    transactions: [replacementTx],
    uncles: [],
  };
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = parseRpcBody(await request.text());
      if (body === null) return new Response("bad request", { status: 400 });
      methods.push(body.method);
      let handled = true;
      let result: JsonValue = null;
      if (body.method === "eth_getTransactionReceipt") {
        result = body.params[0] === REPLACEMENT_TX_HASH ? receipt : null;
      } else if (body.method === "eth_getTransactionByHash") {
        result = body.params[0] === ORIGINAL_TX_HASH ? pendingOriginal : null;
      } else if (body.method === "eth_blockNumber") {
        result = "0x1";
      } else if (body.method === "eth_getBlockByNumber") {
        result = block;
      } else {
        handled = false;
      }
      const payload = handled
        ? { jsonrpc: "2.0", id: body.id, result }
        : { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unsupported" } };
      return new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, methods, stop: () => server.stop(true) };
}

describe("viem receipt waiter (E2E)", () => {
  const hint: EvmReceiptReplacementHint = {
    from: OWNER,
    nonce: 0,
    to: BASE_NPM,
    input: CALLDATA,
    valueWei: 0n,
  };

  it("books a repriced replacement (same call) and its Base L1 data fee", async () => {
    const server = createReplacementRpcServer({
      replacementInput: CALLDATA,
      replacementTo: BASE_NPM,
      replacementValue: 0n,
      replacementGasPrice: 2n * GAS_PRICE_WEI,
    });
    try {
      const port = createViemEvmExecutionPort({
        chain: "base",
        rpcUrl: server.url,
        senderAddress: OWNER,
      });
      const receipt = await port.waitForReceipt(ORIGINAL_TX_HASH, hint);
      // The hash that actually mined is reported, not the replaced one.
      expect(receipt.transactionHash).toBe(REPLACEMENT_TX_HASH);
      expect(receipt.status).toBe("success");
      expect(receipt.l1FeeWei).toBe(40_000_000_000_000n);
      expect(server.methods).toContain("eth_getBlockByNumber");
    } finally {
      server.stop();
    }
  }, 20_000);

  it("refuses a cancellation that consumed the nonce without executing the call", async () => {
    const server = createReplacementRpcServer({
      replacementInput: "0x",
      replacementTo: OWNER,
      replacementValue: 0n,
      replacementGasPrice: 2n * GAS_PRICE_WEI,
    });
    try {
      const port = createViemEvmExecutionPort({
        chain: "base",
        rpcUrl: server.url,
        senderAddress: OWNER,
      });
      let rejected: unknown;
      try {
        await port.waitForReceipt(ORIGINAL_TX_HASH, hint);
      } catch (cause) {
        rejected = cause;
      }
      expect(rejected).toBeInstanceOf(EvmReplacementRejectedError);
      if (!(rejected instanceof EvmReplacementRejectedError)) {
        throw new Error("expected a replacement rejection");
      }
      expect(rejected.reason).toContain("cancellation");
      expect(rejected.receipt.transactionHash).toBe(REPLACEMENT_TX_HASH);
      expect(rejected.receipt.status).toBe("success");
      expect(rejected.receipt.gasUsed).toBeGreaterThan(0n);
    } finally {
      server.stop();
    }
  }, 20_000);
});

// ---------------------------------------------------------------------------
// CLI E2E: loopback JSON-RPC server
// ---------------------------------------------------------------------------

interface FakeRpcServer {
  readonly url: string;
  readonly methods: string[];
  stop(): void;
}

interface RpcBody {
  readonly id: JsonValue;
  readonly method: string;
  readonly params: ReadonlyArray<JsonValue>;
}

interface RpcCall {
  readonly to: string;
  readonly data: string;
}

function parseRpcBody(text: string): RpcBody | null {
  let parsed: JsonValue;
  try {
    // SAFETY: JSON.parse yields exactly JSON primitives/arrays/objects — JsonValue.
    parsed = JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
  if (!isJsonObject(parsed)) return null;
  if (!("method" in parsed) || !("id" in parsed)) return null;
  const method = parsed.method;
  if (!isStringValue(method)) return null;
  const params = "params" in parsed && Array.isArray(parsed.params) ? parsed.params : [];
  return { id: parsed.id, method, params };
}

function parseRpcCall(params: ReadonlyArray<JsonValue>): RpcCall | null {
  const first = params[0];
  if (first === undefined || !isJsonObject(first)) return null;
  if (!("to" in first) || !("data" in first)) return null;
  const to = first.to;
  const data = first.data;
  if (!isStringValue(to) || !isStringValue(data)) return null;
  return { to, data };
}

function uint256Result(value: bigint): string {
  return encodeAbiParameters([{ type: "uint256" }], [value]);
}

function addressResult(value: Address): string {
  return encodeAbiParameters([{ type: "address" }], [value]);
}

function poolMetaResult(selector: string): string | null {
  switch (selector) {
    case "0x1698ee82":
      // CLMM factory getPool(token0, token1, fee)
      return addressResult(POOL);
    case "0x0dfe1681":
      return addressResult(WETH);
    case "0xd21220a7":
      return addressResult(BASE_USDC);
    case "0xddca3f43":
      return encodeAbiParameters([{ type: "uint24" }], [500]);
    case "0xd0c93a7c":
      return encodeAbiParameters([{ type: "int24" }], [10]);
    case "0x3850c7bd":
      return encodeAbiParameters(
        [
          { type: "uint160" },
          { type: "int24" },
          { type: "uint16" },
          { type: "uint16" },
          { type: "uint16" },
          { type: "uint32" },
          { type: "bool" },
        ],
        [1n << 96n, 80_073, 0, 1, 1, 1, true],
      );
    default:
      return null;
  }
}

function tokenCallResult(selector: string, allowanceAtomic: bigint): string | null {
  switch (selector) {
    case "0xdd62ed3e":
      return uint256Result(allowanceAtomic);
    case "0x70a08231":
      return uint256Result(50_000_000n);
    case APPROVE_SELECTOR:
      return encodeAbiParameters([{ type: "bool" }], [true]);
    case MINT_SELECTOR:
      return encodeAbiParameters(
        [{ type: "uint256" }, { type: "uint128" }, { type: "uint256" }, { type: "uint256" }],
        [1n, 1n, 0n, 0n],
      );
    default:
      return null;
  }
}

function ethCallResult(params: ReadonlyArray<JsonValue>, allowanceAtomic: bigint): string | null {
  const call = parseRpcCall(params);
  if (call === null) return null;
  const selector = selectorOf(call.data);
  return poolMetaResult(selector) ?? tokenCallResult(selector, allowanceAtomic);
}

function createFakeRpcServer(allowanceAtomic: bigint): FakeRpcServer {
  const methods: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const body = parseRpcBody(await request.text());
      if (body === null) return new Response("bad request", { status: 400 });
      methods.push(body.method);
      let result: string | null = null;
      if (body.method === "eth_chainId") result = "0x2105";
      if (body.method === "eth_gasPrice") result = "0x3b9aca00";
      if (body.method === "eth_getBalance") result = "0xde0b6b3a7640000";
      if (body.method === "eth_getTransactionCount") result = "0x0";
      if (body.method === "eth_estimateGas") result = "0xea60";
      if (body.method === "eth_call") result = ethCallResult(body.params, allowanceAtomic);
      const payload =
        result === null
          ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unsupported" } }
          : { jsonrpc: "2.0", id: body.id, result };
      return new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, methods, stop: () => server.stop(true) };
}

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

function isolatedCliEnv(configDir: string, extra: Record<string, string>) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of [
    "PRISM_CONFIG_DIR",
    "PRISM_CALLER_CWD",
    "WALLET_PRIVATE_KEY",
    "EVM_PRIVATE_KEY",
    "BASE_RPC_URL",
    "BSC_RPC_URL",
    "HOME",
  ]) {
    delete env[key];
  }
  env.PRISM_CONFIG_DIR = configDir;
  env.HOME = configDir;
  for (const [key, value] of Object.entries(extra)) env[key] = value;
  return env;
}

/**
 * Async spawn on purpose: the fake JSON-RPC server lives in THIS process, so a
 * blocking `spawnSync` would deadlock the event loop the server needs to answer
 * the CLI's RPC calls.
 */
async function runCli(
  args: ReadonlyArray<string>,
  env: Record<string, string>,
): Promise<CliResult> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode: exitCode, stdout, stderr };
}

describe("prism evm CLI (E2E)", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-evm-cli-"));
    process.env.PRISM_CONFIG_DIR = dir;
  });

  afterEach(() => {
    delete process.env.PRISM_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("emits a JSON error envelope with a null key source when no EVM wallet exists", async () => {
    const result = await runCli(["evm", "status", "--json"], isolatedCliEnv(dir, {}));
    expect(result.exitCode).toBe(1);
    expect(result.stdout).not.toContain("Error:");
    const payload: JsonValue = JSON.parse(result.stdout);
    if (!isJsonObject(payload)) throw new Error("bad json");
    expect(payload["ok"]).toBe(false);
    const error = payload["error"];
    const wallet = payload["wallet"];
    if (error === undefined || !isJsonObject(error)) throw new Error("bad error");
    if (wallet === undefined || !isJsonObject(wallet)) throw new Error("bad wallet");
    expect(error["code"]).toBe("wallet_missing");
    expect(isStringValue(error["message"])).toBe(true);
    // Never invent a keystore source for a wallet that does not exist.
    expect(wallet["source"]).toBeNull();
    expect(wallet["signerReady"]).toBe(false);
  });

  it("emits JSON error envelopes for every dry-run pre-flight rejection", async () => {
    generateEvmWalletFile();
    const cases: ReadonlyArray<{
      readonly args: ReadonlyArray<string>;
      readonly code: string;
    }> = [
      { args: ["--chain", "nope", "--pool", POOL], code: "invalid_chain" },
      { args: ["--chain", "base"], code: "invalid_pool" },
      { args: ["--chain", "base", "--pool", POOL, "--size", "abc"], code: "invalid_option" },
      {
        args: ["--chain", "base", "--pool", POOL, "--max-gas-usd", "0.$5"],
        code: "invalid_option",
      },
    ];
    for (const testCase of cases) {
      const result = await runCli(
        ["evm", "dry-run", ...testCase.args, "--json"],
        isolatedCliEnv(dir, {}),
      );
      expect(result.exitCode).toBe(1);
      // The whole point: `--json` never falls back to a bare text error.
      expect(result.stdout).not.toContain("Error:");
      const payload: JsonValue = JSON.parse(result.stdout);
      if (!isJsonObject(payload)) throw new Error("bad json");
      expect(payload["ok"]).toBe(false);
      const error = payload["error"];
      if (error === undefined || !isJsonObject(error)) throw new Error("bad error");
      expect(error["code"]).toBe(testCase.code);
      expect(isStringValue(error["message"])).toBe(true);
      expect(payload["sizeUsd"]).toBeUndefined();
    }
  }, 30_000);

  it("names the malformed flag and raw value instead of applying the default", async () => {
    generateEvmWalletFile();
    const result = await runCli(
      ["evm", "dry-run", "--chain", "base", "--pool", POOL, "--size", "abc", "--json"],
      isolatedCliEnv(dir, {}),
    );
    expect(result.exitCode).toBe(1);
    const payload: JsonValue = JSON.parse(result.stdout);
    if (!isJsonObject(payload)) throw new Error("bad json");
    const error = payload["error"];
    if (error === undefined || !isJsonObject(error)) throw new Error("bad error");
    const message = error["message"];
    if (!isStringValue(message)) throw new Error("bad message");
    expect(message).toContain("--size");
    expect(message).toContain('"abc"');
  });

  it("keeps the human stderr message when --json is absent", async () => {
    generateEvmWalletFile();
    const result = await runCli(
      ["evm", "dry-run", "--chain", "nope", "--pool", POOL],
      isolatedCliEnv(dir, {}),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("Error:");
    expect(result.stdout).toBe("");
  });

  it("reports wallet, caps and RPC funding readiness without leaking the URL", async () => {
    const generated = generateEvmWalletFile();
    const server = createFakeRpcServer(50_000_000n);
    try {
      const result = await runCli(
        ["evm", "status", "--chain", "base", "--json"],
        isolatedCliEnv(dir, { BASE_RPC_URL: server.url }),
      );
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("127.0.0.1");
      const payload: JsonValue = JSON.parse(result.stdout);
      if (!isJsonObject(payload)) throw new Error("bad payload");
      const wallet = payload["wallet"];
      const chains = payload["chains"];
      if (wallet === undefined || !isJsonObject(wallet)) throw new Error("bad wallet");
      if (!Array.isArray(chains)) throw new Error("bad chains");
      expect(wallet["address"]).toBe(generated.address);
      expect(wallet["signerReady"]).toBe(true);
      expect(payload["caps"]).toEqual({
        maxEntryUsd: 20,
        maxOpenPositions: 1,
        defaultMaxGasUsd: 0.5,
      });
      const base = chains[0];
      if (base === undefined || !isJsonObject(base)) throw new Error("bad base");
      expect(base["chain"]).toBe("base");
      expect(base["funding"]).toEqual({ ready: true });
      expect(base["nextNonce"]).toBe(0);
      expect(base["settlement"]).toMatchObject({ symbol: "USDC", atomic: "50000000" });
      expect(server.methods).toContain("eth_getBalance");
    } finally {
      server.stop();
    }
  });

  it("dry-runs a real plan over JSON-RPC without ever broadcasting", async () => {
    generateEvmWalletFile();
    const server = createFakeRpcServer(0n);
    try {
      const result = await runCli(
        [
          "evm",
          "dry-run",
          "--chain",
          "base",
          "--pool",
          POOL,
          "--native-price-usd",
          "3000",
          "--json",
        ],
        isolatedCliEnv(dir, { BASE_RPC_URL: server.url }),
      );
      expect(result.stderr).toBe("");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).not.toContain("127.0.0.1");
      const payload: JsonValue = JSON.parse(result.stdout);
      if (!isJsonObject(payload)) throw new Error("bad payload");
      expect(payload["ok"]).toBe(true);
      expect(payload["quoteIsToken0"]).toBe(false);
      expect(payload["approvalPlan"]).toMatchObject({
        zeroResetRequired: false,
        steps: [{ kind: "exact-approve", amountAtomic: "20000000" }],
      });
      expect(payload["gas"]).toMatchObject({ mintSimulationDeferred: true, totalUsd: null });
      expect(payload["gasCapEvaluated"]).toBe(false);
      expect(server.methods).toContain("eth_estimateGas");
      expect(server.methods).not.toContain("eth_sendRawTransaction");
      expect(server.methods).not.toContain("eth_getTransactionCount");
      fs.mkdirSync(path.dirname(ARTIFACT), { recursive: true });
      fs.writeFileSync(ARTIFACT, result.stdout, "utf8");
      const artifact: JsonValue = JSON.parse(fs.readFileSync(ARTIFACT, "utf8"));
      if (!isJsonObject(artifact)) throw new Error("bad artifact");
      expect(artifact["ticks"]).toEqual({ tickLower: 77_190, tickUpper: 79_970 });
    } finally {
      server.stop();
    }
  });

  it("simulates the mint when allowance already covers and enforces the gas cap", async () => {
    generateEvmWalletFile();
    const server = createFakeRpcServer(50_000_000n);
    try {
      const covered = await runCli(
        [
          "evm",
          "dry-run",
          "--chain",
          "base",
          "--pool",
          POOL,
          "--native-price-usd",
          "3000",
          "--json",
        ],
        isolatedCliEnv(dir, { BASE_RPC_URL: server.url }),
      );
      expect(covered.exitCode).toBe(0);
      const payload: JsonValue = JSON.parse(covered.stdout);
      if (!isJsonObject(payload)) throw new Error("bad payload");
      expect(payload["approvalPlan"]).toMatchObject({ steps: [] });
      expect(payload["gas"]).toMatchObject({ mintSimulationDeferred: false });
      expect(payload["gasCapEvaluated"]).toBe(true);

      const capped = await runCli(
        [
          "evm",
          "dry-run",
          "--chain",
          "base",
          "--pool",
          POOL,
          "--native-price-usd",
          "3000",
          "--max-gas-usd",
          "0.05",
          "--json",
        ],
        isolatedCliEnv(dir, { BASE_RPC_URL: server.url }),
      );
      expect(capped.exitCode).toBe(1);
      const rejected: JsonValue = JSON.parse(capped.stdout);
      if (!isJsonObject(rejected)) throw new Error("bad rejected");
      expect(rejected["ok"]).toBe(false);
      expect(rejected["stage"]).toBe("guard");
      // The shared failure envelope is machine-readable on stdout too.
      expect(rejected["submitted"]).toBe(false);
      expect(rejected["attemptedNonce"]).toBeNull();
      expect(server.methods).not.toContain("eth_sendRawTransaction");
    } finally {
      server.stop();
    }
  });

  it("requires --pool and a configured RPC for dry-run", async () => {
    generateEvmWalletFile();
    const missingPool = await runCli(
      ["evm", "dry-run", "--chain", "base"],
      isolatedCliEnv(dir, {}),
    );
    expect(missingPool.exitCode).not.toBe(0);
    const missingRpc = await runCli(
      ["evm", "dry-run", "--chain", "base", "--pool", POOL],
      isolatedCliEnv(dir, {}),
    );
    expect(missingRpc.exitCode).toBe(1);
    expect(missingRpc.stderr).toContain("BASE_RPC_URL is not configured");
  });

  it("emits the JSON usage envelope when a commander option argument is missing", async () => {
    generateEvmWalletFile();
    const result = await runCli(
      ["evm", "dry-run", "--json", "--chain", "base", "--pool", POOL, "--size"],
      isolatedCliEnv(dir, {}),
    );
    expect(result.exitCode).toBe(1);
    const payload: JsonValue = JSON.parse(result.stdout);
    if (!isJsonObject(payload)) throw new Error("bad json");
    expect(payload["ok"]).toBe(false);
    const error = payload["error"];
    if (error === undefined || !isJsonObject(error)) throw new Error("bad error envelope");
    expect(error["code"]).toBe("usage_error");
  });

  it("uses EVM_PRIVATE_KEY when no keystore exists and never echoes it", async () => {
    const envKey = generatePrivateKey();
    const envAccount = privateKeyToAccount(envKey);
    const result = await runCli(
      ["evm", "status", "--chain", "base", "--json"],
      isolatedCliEnv(dir, { EVM_PRIVATE_KEY: envKey }),
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain(envKey);
    const payload: JsonValue = JSON.parse(result.stdout);
    if (!isJsonObject(payload)) throw new Error("bad json");
    expect(payload["wallet"]).toMatchObject({
      address: envAccount.address,
      source: "env",
      signerReady: true,
    });
  });
});
