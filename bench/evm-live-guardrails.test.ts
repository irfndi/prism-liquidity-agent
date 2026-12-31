/**
 * Pure EVM live micro-canary guardrails
 * (`engine/venues/evm-live-guardrails.ts`).
 *
 * Scenarios pinned:
 *  - ENTER hard caps: $20 / 1 open position absolute ceilings, fail-closed
 *    config and sizes, canonical Base USDC / BSC USDT settlement addresses,
 *    unknown/NaN gas and closed reason codes;
 *  - EXIT sovereignty: a close is approved while the entry lane is disabled,
 *    oversized and out of slots;
 *  - exact ERC-20 approvals: no-op when covered, one exact step on Base,
 *    reset-zero then exact on BSC USDT, unlimited/negative/invalid refused;
 *  - ABI calldata matches `approve(address,uint256)` without `viem`;
 *  - sequential nonce manager: concurrent callers get unique consecutive
 *    nonces, `submitted: false` does not advance, thrown/ambiguous broadcasts
 *    invalidate, invalid pending reads reject and recover;
 *  - guarded execution order: chain check -> `eth_call` -> gas -> cap ->
 *    nonce -> send; a pre-flight revert or gas-cap rejection consumes no
 *    nonce; EXIT gets a wider gas sanity ceiling;
 *  - live-vs-paper shadow drift: honest nulls, incomplete flag, signed deltas,
 *    strict tolerance alerts, and an `EvmClmmLadderMetrics` mapping.
 */
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { evaluateEvmClmmLadderPaper } from "../engine/venues/evm-clmm-paper-eval.js";
import {
  EVM_LIVE_DEFAULT_MAX_GAS_USD,
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
  EVM_LIVE_SETTLEMENT_TOKENS,
  EVM_LIVE_SHADOW_DEFAULT_TOLERANCE,
  EVM_MAX_UINT256,
  compareEvmLiveVsPaperShadow,
  createSequentialNonceManager,
  encodeErc20ApproveCalldata,
  executeGuardedEvmTransaction,
  planErc20ExactApprove,
  validateEvmLiveEntryGuard,
  validateEvmLiveExitGuard,
  type EvmErc20ApprovePlan,
  type EvmErc20ApproveStep,
  type EvmGuardedTransactionFailureStage,
  type EvmGuardedTransactionInput,
  type EvmLiveEntryGuardInput,
  type EvmLiveEntryGuardRejectionReason,
  type EvmLiveEntryGuardResult,
  type EvmNonceTaskOutcome,
  type EvmPendingNoncePort,
  type EvmSequentialNonceManager,
  type EvmSimulationResult,
  type EvmTradeSnapshot,
  type EvmTransactionRequest,
  type EvmTransactionWithFees,
  type EvmTxExecutionPort,
} from "../engine/venues/evm-live-guardrails.js";

const BASE = EVM_LIVE_SETTLEMENT_TOKENS.base;
const BSC = EVM_LIVE_SETTLEMENT_TOKENS.bsc;
const OWNER = "0x2222222222222222222222222222222222222222";
const SPENDER = "0x1111111111111111111111111111111111111111";
const TARGET = "0x00000000000000000000000000000000000000bb";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function entryInput(overrides: Partial<EvmLiveEntryGuardInput> = {}): EvmLiveEntryGuardInput {
  return {
    chain: "base",
    observedChainId: BASE.chainId,
    enabled: true,
    sizeUsd: 10,
    openPositions: 0,
    settlementTokenAddress: BASE.address,
    estimatedGasUsd: 0.1,
    configMaxSizeUsd: 20,
    configMaxOpenPositions: 1,
    ...overrides,
  };
}

function expectEntryApproved(result: EvmLiveEntryGuardResult): void {
  if (!result.ok) {
    throw new Error(`expected entry approval, got ${result.reason}: ${result.detail}`);
  }
}

function expectApprovePlan(plan: EvmErc20ApprovePlan): void {
  if (!plan.ok) {
    throw new Error(`expected approve plan, got ${plan.reason}: ${plan.detail}`);
  }
}

function firstApproveStep(plan: EvmErc20ApprovePlan): EvmErc20ApproveStep | undefined {
  return plan.ok ? plan.steps[0] : undefined;
}

function submitted<T>(result: T): EvmNonceTaskOutcome<T> {
  return { submitted: true, result };
}

interface PortState {
  chainId: number;
  simulation: EvmSimulationResult;
  simulationFailure: Error | null;
  gasLimit: bigint;
  estimateFailure: Error | null;
  gasPriceWei: bigint;
  gasPriceFailure: Error | null;
  txHash: string;
  sendFailure: Error | null;
  sent: EvmTransactionWithFees | null;
}

interface PortFixture {
  readonly port: EvmTxExecutionPort;
  readonly calls: string[];
  readonly state: PortState;
}

function createPortFixture(overrides: Partial<PortState> = {}): PortFixture {
  const state: PortState = {
    chainId: BASE.chainId,
    simulation: { ok: true, returnData: "0x" },
    simulationFailure: null,
    gasLimit: 21_000n,
    estimateFailure: null,
    gasPriceWei: 1_000_000_000n,
    gasPriceFailure: null,
    txHash: "0xfeed",
    sendFailure: null,
    sent: null,
    ...overrides,
  };
  const calls: string[] = [];
  const port: EvmTxExecutionPort = {
    getChainId: async () => {
      calls.push("getChainId");
      return state.chainId;
    },
    ethCall: async (_tx) => {
      calls.push("ethCall");
      if (state.simulationFailure !== null) throw state.simulationFailure;
      return state.simulation;
    },
    estimateGas: async (_tx) => {
      calls.push("estimateGas");
      if (state.estimateFailure !== null) throw state.estimateFailure;
      return state.gasLimit;
    },
    getGasPriceWei: async () => {
      calls.push("getGasPrice");
      if (state.gasPriceFailure !== null) throw state.gasPriceFailure;
      return state.gasPriceWei;
    },
    sendTransaction: async (tx) => {
      calls.push("sendTransaction");
      state.sent = tx;
      if (state.sendFailure !== null) throw state.sendFailure;
      return { txHash: state.txHash };
    },
  };
  return { port, calls, state };
}

interface NonceState {
  pending: number;
  failure: Error | null;
}

interface NonceFixture {
  readonly port: EvmPendingNoncePort;
  readonly calls: string[];
  readonly state: NonceState;
}

function createNonceFixture(pending: number): NonceFixture {
  const state: NonceState = { pending, failure: null };
  const calls: string[] = [];
  const port: EvmPendingNoncePort = {
    getPendingTransactionCount: async (ownerAddress) => {
      calls.push(ownerAddress);
      if (state.failure !== null) throw state.failure;
      return state.pending;
    },
  };
  return { port, calls, state };
}

function createManager(
  nonce: NonceFixture,
  chainId: number = BASE.chainId,
): EvmSequentialNonceManager {
  return createSequentialNonceManager({ chainId, ownerAddress: OWNER, port: nonce.port });
}

function guardedInput(
  port: EvmTxExecutionPort,
  nonceManager: EvmSequentialNonceManager,
  overrides: Partial<EvmGuardedTransactionInput> = {},
): EvmGuardedTransactionInput {
  const tx: EvmTransactionRequest = {
    chainId: BASE.chainId,
    to: TARGET,
    data: "0x095ea7b3",
    valueWei: 0n,
  };
  return {
    expectedChainId: BASE.chainId,
    tx,
    nativePriceUsd: 3_000,
    maxGasUsd: 0.5,
    nonceManager,
    port,
    ...overrides,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("validateEvmLiveEntryGuard — hard micro-canary caps", () => {
  it("approves Base USDC at the $20 boundary and clamps wider configuration", () => {
    const result = validateEvmLiveEntryGuard(
      entryInput({
        sizeUsd: EVM_LIVE_HARD_MAX_SIZE_USD,
        configMaxSizeUsd: 100,
        configMaxOpenPositions: 5,
        estimatedGasUsd: EVM_LIVE_DEFAULT_MAX_GAS_USD,
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("expected approval");
    expect(result.chain).toBe("base");
    expect(result.chainId).toBe(8453);
    expect(result.settlementToken.address).toBe(BASE.address);
    expect(result.settlementToken.decimals).toBe(6);
    expect(result.effectiveMaxSizeUsd).toBe(EVM_LIVE_HARD_MAX_SIZE_USD);
    expect(result.effectiveMaxOpenPositions).toBe(EVM_LIVE_HARD_MAX_OPEN_POSITIONS);
    expect(result.maxGasUsd).toBe(EVM_LIVE_DEFAULT_MAX_GAS_USD);
  });

  it("approves BSC USDT with zero gas and a checksummed settlement address", () => {
    const checksummed = `0x${BSC.address.slice(2).toUpperCase()}`;
    const result = validateEvmLiveEntryGuard(
      entryInput({
        chain: "bsc",
        observedChainId: BSC.chainId,
        settlementTokenAddress: checksummed,
        sizeUsd: 20,
        estimatedGasUsd: 0,
      }),
    );
    expectEntryApproved(result);
    if (!result.ok) return;
    expect(result.chain).toBe("bsc");
    expect(result.chainId).toBe(56);
    expect(result.settlementToken.symbol).toBe("USDT");
    expect(result.settlementToken.requiresZeroResetApprove).toBe(true);
  });

  const rejections: ReadonlyArray<{
    readonly name: string;
    readonly input: EvmLiveEntryGuardInput;
    readonly reason: EvmLiveEntryGuardRejectionReason;
  }> = [
    {
      name: "unknown chain",
      input: entryInput({ chain: "ethereum" }),
      reason: "invalid-chain",
    },
    {
      name: "observed chain mismatch",
      input: entryInput({ observedChainId: 56 }),
      reason: "chain-id-mismatch",
    },
    {
      name: "non-finite observed chain",
      input: entryInput({ observedChainId: Number.NaN }),
      reason: "chain-id-mismatch",
    },
    {
      name: "guard disabled",
      input: entryInput({ enabled: false }),
      reason: "guard-disabled",
    },
    {
      name: "missing size config",
      input: entryInput({ configMaxSizeUsd: undefined }),
      reason: "invalid-config",
    },
    {
      name: "NaN size config",
      input: entryInput({ configMaxSizeUsd: Number.NaN }),
      reason: "invalid-config",
    },
    {
      name: "missing slot config",
      input: entryInput({ configMaxOpenPositions: undefined }),
      reason: "invalid-config",
    },
    {
      name: "fractional slot config",
      input: entryInput({ configMaxOpenPositions: 1.5 }),
      reason: "invalid-config",
    },
    {
      name: "zero size",
      input: entryInput({ sizeUsd: 0 }),
      reason: "invalid-size",
    },
    {
      name: "NaN size",
      input: entryInput({ sizeUsd: Number.NaN }),
      reason: "invalid-size",
    },
    {
      name: "infinite size",
      input: entryInput({ sizeUsd: Number.POSITIVE_INFINITY }),
      reason: "invalid-size",
    },
    {
      name: "size above the hard ceiling",
      input: entryInput({ sizeUsd: 20.01, configMaxSizeUsd: 100 }),
      reason: "size-exceeds-cap",
    },
    {
      name: "size above a tighter config cap",
      input: entryInput({ sizeUsd: 15, configMaxSizeUsd: 10 }),
      reason: "size-exceeds-cap",
    },
    {
      name: "negative open positions",
      input: entryInput({ openPositions: -1 }),
      reason: "invalid-open-positions",
    },
    {
      name: "fractional open positions",
      input: entryInput({ openPositions: 1.5 }),
      reason: "invalid-open-positions",
    },
    {
      name: "hard slot cap reached",
      input: entryInput({ openPositions: 1 }),
      reason: "slot-cap-reached",
    },
    {
      name: "zero configured slots",
      input: entryInput({ configMaxOpenPositions: 0 }),
      reason: "slot-cap-reached",
    },
    {
      name: "wrong settlement token",
      input: entryInput({ settlementTokenAddress: BSC.address }),
      reason: "settlement-token-mismatch",
    },
    {
      name: "zero settlement token",
      input: entryInput({ settlementTokenAddress: ZERO_ADDRESS }),
      reason: "settlement-token-mismatch",
    },
    {
      name: "missing gas estimate",
      input: entryInput({ estimatedGasUsd: null }),
      reason: "gas-unknown",
    },
    {
      name: "undefined gas estimate",
      input: entryInput({ estimatedGasUsd: undefined }),
      reason: "gas-unknown",
    },
    {
      name: "NaN gas estimate",
      input: entryInput({ estimatedGasUsd: Number.NaN }),
      reason: "gas-unknown",
    },
    {
      name: "negative gas estimate",
      input: entryInput({ estimatedGasUsd: -0.01 }),
      reason: "gas-unknown",
    },
    {
      name: "gas above the default cap",
      input: entryInput({ estimatedGasUsd: 0.51 }),
      reason: "gas-exceeds-cap",
    },
    {
      name: "zero gas cap",
      input: entryInput({ maxGasUsd: 0 }),
      reason: "gas-unknown",
    },
  ];

  for (const testCase of rejections) {
    it(`rejects ${testCase.name} with ${testCase.reason}`, () => {
      const result = validateEvmLiveEntryGuard(testCase.input);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe(testCase.reason);
      expect(result.detail.length).toBeGreaterThan(0);
    });
  }
});

describe("validateEvmLiveExitGuard — EXIT sovereignty", () => {
  it("approves a close while the entry lane is disabled, oversized and full", () => {
    const entry = validateEvmLiveEntryGuard(
      entryInput({ enabled: false, sizeUsd: 25, openPositions: 1 }),
    );
    expect(entry.ok).toBe(false);

    const exit = validateEvmLiveExitGuard({
      chain: "base",
      observedChainId: BASE.chainId,
      targetAddress: TARGET.toUpperCase().replace("0X", "0x"),
    });
    expect(exit.ok).toBe(true);
    if (!exit.ok) return;
    expect(exit.targetAddress).toBe(TARGET);
    expect(exit.chain).toBe("base");
  });

  it("rejects unknown chains, chain mismatches and zero or malformed targets", () => {
    const unknown = validateEvmLiveExitGuard({
      chain: "ethereum",
      observedChainId: 1,
      targetAddress: TARGET,
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toBe("invalid-chain");

    const mismatch = validateEvmLiveExitGuard({
      chain: "bsc",
      observedChainId: BASE.chainId,
      targetAddress: TARGET,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toBe("chain-id-mismatch");

    const zero = validateEvmLiveExitGuard({
      chain: "base",
      observedChainId: BASE.chainId,
      targetAddress: ZERO_ADDRESS,
    });
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.reason).toBe("invalid-target-address");

    const short = validateEvmLiveExitGuard({
      chain: "base",
      observedChainId: BASE.chainId,
      targetAddress: "0x1234",
    });
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.reason).toBe("invalid-target-address");
  });
});

describe("planErc20ExactApprove — exact finite approvals", () => {
  it("skips the transaction when the current allowance already covers the amount", () => {
    const plan = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 50_000_000n,
      requiredAmountAtomic: 20_000_000n,
      requiresZeroResetApprove: false,
    });
    expectApprovePlan(plan);
    if (!plan.ok) return;
    expect(plan.steps).toEqual([]);
  });

  it("plans one exact approve on standard Base USDC", () => {
    const required = 20_000_000n;
    const plan = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: required,
      requiresZeroResetApprove: BASE.requiresZeroResetApprove,
    });
    expectApprovePlan(plan);
    if (!plan.ok) return;
    expect(plan.steps).toHaveLength(1);
    const step = firstApproveStep(plan);
    if (step === undefined) throw new Error("expected one approve step");
    expect(step.kind).toBe("exact-approve");
    expect(step.amountAtomic).toBe(required);
    expect(step.tokenAddress).toBe(BASE.address);
    expect(step.spenderAddress).toBe(SPENDER);
  });

  it("plans reset-zero then exact for BSC USDT with a positive allowance", () => {
    const required = 20_000_000_000_000_000_000n;
    const plan = planErc20ExactApprove({
      tokenAddress: BSC.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 1n,
      requiredAmountAtomic: required,
      requiresZeroResetApprove: BSC.requiresZeroResetApprove,
    });
    expectApprovePlan(plan);
    if (!plan.ok) return;
    expect(plan.steps).toHaveLength(2);
    const [reset, exact] = plan.steps;
    if (reset === undefined || exact === undefined) throw new Error("expected two steps");
    expect(reset.kind).toBe("reset-zero");
    expect(reset.amountAtomic).toBe(0n);
    expect(exact.kind).toBe("exact-approve");
    expect(exact.amountAtomic).toBe(required);
  });

  it("skips the USDT reset when the current allowance is already zero", () => {
    const plan = planErc20ExactApprove({
      tokenAddress: BSC.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: 1_000n,
      requiresZeroResetApprove: true,
    });
    expectApprovePlan(plan);
    if (!plan.ok) return;
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.kind).toBe("exact-approve");
  });

  it("overwrites a partial allowance directly on standard tokens", () => {
    const plan = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 1n,
      requiredAmountAtomic: 1_000n,
      requiresZeroResetApprove: false,
    });
    expectApprovePlan(plan);
    if (!plan.ok) return;
    expect(plan.steps).toHaveLength(1);
    expect(plan.steps[0]?.kind).toBe("exact-approve");
  });

  it("accepts the uint256 maximum minus one and rejects the maximum itself", () => {
    const boundary = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: EVM_MAX_UINT256 - 1n,
      requiresZeroResetApprove: false,
    });
    expect(boundary.ok).toBe(true);

    const unlimited = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: EVM_MAX_UINT256,
      requiresZeroResetApprove: false,
    });
    expect(unlimited.ok).toBe(false);
    if (!unlimited.ok) expect(unlimited.reason).toBe("unlimited-approval");
  });

  it("rejects negative, zero, out-of-range and invalid-address inputs", () => {
    const negative = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: -1n,
      requiredAmountAtomic: 1n,
      requiresZeroResetApprove: false,
    });
    expect(negative.ok).toBe(false);
    if (!negative.ok) expect(negative.reason).toBe("negative-current-allowance");

    const outOfRange = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: EVM_MAX_UINT256 + 1n,
      requiredAmountAtomic: 1n,
      requiresZeroResetApprove: false,
    });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.reason).toBe("current-allowance-out-of-range");

    const zero = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: 0n,
      requiresZeroResetApprove: false,
    });
    expect(zero.ok).toBe(false);
    if (!zero.ok) expect(zero.reason).toBe("invalid-required-amount");

    const badToken = planErc20ExactApprove({
      tokenAddress: ZERO_ADDRESS,
      spenderAddress: SPENDER,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: 1n,
      requiresZeroResetApprove: false,
    });
    expect(badToken.ok).toBe(false);
    if (!badToken.ok) expect(badToken.reason).toBe("invalid-token-address");

    const badSpender = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: "0x1234",
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: 1n,
      requiresZeroResetApprove: false,
    });
    expect(badSpender.ok).toBe(false);
    if (!badSpender.ok) expect(badSpender.reason).toBe("invalid-spender-address");
  });

  it("encodes the exact approve calldata without viem", () => {
    const amount = 1_000_000n;
    const calldata = encodeErc20ApproveCalldata(SPENDER, amount);
    if (calldata === null) throw new Error("expected encoded calldata");
    const expected = `0x095ea7b3${"0".repeat(24)}${"1".repeat(40)}${amount
      .toString(16)
      .padStart(64, "0")}`;
    expect(calldata).toBe(expected);
    expect(calldata).toHaveLength(138);
    expect(calldata.slice(0, 10)).toBe("0x095ea7b3");
  });

  it("encodes the zero reset amount and refuses unlimited or invalid calldata", () => {
    const reset = encodeErc20ApproveCalldata(SPENDER, 0n);
    if (reset === null) throw new Error("expected reset calldata");
    expect(reset.endsWith("0".repeat(64))).toBe(true);

    expect(encodeErc20ApproveCalldata(SPENDER, EVM_MAX_UINT256)).toBeNull();
    expect(encodeErc20ApproveCalldata(SPENDER, -1n)).toBeNull();
    expect(encodeErc20ApproveCalldata("0x1234", 1n)).toBeNull();
    expect(encodeErc20ApproveCalldata(ZERO_ADDRESS, 1n)).toBeNull();
  });

  it("property: every planned final step carries the exact required amount", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: EVM_MAX_UINT256 - 2n }),
        fc.bigInt({ min: 0n, max: EVM_MAX_UINT256 - 2n }),
        fc.boolean(),
        async (required, current, requiresReset) => {
          const plan = planErc20ExactApprove({
            tokenAddress: BASE.address,
            spenderAddress: SPENDER,
            currentAllowanceAtomic: current,
            requiredAmountAtomic: required,
            requiresZeroResetApprove: requiresReset,
          });
          expect(plan.ok).toBe(true);
          if (!plan.ok) return;
          if (current >= required) {
            expect(plan.steps).toEqual([]);
            return;
          }
          const finalStep = plan.steps[plan.steps.length - 1];
          if (finalStep === undefined) throw new Error("expected an approve step");
          expect(finalStep.amountAtomic).toBe(required);
          expect(
            encodeErc20ApproveCalldata(finalStep.spenderAddress, finalStep.amountAtomic),
          ).not.toBeNull();
        },
      ),
      { numRuns: 30 },
    );
  });
});

describe("createSequentialNonceManager — serialized nonces", () => {
  it("serializes concurrent callers with unique consecutive nonces and one pending read", async () => {
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const seen: number[] = [];
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        manager.withNextNonce(async (value) => {
          seen.push(value);
          await Promise.resolve();
          return { submitted: true, result: value };
        }),
      ),
    );
    expect(seen).toEqual([7, 8, 9, 10, 11, 12, 13, 14]);
    expect(results).toEqual(seen);
    expect(nonce.calls).toEqual([OWNER]);
  });

  it("does not advance when the task reports submitted: false", async () => {
    const nonce = createNonceFixture(11);
    const manager = createManager(nonce);
    const first = await manager.withNextNonce(async (value) => ({
      submitted: false,
      result: value,
    }));
    const second = await manager.withNextNonce(async (value) => submitted(value));
    expect(first).toBe(11);
    expect(second).toBe(11);
    expect(nonce.calls).toEqual([OWNER]);
  });

  it("invalidates after a thrown task and resyncs the chain pending count", async () => {
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    await expect(
      manager.withNextNonce(async () => {
        throw new Error("broadcast ambiguous");
      }),
    ).rejects.toThrow("broadcast ambiguous");

    nonce.state.pending = 8;
    const next = await manager.withNextNonce(async (value) => ({
      submitted: true,
      result: value,
    }));
    expect(next).toBe(8);
    expect(nonce.calls).toEqual([OWNER, OWNER]);
  });

  it("rejects an invalid pending count and recovers on the next call", async () => {
    const nonce = createNonceFixture(-1);
    const manager = createManager(nonce);
    await expect(
      manager.withNextNonce(async (value) => ({ submitted: true, result: value })),
    ).rejects.toThrow("invalid pending transaction count");

    nonce.state.pending = 7;
    const next = await manager.withNextNonce(async (value) => ({
      submitted: true,
      result: value,
    }));
    expect(next).toBe(7);
    expect(nonce.calls).toEqual([OWNER, OWNER]);
  });

  it("invalidate() forces a fresh pending read", async () => {
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const first = await manager.withNextNonce(async (value) => ({
      submitted: true,
      result: value,
    }));
    expect(first).toBe(7);

    manager.invalidate();
    nonce.state.pending = 9;
    const second = await manager.withNextNonce(async (value) => ({
      submitted: true,
      result: value,
    }));
    expect(second).toBe(9);
    expect(nonce.calls).toEqual([OWNER, OWNER]);
  });

  it("discards a stale pending count when invalidate() fires while getPendingTransactionCount is in flight", async () => {
    const firstRead = deferred<number>();
    const reads: number[] = [];
    const manager = createSequentialNonceManager({
      chainId: BASE.chainId,
      ownerAddress: OWNER,
      port: {
        getPendingTransactionCount: async () => {
          const callIndex = reads.length;
          reads.push(callIndex);
          if (callIndex === 0) return firstRead.promise;
          return 11;
        },
      },
    });

    const firstTask = manager.withNextNonce(async (value) => ({
      submitted: true,
      result: value,
    }));
    // Wait a microtask so the first pending read is in flight, then invalidate.
    await Promise.resolve();
    expect(reads).toEqual([0]);
    manager.invalidate();
    firstRead.resolve(7);

    expect(await firstTask).toBe(11);
    expect(reads).toEqual([0, 1]);
    // Subsequent call advances sequentially from the fresh read (12), never stale 8.
    const next = await manager.withNextNonce(async (value) => ({
      submitted: true,
      result: value,
    }));
    expect(next).toBe(12);
    expect(reads).toEqual([0, 1]);
  });

  it("keeps the second caller waiting until the first task settles", async () => {
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const gate = deferred<boolean>();
    let secondStarted = false;
    const first = manager.withNextNonce(async (value) => {
      await gate.promise;
      return { submitted: true, result: value };
    });
    const second = manager.withNextNonce(async (value) => {
      secondStarted = true;
      return { submitted: true, result: value };
    });

    await Promise.resolve();
    expect(secondStarted).toBe(false);
    gate.resolve(true);
    expect(await first).toBe(7);
    expect(await second).toBe(8);
  });

  it("rejects invalid owner or chain configuration at construction", () => {
    const nonce = createNonceFixture(0);
    expect(() =>
      createSequentialNonceManager({
        chainId: BASE.chainId,
        ownerAddress: "0x1234",
        port: nonce.port,
      }),
    ).toThrow("owner address");
    expect(() =>
      createSequentialNonceManager({
        chainId: 0,
        ownerAddress: OWNER,
        port: nonce.port,
      }),
    ).toThrow("chainId");
  });

  it("property: submitted tasks always receive strictly consecutive unique nonces", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 1, max: 6 }),
        async (start, count) => {
          const nonce = createNonceFixture(start);
          const manager = createManager(nonce);
          const seen: number[] = [];
          const results = await Promise.all(
            Array.from({ length: count }, () =>
              manager.withNextNonce(async (value) => {
                seen.push(value);
                return { submitted: true, result: value };
              }),
            ),
          );
          expect(nonce.calls).toEqual([OWNER]);
          expect(seen).toEqual(Array.from({ length: count }, (_, index) => start + index));
          expect(results).toEqual(seen);
        },
      ),
      { numRuns: 20 },
    );
  });
});

describe("executeGuardedEvmTransaction — pre-flight, gas cap, nonce", () => {
  it("runs chain check, eth_call, gas, nonce and send in strict order", async () => {
    const port = createPortFixture();
    const nonce = createNonceFixture(5);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(guardedInput(port.port, manager));

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`expected submission, got ${result.stage}`);
    expect(result.txHash).toBe("0xfeed");
    expect(result.nonce).toBe(5);
    expect(result.chainId).toBe(BASE.chainId);
    expect(result.estimatedGasUsd).toBeCloseTo(0.063, 12);
    expect(port.calls).toEqual([
      "getChainId",
      "ethCall",
      "estimateGas",
      "getGasPrice",
      "sendTransaction",
    ]);
    expect(nonce.calls).toEqual([OWNER]);

    const sent = port.state.sent;
    if (sent === null) throw new Error("expected a sent transaction");
    expect(sent.nonce).toBe(5);
    expect(sent.gasLimit).toBe(21_000n);
    expect(sent.gasPriceWei).toBe(1_000_000_000n);
    expect(sent.to).toBe(TARGET);
    expect(sent.data).toBe("0x095ea7b3");
    expect(sent.valueWei).toBe(0n);
  });

  it("stops at a pre-flight revert without gas, nonce or send and keeps the nonce intact", async () => {
    const port = createPortFixture({
      simulation: { ok: false, revertReason: "execution reverted: slippage" },
    });
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(guardedInput(port.port, manager));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected pre-flight rejection");
    const stage: EvmGuardedTransactionFailureStage = result.stage;
    expect(stage).toBe("preflight-revert");
    expect(result.submitted).toBe(false);
    expect(result.reason).toContain("slippage");
    expect(port.calls).toEqual(["getChainId", "ethCall"]);
    expect(nonce.calls).toEqual([]);

    port.state.simulation = { ok: true, returnData: "0x" };
    const retry = await executeGuardedEvmTransaction(guardedInput(port.port, manager));
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.nonce).toBe(7);
    expect(nonce.calls).toEqual([OWNER]);
  });

  it("treats a thrown eth_call as a pre-flight failure before the nonce", async () => {
    const port = createPortFixture({ simulationFailure: new Error("rpc unavailable") });
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(guardedInput(port.port, manager));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected pre-flight failure");
    expect(result.stage).toBe("preflight-revert");
    expect(result.reason).toContain("rpc unavailable");
    expect(nonce.calls).toEqual([]);
  });

  it("rejects an observed chain mismatch before eth_call", async () => {
    const port = createPortFixture({ chainId: BSC.chainId });
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(guardedInput(port.port, manager));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected chain rejection");
    expect(result.stage).toBe("chain-id-mismatch");
    expect(port.calls).toEqual(["getChainId"]);
    expect(nonce.calls).toEqual([]);
  });

  it("rejects unsupported chains and mismatched transaction or manager chains", async () => {
    const port = createPortFixture();
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);

    const unsupported = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, { expectedChainId: 1 }),
    );
    expect(unsupported.ok).toBe(false);
    if (!unsupported.ok) expect(unsupported.stage).toBe("unsupported-chain");
    expect(port.calls).toEqual([]);

    const txMismatch = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, {
        tx: { chainId: BSC.chainId, to: TARGET, data: "0x", valueWei: 0n },
      }),
    );
    expect(txMismatch.ok).toBe(false);
    if (!txMismatch.ok) expect(txMismatch.stage).toBe("chain-id-mismatch");
    expect(port.calls).toEqual([]);

    const wrongManager = createManager(createNonceFixture(7), BSC.chainId);
    const managerMismatch = await executeGuardedEvmTransaction(
      guardedInput(port.port, wrongManager),
    );
    expect(managerMismatch.ok).toBe(false);
    if (!managerMismatch.ok) expect(managerMismatch.stage).toBe("chain-id-mismatch");
    expect(port.calls).toEqual([]);
  });

  it("rejects malformed targets, data and values before any RPC", async () => {
    const port = createPortFixture();
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const badTarget = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, {
        tx: { chainId: BASE.chainId, to: "0x1234", data: "0x", valueWei: 0n },
      }),
    );
    expect(badTarget.ok).toBe(false);
    if (!badTarget.ok) expect(badTarget.stage).toBe("invalid-transaction");

    const badData = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, {
        tx: { chainId: BASE.chainId, to: TARGET, data: "0xabc", valueWei: 0n },
      }),
    );
    expect(badData.ok).toBe(false);
    if (!badData.ok) expect(badData.stage).toBe("invalid-transaction");

    const badValue = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, {
        tx: { chainId: BASE.chainId, to: TARGET, data: "0x", valueWei: -1n },
      }),
    );
    expect(badValue.ok).toBe(false);
    if (!badValue.ok) expect(badValue.stage).toBe("invalid-transaction");
    expect(port.calls).toEqual([]);
  });

  it("normalizes tx.to (trims whitespace and lowercases) before ethCall, estimateGas, and sendTransaction", async () => {
    let seenCallTo: string | null = null;
    let seenEstimateTo: string | null = null;
    let seenSendTo: string | null = null;
    const basePort = createPortFixture();
    const port: EvmTxExecutionPort = {
      getChainId: () => basePort.port.getChainId(),
      getGasPriceWei: () => basePort.port.getGasPriceWei(),
      ethCall: async (tx) => {
        seenCallTo = tx.to;
        return basePort.port.ethCall(tx);
      },
      estimateGas: async (tx) => {
        seenEstimateTo = tx.to;
        return basePort.port.estimateGas(tx);
      },
      sendTransaction: async (tx) => {
        seenSendTo = tx.to;
        return basePort.port.sendTransaction(tx);
      },
    };
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(
      guardedInput(port, manager, {
        tx: {
          chainId: BASE.chainId,
          to: `  ${TARGET.toUpperCase().replace("0X", "0x")}  `,
          data: "0x",
          valueWei: 0n,
        },
      }),
    );
    expect(result.ok).toBe(true);
    expect(seenCallTo).toBe(TARGET.toLowerCase());
    expect(seenEstimateTo).toBe(TARGET.toLowerCase());
    expect(seenSendTo).toBe(TARGET.toLowerCase());
  });

  it("fails closed on missing, zero or non-finite native price before gas reads", async () => {
    for (const nativePriceUsd of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const port = createPortFixture();
      const nonce = createNonceFixture(7);
      const manager = createManager(nonce);
      const result = await executeGuardedEvmTransaction(
        guardedInput(port.port, manager, { nativePriceUsd }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected gas rejection");
      expect(result.stage).toBe("gas-unknown");
      expect(port.calls).toEqual(["getChainId", "ethCall"]);
      expect(nonce.calls).toEqual([]);
    }
  });

  it("fails closed when gas estimation fails, returns zero or overflows", async () => {
    const estimateFailure = createPortFixture({ estimateFailure: new Error("estimate failed") });
    const failureNonce = createNonceFixture(7);
    const failureResult = await executeGuardedEvmTransaction(
      guardedInput(estimateFailure.port, createManager(failureNonce)),
    );
    expect(failureResult.ok).toBe(false);
    if (!failureResult.ok) expect(failureResult.stage).toBe("gas-unknown");
    expect(failureNonce.calls).toEqual([]);

    const zeroGas = createPortFixture({ gasLimit: 0n });
    const zeroNonce = createNonceFixture(7);
    const zeroResult = await executeGuardedEvmTransaction(
      guardedInput(zeroGas.port, createManager(zeroNonce)),
    );
    expect(zeroResult.ok).toBe(false);
    if (!zeroResult.ok) expect(zeroResult.stage).toBe("gas-unknown");
    expect(zeroNonce.calls).toEqual([]);

    const zeroPrice = createPortFixture({ gasPriceWei: 0n });
    const zeroPriceNonce = createNonceFixture(7);
    const zeroPriceResult = await executeGuardedEvmTransaction(
      guardedInput(zeroPrice.port, createManager(zeroPriceNonce)),
    );
    expect(zeroPriceResult.ok).toBe(false);
    if (!zeroPriceResult.ok) expect(zeroPriceResult.stage).toBe("gas-unknown");
    expect(zeroPriceNonce.calls).toEqual([]);

    const overflow = createPortFixture({ gasLimit: 10n ** 400n, gasPriceWei: 1n });
    const overflowNonce = createNonceFixture(7);
    const overflowResult = await executeGuardedEvmTransaction(
      guardedInput(overflow.port, createManager(overflowNonce)),
    );
    expect(overflowResult.ok).toBe(false);
    if (!overflowResult.ok) expect(overflowResult.stage).toBe("gas-unknown");
    expect(overflowNonce.calls).toEqual([]);
  });

  it("rejects invalid gas config before RPC and lets explicit exitMaxGasUsd bypass bad entry maxGasUsd", async () => {
    const badEntryPort = createPortFixture();
    const badEntryResult = await executeGuardedEvmTransaction(
      guardedInput(badEntryPort.port, createManager(createNonceFixture(7)), { maxGasUsd: 0 }),
    );
    expect(badEntryResult.ok).toBe(false);
    if (!badEntryResult.ok) expect(badEntryResult.stage).toBe("gas-unknown");
    expect(badEntryPort.calls).toEqual([]);

    const exitPort = createPortFixture({ gasLimit: 100_000n, gasPriceWei: 1_000_000_000n });
    const exitResult = await executeGuardedEvmTransaction(
      guardedInput(exitPort.port, createManager(createNonceFixture(7)), {
        isExit: true,
        maxGasUsd: 0,
        exitMaxGasUsd: 3,
        nativePriceUsd: 1_000,
      }),
    );
    expect(exitResult.ok).toBe(true);
  });

  it("enforces the entry gas cap before reserving a nonce and allows a retry at the same nonce", async () => {
    const port = createPortFixture({ gasLimit: 1_000_000n, gasPriceWei: 1_000_000_000n });
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, { nativePriceUsd: 1_000, maxGasUsd: 0.5 }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected gas cap rejection");
    expect(result.stage).toBe("gas-cap-exceeded");
    expect(result.submitted).toBe(false);
    expect(result.estimatedGasUsd).toBeCloseTo(1, 12);
    expect(nonce.calls).toEqual([]);

    port.state.gasLimit = 21_000n;
    const retry = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, { nativePriceUsd: 1_000, maxGasUsd: 0.5 }),
    );
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.nonce).toBe(7);
    expect(nonce.calls).toEqual([OWNER]);
  });

  it("allows an EXIT gas spike but refuses a catastrophic bid", async () => {
    const port = createPortFixture({ gasLimit: 1_000_000n, gasPriceWei: 1_000_000_000n });
    const nonce = createNonceFixture(3);
    const manager = createManager(nonce);
    const input = guardedInput(port.port, manager, {
      nativePriceUsd: 1_000,
      maxGasUsd: 0.5,
    });

    const entry = await executeGuardedEvmTransaction(input);
    expect(entry.ok).toBe(false);
    if (!entry.ok) expect(entry.stage).toBe("gas-cap-exceeded");

    const exit = await executeGuardedEvmTransaction({ ...input, isExit: true });
    expect(exit.ok).toBe(true);
    if (!exit.ok) return;
    expect(exit.nonce).toBe(3);
    expect(exit.estimatedGasUsd).toBeCloseTo(1, 12);

    const catastrophic = await executeGuardedEvmTransaction({
      ...input,
      isExit: true,
      exitMaxGasUsd: 0.9,
    });
    expect(catastrophic.ok).toBe(false);
    if (!catastrophic.ok) expect(catastrophic.stage).toBe("gas-cap-exceeded");
  });

  it("marks a thrown broadcast as submitted unknown and resyncs the nonce", async () => {
    const port = createPortFixture({ sendFailure: new Error("socket hang up") });
    const nonce = createNonceFixture(7);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(guardedInput(port.port, manager));

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected send failure");
    expect(result.stage).toBe("send-failed");
    expect(result.submitted).toBe("unknown");
    expect(result.nonce).toBe(7);
    expect(result.reason).toContain("socket hang up");

    port.state.sendFailure = null;
    nonce.state.pending = 8;
    const retry = await executeGuardedEvmTransaction(guardedInput(port.port, manager));
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.nonce).toBe(8);
    expect(nonce.calls).toEqual([OWNER, OWNER]);
  });

  it("treats an empty tx hash as an unknown broadcast", async () => {
    const port = createPortFixture({ txHash: "" });
    const nonce = createNonceFixture(7);
    const result = await executeGuardedEvmTransaction(
      guardedInput(port.port, createManager(nonce)),
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected send failure");
    expect(result.stage).toBe("send-failed");
    expect(result.submitted).toBe("unknown");
    expect(result.reason).toContain("empty transaction hash");
  });

  it("returns nonce-unavailable without sending when the pending read is invalid", async () => {
    const port = createPortFixture();
    const nonce = createNonceFixture(-1);
    const manager = createManager(nonce);
    const result = await executeGuardedEvmTransaction(guardedInput(port.port, manager));
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected nonce failure");
    expect(result.stage).toBe("nonce-unavailable");
    expect(result.submitted).toBe(false);
    expect(result.nonce).toBeNull();
    expect(port.calls).toEqual(["getChainId", "ethCall", "estimateGas", "getGasPrice"]);
    expect(port.state.sent).toBeNull();
  });
});

describe("executeGuardedEvmTransaction — micro-canary flow", () => {
  it("runs entry guard, exact approve, guarded submit, exit-sovereign close and shadow drift", async () => {
    const approval = planErc20ExactApprove({
      tokenAddress: BASE.address,
      spenderAddress: TARGET,
      currentAllowanceAtomic: 0n,
      requiredAmountAtomic: 20_000_000n,
      requiresZeroResetApprove: BASE.requiresZeroResetApprove,
    });
    expectApprovePlan(approval);
    if (!approval.ok) return;
    const approveStep = approval.steps[0];
    if (approveStep === undefined) throw new Error("expected an approve step");
    const calldata = encodeErc20ApproveCalldata(
      approveStep.spenderAddress,
      approveStep.amountAtomic,
    );
    if (calldata === null) throw new Error("expected encoded approve calldata");

    const entryGuard = validateEvmLiveEntryGuard(entryInput({ sizeUsd: 20, estimatedGasUsd: 0.4 }));
    expectEntryApproved(entryGuard);

    const port = createPortFixture();
    const nonce = createNonceFixture(11);
    const manager = createManager(nonce);
    const submit = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, {
        tx: { chainId: BASE.chainId, to: BASE.address, data: calldata, valueWei: 0n },
        nativePriceUsd: 3_000,
      }),
    );
    expect(submit.ok).toBe(true);
    if (!submit.ok) return;
    expect(submit.nonce).toBe(11);

    const close = await executeGuardedEvmTransaction(
      guardedInput(port.port, manager, {
        isExit: true,
        tx: { chainId: BASE.chainId, to: TARGET, data: "0x", valueWei: 0n },
      }),
    );
    expect(close.ok).toBe(true);
    if (!close.ok) return;
    expect(close.nonce).toBe(12);

    const exitGuard = validateEvmLiveExitGuard({
      chain: "base",
      observedChainId: BASE.chainId,
      targetAddress: TARGET,
    });
    expect(exitGuard.ok).toBe(true);

    const matching = compareEvmLiveVsPaperShadow(
      { fillPriceUsd: 100, gasUsd: 0.2, feesUsd: 1, netPnlUsd: 0.8 },
      { fillPriceUsd: 100, gasUsd: 0.2, feesUsd: 1, netPnlUsd: 0.8 },
    );
    expect(matching.driftAlert).toBe(false);
    expect(matching.incomplete).toBe(false);
  });
});

describe("compareEvmLiveVsPaperShadow — honest drift", () => {
  const identical: EvmTradeSnapshot = {
    fillPriceUsd: 100,
    gasUsd: 0.1,
    feesUsd: 2,
    netPnlUsd: 1.5,
  };

  it("reports zero deltas for identical live and paper outcomes", () => {
    const drift = compareEvmLiveVsPaperShadow(identical, identical);
    expect(drift.fillPriceDriftBps).toBe(0);
    expect(drift.gasDriftUsd).toBe(0);
    expect(drift.feesDriftUsd).toBe(0);
    expect(drift.netPnlDriftUsd).toBe(0);
    expect(drift.driftAlert).toBe(false);
    expect(drift.incomplete).toBe(false);
    expect(drift.tolerance).toBe(EVM_LIVE_SHADOW_DEFAULT_TOLERANCE);
  });

  it("computes signed live-minus-paper deltas and alerts on net PnL", () => {
    const drift = compareEvmLiveVsPaperShadow(
      { fillPriceUsd: 101, gasUsd: 0.35, feesUsd: 1, netPnlUsd: 2.2 },
      { fillPriceUsd: 100, gasUsd: 0.1, feesUsd: 2, netPnlUsd: 1 },
    );
    expect(drift.fillPriceDriftBps).toBeCloseTo(100, 12);
    expect(drift.gasDriftUsd).toBeCloseTo(0.25, 12);
    expect(drift.feesDriftUsd).toBe(-1);
    expect(drift.netPnlDriftUsd).toBeCloseTo(1.2, 12);
    expect(drift.driftAlert).toBe(true);
    expect(drift.incomplete).toBe(false);
  });

  it("returns null and incomplete when a fees leg is unmeasured", () => {
    const drift = compareEvmLiveVsPaperShadow({ ...identical, feesUsd: null }, identical);
    expect(drift.feesDriftUsd).toBeNull();
    expect(drift.incomplete).toBe(true);
    expect(drift.driftAlert).toBe(false);
  });

  it("alerts on gas drift even when net PnL is unmeasured", () => {
    const drift = compareEvmLiveVsPaperShadow(
      { fillPriceUsd: 100, gasUsd: 0.4, feesUsd: 2, netPnlUsd: null },
      identical,
    );
    expect(drift.netPnlDriftUsd).toBeNull();
    expect(drift.gasDriftUsd).toBeCloseTo(0.3, 12);
    expect(drift.driftAlert).toBe(true);
    expect(drift.incomplete).toBe(true);
  });

  it("never alerts when every measurable leg is missing", () => {
    const drift = compareEvmLiveVsPaperShadow(
      { fillPriceUsd: null, gasUsd: null, feesUsd: null, netPnlUsd: null },
      { fillPriceUsd: null, gasUsd: null, feesUsd: null, netPnlUsd: null },
    );
    expect(drift.fillPriceDriftBps).toBeNull();
    expect(drift.gasDriftUsd).toBeNull();
    expect(drift.feesDriftUsd).toBeNull();
    expect(drift.netPnlDriftUsd).toBeNull();
    expect(drift.driftAlert).toBe(false);
    expect(drift.incomplete).toBe(true);
  });

  it("does not alert at the exact tolerance boundary but does above it", () => {
    const atBoundary = compareEvmLiveVsPaperShadow({ ...identical, netPnlUsd: 2.5 }, identical);
    expect(atBoundary.netPnlDriftUsd).toBe(1);
    expect(atBoundary.driftAlert).toBe(false);

    const above = compareEvmLiveVsPaperShadow({ ...identical, netPnlUsd: 2.6 }, identical);
    expect(above.netPnlDriftUsd).toBeCloseTo(1.1, 12);
    expect(above.driftAlert).toBe(true);
  });

  it("treats non-positive fill prices and negative costs as unmeasured", () => {
    const drift = compareEvmLiveVsPaperShadow(
      { fillPriceUsd: 100, gasUsd: -1, feesUsd: -2, netPnlUsd: 1.5 },
      { fillPriceUsd: 0, gasUsd: 0.1, feesUsd: 2, netPnlUsd: 1.5 },
    );
    expect(drift.fillPriceDriftBps).toBeNull();
    expect(drift.gasDriftUsd).toBeNull();
    expect(drift.feesDriftUsd).toBeNull();
    expect(drift.netPnlDriftUsd).toBe(0);
    expect(drift.incomplete).toBe(true);
  });

  it("rejects invalid tolerances", () => {
    expect(() =>
      compareEvmLiveVsPaperShadow(identical, identical, {
        maxAbsNetPnlDriftUsd: -1,
        maxAbsGasDriftUsd: 0.25,
      }),
    ).toThrow(RangeError);
    expect(() =>
      compareEvmLiveVsPaperShadow(identical, identical, {
        maxAbsNetPnlDriftUsd: 1,
        maxAbsGasDriftUsd: Number.NaN,
      }),
    ).toThrow(RangeError);
  });

  it("compares against a mapped EvmClmmLadderMetrics paper shadow", () => {
    const evaluation = evaluateEvmClmmLadderPaper({
      chain: "base",
      depositedUsd: 1_000,
      entryPriceUsd: 100,
      observations: [
        {
          timestampMs: 1_000,
          priceUsd: 105,
          volumeUsd: 1_000_000,
          feeRatePct: 0.3,
          poolTvlUsd: 100_000,
        },
        {
          timestampMs: 2_000,
          priceUsd: 115,
          volumeUsd: 1_000_000,
          feeRatePct: 0.3,
          poolTvlUsd: 100_000,
        },
      ],
    });
    expect(evaluation.ok).toBe(true);
    if (!evaluation.ok) return;

    const paper: EvmTradeSnapshot = {
      fillPriceUsd: evaluation.entryPriceUsd,
      gasUsd: evaluation.gasOverheadUsd,
      feesUsd: evaluation.accruedFeesUsd,
      netPnlUsd: evaluation.feeIncludedNetPnlUsd,
    };
    const live: EvmTradeSnapshot = {
      fillPriceUsd: evaluation.entryPriceUsd,
      gasUsd: evaluation.gasOverheadUsd + 0.05,
      feesUsd: evaluation.accruedFeesUsd,
      netPnlUsd:
        evaluation.feeIncludedNetPnlUsd === null ? null : evaluation.feeIncludedNetPnlUsd - 0.05,
    };

    const drift = compareEvmLiveVsPaperShadow(live, paper);
    expect(drift.incomplete).toBe(false);
    expect(drift.fillPriceDriftBps).toBe(0);
    expect(drift.gasDriftUsd).toBeCloseTo(0.05, 12);
    expect(drift.feesDriftUsd).toBe(0);
    expect(drift.netPnlDriftUsd).toBeCloseTo(-0.05, 12);
    expect(drift.driftAlert).toBe(false);
  });

  it("returns null (not Infinity) when extreme finite operands overflow subtraction", () => {
    const drift = compareEvmLiveVsPaperShadow(
      { fillPriceUsd: 1e308, gasUsd: 0.1, feesUsd: 1, netPnlUsd: 1e308 },
      { fillPriceUsd: 1e-10, gasUsd: 0.1, feesUsd: 1, netPnlUsd: -1e308 },
    );
    expect(drift.fillPriceDriftBps).toBeNull();
    expect(drift.netPnlDriftUsd).toBeNull();
    expect(drift.incomplete).toBe(true);
  });
});
