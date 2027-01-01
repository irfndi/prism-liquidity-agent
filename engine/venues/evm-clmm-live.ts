/**
 * Base (Uniswap V3) / BSC (PancakeSwap V3) CLMM live micro-canary executor.
 *
 * Every state-changing transaction goes through
 * `engine/venues/evm-live-guardrails.ts`:
 * `validateEvmLiveEntryGuard` -> exact finite approval plan ->
 * `executeGuardedEvmTransaction` (pre-flight `eth_call`, gas cap, sequential
 * nonce) -> receipt. The injected port is the only signer.
 *
 * Design decisions that matter:
 *  - The ENTER is a single-sided QUOTE deposit strictly on the quote side of
 *    the active tick (`tickUpper < currentTick` when quote is token1,
 *    `tickLower > currentTick` when quote is token0), so the mint swaps
 *    nothing: the canary never pays a router or a slippage leg. The funded
 *    leg's minimum is the exact TickMath round-up amount its derived liquidity
 *    consumes, and the unfunded leg stays zero, so a price move into the band
 *    reverts the mint instead of filling a partial two-sided position.
 *  - Dry-run and live open share ONE planning path, so the simulation an
 *    operator inspects cannot drift from what the executor submits.
 *  - A mint can only be simulated once the allowance covers the deposit (an
 *    `eth_call` cannot observe a later `approve`), so the plan reports the
 *    mint simulation as deferred while the approval is pending and never
 *    invents its gas. A USDT zero-reset has the same shape one step earlier:
 *    the exact approval after the reset cannot be simulated against the
 *    pre-reset allowance, so its simulation is deferred too.
 *  - EXIT is sovereign with respect to ENTRY policy: `validateEvmLiveExitGuard`
 *    takes no enabled flag, size, slot or drift input, so a disabled lane or a
 *    drifting paper shadow can never strand an open position. It is not
 *    independent of the native-asset price: every guarded transaction prices
 *    its gas ceiling in USD, so an unknown `nativePriceUsd` refuses the EXIT
 *    (a value the operator must supply) rather than closing unpriced.
 *  - Gas accounting includes the OP-stack L1 data fee that Base charges on top
 *    of L2 execution gas. The entry gas CAP covers L2 gas only (the L1 fee is
 *    not estimable before the transaction), so `gasPaidUsd` measured from the
 *    receipt can exceed the cap by that fee.
 */
import { encodeFunctionData, maxUint128, parseAbi, type Address, type Hex } from "viem";
import {
  EVM_MAX_UINT256,
  encodeErc20ApproveCalldata,
  executeGuardedEvmTransaction,
  planErc20ExactApprove,
  validateEvmLiveEntryGuard,
  validateEvmLiveExitGuard,
  type EvmErc20ApproveStep,
  type EvmLiveChainKey,
  type EvmLiveEntryGuardResult,
  type EvmPendingNoncePort,
  type EvmSequentialNonceManager,
  type EvmShadowDriftComparison,
  type EvmShadowDriftTolerance,
  type EvmSettlementTokenDescriptor,
  type EvmTradeSnapshot,
  type EvmTxExecutionPort,
} from "./evm-live-guardrails.js";
import { computeBelowSpotSingleSidedTicks, type BelowSpotTicks } from "./evm-clmm-range.js";
import { evmSingleSidedQuoteMinimums } from "./evm-clmm-math.js";
import { collectAmounts, increaseLiquidityAmounts, mintedTokenId } from "./evm-clmm-receipts.js";
import { evmShadowFor } from "./evm-clmm-shadow.js";

export {
  computeBelowSpotSingleSidedTicks,
  type BelowSpotTicks,
  type BelowSpotTicksInput,
} from "./evm-clmm-range.js";
import { EvmReplacementRejectedError } from "./evm-viem-port.js";
import {
  MAX_DEADLINE_SECONDS,
  MIN_DEADLINE_SECONDS,
  deadlineEpochSeconds,
  receiptGasUsd,
  resolveDeadlineSeconds,
  resolveSettlementContext,
  toAtomicAmount,
  weiToUsd,
  type SettlementContext,
} from "./evm-clmm-context.js";
import type {
  EvmClmmContracts,
  EvmClmmReadPort,
  EvmNpmPositionState,
  EvmPoolMeta,
  EvmPoolSlot0,
  EvmTxReceipt,
} from "./evm-viem-port.js";

// ---------------------------------------------------------------------------
// Port contract
// ---------------------------------------------------------------------------

/**
 * Everything the executor needs from a transport: the guarded-transaction port,
 * the pending nonce source, the ERC-20 / CLMM reads and the receipt waiter.
 * `signerAddress` is the address the port signs for (null = read-only), so the
 * executor refuses to plan a live entry for an address the port cannot sign.
 */
export interface EvmClmmLivePort extends EvmTxExecutionPort, EvmPendingNoncePort, EvmClmmReadPort {
  readonly signerAddress: Address | null;
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const NPM_ABI = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
]);

function isEvmAddress(value: string): value is Address {
  return EVM_ADDRESS_RE.test(value);
}

// ---------------------------------------------------------------------------
// Settlement context, amounts and deadlines
// ---------------------------------------------------------------------------

function describeFailure(cause: unknown): string {
  return cause instanceof Error ? cause.message : "non-Error thrown";
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type EvmMicroCanaryPlanStage =
  | "input"
  | "chain-read"
  | "guard"
  | "reads"
  | "range"
  | "funding"
  | "approval-plan"
  | "simulation";

export type EvmMicroCanaryExecutionStage = "approval" | "mint" | "decrease" | "collect" | "burn";

/** Every stage a dry-run plan or a live open/close can fail in. */
export type EvmMicroCanaryStage = EvmMicroCanaryPlanStage | EvmMicroCanaryExecutionStage;

/**
 * The one failure envelope every result uses.
 *
 * `gasPaidUsd` is null when nothing landed OR when a landed transaction's gas
 * could not be measured (for example a receipt that never became readable).
 * Null is never zero: the cost is still on chain — re-read the receipt for the
 * hash in `txHashes` once the node serves it to recover the real value.
 */
export interface EvmMicroCanaryFailure {
  readonly ok: false;
  readonly stage: EvmMicroCanaryStage;
  readonly reason: string;
  /** Broadcast hashes in submission order; a replacement's hash when one mined. */
  readonly txHashes: ReadonlyArray<string>;
  /** Measured gas so far in USD; null when nothing landed or gas is unmeasured. */
  readonly gasPaidUsd: number | null;
  /**
   * The mint transaction hash when one was broadcast, distinct from an
   * approval hash also present in `txHashes`. Callers reconciling an ambiguous
   * ENTER must recover this hash, never the last approval.
   */
  readonly mintTxHash: string | null;
  /**
   * A replacement transaction that consumed the awaited nonce and mined. It is
   * NOT the mint (a different call): reconciliation must never treat it as the
   * position's mint hash.
   */
  readonly replacementTxHash: string | null;
  /**
   * Cash decoded from a Collect event before a later close step failed. Null
   * when no collect landed or the amounts are unmeasured.
   */
  readonly collected: { readonly amount0: string; readonly amount1: string } | null;
  /**
   * Machine-readable broadcast status, distinct from "never submitted":
   * `false` when this attempt's outcome is settled (nothing reached the
   * broadcast stage, or a broadcast/transaction was confirmed on chain), and
   * `"unknown"` only when the guardrail could not tell whether the broadcast
   * landed. A reconciliation loop must resync on `"unknown"`, never on `false`.
   */
  readonly submitted: false | "unknown";
  /** The attempted nonce for an `"unknown"` broadcast; null otherwise. */
  readonly attemptedNonce: number | null;
}

export interface EvmMicroCanarySettlementView {
  readonly symbol: string;
  readonly address: string;
  readonly decimals: number;
}

export interface EvmMicroCanaryPoolView {
  readonly token0: string;
  readonly token1: string;
  readonly fee: number;
  readonly tickSpacing: number;
}

export interface EvmMicroCanaryApproveStepView {
  readonly kind: "reset-zero" | "exact-approve";
  readonly amountAtomic: string;
}

export interface EvmMicroCanaryGasView {
  /** Approve-step gas priced in USD; null when deferred or the native price is unknown. */
  readonly approvalUsd: number | null;
  /** Mint gas priced in USD; null when deferred or the native price is unknown. */
  readonly mintUsd: number | null;
  /** approvalUsd + mintUsd; null unless both are known. */
  readonly totalUsd: number | null;
  /** Total gas in wei for the measurable steps; null when a step is deferred. */
  readonly totalWei: string | null;
  readonly nativeBalanceWei: string;
  readonly mintSimulationDeferred: boolean;
  /** True when an approval after a USDT zero-reset could not be simulated. */
  readonly approvalSimulationDeferred: boolean;
}

export interface EvmMicroCanaryApprovalPlanView {
  readonly requiredAtomic: string;
  readonly zeroResetRequired: boolean;
  readonly steps: ReadonlyArray<EvmMicroCanaryApproveStepView>;
}

export interface EvmMicroCanaryDryRunSuccess {
  readonly ok: true;
  readonly dryRun: true;
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  readonly poolAddress: string;
  readonly pool: EvmMicroCanaryPoolView;
  readonly settlementToken: EvmMicroCanarySettlementView;
  readonly quoteIsToken0: boolean;
  readonly ownerAddress: string;
  readonly currentTick: number;
  readonly sqrtPriceX96: string;
  readonly ticks: BelowSpotTicks;
  readonly sizeUsd: number;
  readonly quoteAmountAtomic: string;
  readonly quoteBalanceAtomic: string;
  readonly allowanceAtomic: string;
  /** What the executor WOULD submit; nothing has been signed. */
  readonly approvalPlan: EvmMicroCanaryApprovalPlanView;
  readonly gas: EvmMicroCanaryGasView;
  readonly gasCapEvaluated: boolean;
  readonly guard: {
    readonly effectiveMaxSizeUsd: number;
    readonly effectiveMaxOpenPositions: number;
    readonly maxGasUsd: number;
  };
  readonly warnings: ReadonlyArray<string>;
}

export type EvmMicroCanaryDryRunResult = EvmMicroCanaryDryRunSuccess | EvmMicroCanaryFailure;

export interface EvmMicroCanaryApprovalOutcome {
  readonly kind: "reset-zero" | "exact-approve";
  readonly txHash: string;
  readonly gasPaidUsd: number;
}

export interface EvmMicroCanaryOpenSuccess {
  readonly ok: true;
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  readonly poolAddress: string;
  readonly pool: EvmMicroCanaryPoolView;
  readonly settlementToken: EvmMicroCanarySettlementView;
  readonly quoteIsToken0: boolean;
  readonly ownerAddress: string;
  readonly currentTick: number;
  readonly ticks: BelowSpotTicks;
  readonly quoteAmountAtomic: string;
  readonly tokenId: string;
  readonly mintTxHash: string;
  /** What THIS attempt broadcast before the mint; empty on a recovered mint. */
  readonly approvalOutcomes: ReadonlyArray<EvmMicroCanaryApprovalOutcome>;
  readonly gasPaidUsd: number;
  readonly shadow: EvmShadowDriftComparison | null;
}

export type EvmMicroCanaryOpenResult = EvmMicroCanaryOpenSuccess | EvmMicroCanaryFailure;

export interface EvmMicroCanaryCloseAction {
  readonly kind: "decrease" | "collect" | "burn";
  readonly txHash: string;
  readonly gasPaidUsd: number;
}

export interface EvmMicroCanaryCloseSuccess {
  readonly ok: true;
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  readonly tokenId: string;
  readonly recipientAddress: string;
  /** Position state read before the close. */
  readonly position: {
    readonly liquidity: string;
    readonly tokensOwed0: string;
    readonly tokensOwed1: string;
  };
  readonly actions: ReadonlyArray<EvmMicroCanaryCloseAction>;
  readonly gasPaidUsd: number;
  /**
   * Cash actually transferred to the recipient by this close, decoded from the
   * NPM Collect (or DecreaseLiquidity) logs. Additive evidence for realized
   * PnL: null when no matching log was emitted, never a fabricated zero.
   */
  readonly collected: { readonly amount0: string; readonly amount1: string } | null;
  readonly shadow: EvmShadowDriftComparison | null;
}

export type EvmMicroCanaryCloseResult = EvmMicroCanaryCloseSuccess | EvmMicroCanaryFailure;

type PlanStep<T> = { readonly ok: true; readonly value: T } | EvmMicroCanaryFailure;

interface FailureDetails {
  readonly txHashes?: ReadonlyArray<string> | undefined;
  readonly gasPaidUsd?: number | null | undefined;
  readonly mintTxHash?: string | null | undefined;
  readonly replacementTxHash?: string | null | undefined;
  readonly collected?: { readonly amount0: string; readonly amount1: string } | null | undefined;
  readonly submitted?: false | "unknown" | undefined;
  readonly attemptedNonce?: number | null | undefined;
}

/** Every failure goes through here, so the required fields can never be missing. */
function failure(
  stage: EvmMicroCanaryStage,
  reason: string,
  details: FailureDetails = {},
): EvmMicroCanaryFailure {
  return {
    ok: false,
    stage,
    reason,
    txHashes: details.txHashes ?? [],
    gasPaidUsd: details.gasPaidUsd ?? null,
    mintTxHash: details.mintTxHash ?? null,
    replacementTxHash: details.replacementTxHash ?? null,
    collected: details.collected ?? null,
    submitted: details.submitted ?? false,
    attemptedNonce: details.attemptedNonce ?? null,
  };
}

function planFailure(stage: EvmMicroCanaryStage, reason: string): EvmMicroCanaryFailure {
  return failure(stage, reason);
}

async function readOnlyStep<T>(
  run: () => Promise<T>,
  stage: EvmMicroCanaryPlanStage,
): Promise<PlanStep<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (cause) {
    return planFailure(stage, describeFailure(cause));
  }
}

// ---------------------------------------------------------------------------
// Shared open plan (dry-run + live open use exactly this)
// ---------------------------------------------------------------------------

interface OpenPlanInput {
  readonly chain: string;
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly sizeUsd: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly nativePriceUsd: number | null;
  readonly deadlineSeconds: number | undefined;
  readonly port: EvmClmmLivePort;
}

interface PlanHeader {
  readonly context: SettlementContext;
  readonly ownerAddress: Address;
  readonly deadline: bigint;
  readonly quoteAmountAtomic: bigint;
}

interface PlanGeometry {
  readonly pool: EvmPoolMeta;
  readonly slot0: EvmPoolSlot0;
  readonly quoteIsToken0: boolean;
  readonly ticks: BelowSpotTicks;
  readonly amount0Desired: bigint;
  readonly amount1Desired: bigint;
  readonly amount0Min: bigint;
  readonly amount1Min: bigint;
  readonly mintCalldata: Hex;
}

interface ApprovalPlan {
  readonly allowanceAtomic: bigint;
  readonly steps: ReadonlyArray<EvmErc20ApproveStep>;
  readonly calldata: ReadonlyArray<string>;
}

interface PlanFunding {
  readonly nativeBalanceWei: bigint;
  readonly quoteBalanceAtomic: bigint;
  readonly approval: ApprovalPlan;
}

interface PlanSimulationStep {
  readonly kind: "reset-zero" | "exact-approve" | "mint";
  readonly ok: boolean;
  /** True when the step cannot be simulated against pre-state; gas stays unknown. */
  readonly deferred: boolean;
  readonly revertReason: string | null;
  readonly gasLimit: bigint;
}

interface PlanGas {
  readonly approvalSimulations: ReadonlyArray<PlanSimulationStep>;
  readonly approvalSimulationDeferred: boolean;
  readonly mintSimulation: PlanSimulationStep | null;
  /** Approval gas in wei; null when a step was deferred and cannot be measured. */
  readonly approvalGasWei: bigint | null;
  readonly mintGasWei: bigint | null;
}

interface OpenPlan {
  readonly context: SettlementContext;
  readonly poolAddress: string;
  readonly pool: EvmPoolMeta;
  readonly slot0: EvmPoolSlot0;
  readonly quoteIsToken0: boolean;
  readonly ownerAddress: Address;
  readonly ticks: BelowSpotTicks;
  readonly quoteAmountAtomic: bigint;
  readonly deadline: bigint;
  readonly mintCalldata: Hex;
  readonly nativeBalanceWei: bigint;
  readonly quoteBalanceAtomic: bigint;
  readonly allowanceAtomic: bigint;
  readonly approveSteps: ReadonlyArray<EvmErc20ApproveStep>;
  readonly approveCalldata: ReadonlyArray<string>;
  readonly approvalSimulations: ReadonlyArray<PlanSimulationStep>;
  readonly approvalSimulationDeferred: boolean;
  readonly mintSimulation: PlanSimulationStep | null;
  readonly approvalGasWei: bigint | null;
  readonly mintGasWei: bigint | null;
  readonly approvalUsd: number | null;
  readonly mintUsd: number | null;
}

function resolvePlanHeader(input: OpenPlanInput): PlanStep<PlanHeader> {
  const context = resolveSettlementContext(input.chain);
  if (context === null) {
    return planFailure("input", `unsupported chain "${input.chain}"; expected "base" or "bsc"`);
  }
  if (!isEvmAddress(input.ownerAddress)) {
    return planFailure("input", "ownerAddress must be a valid EVM address");
  }
  const deadlineSeconds = resolveDeadlineSeconds(input.deadlineSeconds);
  if (deadlineSeconds === null) {
    return planFailure(
      "input",
      `deadlineSeconds must be an integer in [${MIN_DEADLINE_SECONDS}, ${MAX_DEADLINE_SECONDS}]`,
    );
  }
  const quoteAmountAtomic = toAtomicAmount(input.sizeUsd, context.settlement.decimals);
  if (quoteAmountAtomic === null) {
    return planFailure("input", "sizeUsd must be finite, > 0 and round to at least one quote unit");
  }
  return {
    ok: true,
    value: {
      context,
      ownerAddress: input.ownerAddress,
      deadline: deadlineEpochSeconds(deadlineSeconds),
      quoteAmountAtomic,
    },
  };
}

function resolveQuoteSide(
  pool: EvmPoolMeta,
  settlement: EvmSettlementTokenDescriptor,
): boolean | null {
  const quote = settlement.address.toLowerCase();
  if (pool.token0.toLowerCase() === quote) return true;
  if (pool.token1.toLowerCase() === quote) return false;
  return null;
}

function encodeMintCalldata(input: {
  readonly pool: EvmPoolMeta;
  readonly ticks: BelowSpotTicks;
  readonly ownerAddress: Address;
  readonly deadline: bigint;
  readonly amount0Desired: bigint;
  readonly amount1Desired: bigint;
  readonly amount0Min: bigint;
  readonly amount1Min: bigint;
}): Hex {
  return encodeFunctionData({
    abi: NPM_ABI,
    functionName: "mint",
    args: [
      {
        token0: input.pool.token0,
        token1: input.pool.token1,
        fee: input.pool.fee,
        tickLower: input.ticks.tickLower,
        tickUpper: input.ticks.tickUpper,
        amount0Desired: input.amount0Desired,
        amount1Desired: input.amount1Desired,
        // Exact single-sided fill or revert: the minimum is the amount the
        // desired amount's liquidity consumes (TickMath BigInt, rounded up),
        // so a price move into the band cannot mint a partial two-sided
        // position and a one-wei liquidity rounding cannot revert the mint.
        amount0Min: input.amount0Min,
        amount1Min: input.amount1Min,
        recipient: input.ownerAddress,
        deadline: input.deadline,
      },
    ],
  });
}

/**
 * Refuse a pool that is not the factory's canonical pool for its own
 * token0/token1/fee triple: a lookalike contract can answer every read for any
 * pair, and the mint would then target a different pool than the one planned.
 */
async function canonicalPoolFailure(
  port: EvmClmmLivePort,
  contracts: EvmClmmContracts,
  poolAddress: string,
  pool: EvmPoolMeta,
  chain: string,
): Promise<EvmMicroCanaryFailure | null> {
  const canonicalPool = await readOnlyStep(
    () => port.readFactoryPool(contracts.factory, pool.token0, pool.token1, pool.fee),
    "reads",
  );
  if (!canonicalPool.ok) return canonicalPool;
  if (
    !isEvmAddress(canonicalPool.value) ||
    canonicalPool.value.toLowerCase() !== poolAddress.toLowerCase()
  ) {
    return planFailure(
      "range",
      `${poolAddress} is not the canonical ${chain} pool for its token0/token1/fee; factory ${contracts.factory} reports ${canonicalPool.value}`,
    );
  }
  return null;
}

async function readPlanGeometry(
  header: PlanHeader,
  input: OpenPlanInput,
): Promise<PlanStep<PlanGeometry>> {
  const reads = await readOnlyStep(
    () =>
      Promise.all([
        input.port.readPoolMeta(input.poolAddress),
        input.port.readPoolSlot0(input.poolAddress),
      ]),
    "reads",
  );
  if (!reads.ok) return reads;
  const [pool, slot0] = reads.value;
  const canonical = await canonicalPoolFailure(
    input.port,
    header.context.contracts,
    input.poolAddress,
    pool,
    input.chain,
  );
  if (canonical !== null) return canonical;
  const quoteIsToken0 = resolveQuoteSide(pool, header.context.settlement);
  if (quoteIsToken0 === null) {
    return planFailure(
      "range",
      `${header.context.settlement.symbol} is not a pool token; the canary deposits settlement quote only`,
    );
  }
  const ticks = computeBelowSpotSingleSidedTicks({
    currentTick: slot0.tick,
    tickSpacing: pool.tickSpacing,
    lowerDropPct: input.lowerDropPct,
    upperDropPct: input.upperDropPct,
    quoteIsToken0,
  });
  if (ticks === null) {
    return planFailure(
      "range",
      "single-sided quote range is unusable (crosses the active tick, collapses, or inputs are invalid)",
    );
  }
  const amounts = quoteIsToken0
    ? { amount0Desired: header.quoteAmountAtomic, amount1Desired: 0n }
    : { amount0Desired: 0n, amount1Desired: header.quoteAmountAtomic };
  const minimums = evmSingleSidedQuoteMinimums({
    tickLower: ticks.tickLower,
    tickUpper: ticks.tickUpper,
    quoteIsToken0,
    quoteAmountAtomic: header.quoteAmountAtomic,
  });
  if (minimums === null) {
    return planFailure(
      "range",
      "single-sided quote amount cannot be represented by a positive liquidity at this band",
    );
  }
  const mintCalldata = encodeMintCalldata({
    pool,
    ticks,
    ownerAddress: header.ownerAddress,
    deadline: header.deadline,
    amount0Desired: amounts.amount0Desired,
    amount1Desired: amounts.amount1Desired,
    amount0Min: minimums.amount0Min,
    amount1Min: minimums.amount1Min,
  });
  return {
    ok: true,
    value: {
      pool,
      slot0,
      quoteIsToken0,
      ticks,
      amount0Desired: amounts.amount0Desired,
      amount1Desired: amounts.amount1Desired,
      amount0Min: minimums.amount0Min,
      amount1Min: minimums.amount1Min,
      mintCalldata,
    },
  };
}

function encodeApproveSteps(
  steps: ReadonlyArray<EvmErc20ApproveStep>,
): ReadonlyArray<string> | null {
  const encoded: string[] = [];
  for (const step of steps) {
    if (step.amountAtomic >= EVM_MAX_UINT256) return null;
    const calldata = encodeErc20ApproveCalldata(step.spenderAddress, step.amountAtomic);
    if (calldata === null) return null;
    encoded.push(calldata);
  }
  return encoded;
}

function resolveApprovalPlan(
  context: SettlementContext,
  quoteAmountAtomic: bigint,
  allowanceAtomic: bigint,
): ApprovalPlan | null {
  const plan = planErc20ExactApprove({
    tokenAddress: context.settlementAddress,
    spenderAddress: context.contracts.nonfungiblePositionManager,
    currentAllowanceAtomic: allowanceAtomic,
    requiredAmountAtomic: quoteAmountAtomic,
    requiresZeroResetApprove: context.settlement.requiresZeroResetApprove,
  });
  if (!plan.ok) return null;
  const calldata = encodeApproveSteps(plan.steps);
  if (calldata === null) return null;
  return { allowanceAtomic, steps: plan.steps, calldata };
}

async function readPlanFunding(
  header: PlanHeader,
  input: OpenPlanInput,
): Promise<PlanStep<PlanFunding>> {
  const reads = await readOnlyStep(
    () =>
      Promise.all([
        input.port.readNativeBalance(header.ownerAddress),
        input.port.readErc20Balance(header.context.settlementAddress, header.ownerAddress),
        input.port.readErc20Allowance(
          header.context.settlementAddress,
          header.ownerAddress,
          header.context.contracts.nonfungiblePositionManager,
        ),
      ]),
    "reads",
  );
  if (!reads.ok) return reads;
  const [nativeBalanceWei, quoteBalanceAtomic, allowanceAtomic] = reads.value;
  if (quoteBalanceAtomic < header.quoteAmountAtomic) {
    return planFailure(
      "funding",
      `wallet ${header.ownerAddress} holds ${quoteBalanceAtomic.toString()} atomic ${header.context.settlement.symbol}, needs ${header.quoteAmountAtomic.toString()}`,
    );
  }
  const approval = resolveApprovalPlan(header.context, header.quoteAmountAtomic, allowanceAtomic);
  if (approval === null) {
    return planFailure(
      "approval-plan",
      "exact finite ERC-20 approval could not be planned for this allowance",
    );
  }
  return { ok: true, value: { nativeBalanceWei, quoteBalanceAtomic, approval } };
}

async function simulateStep(
  port: EvmClmmLivePort,
  chainId: number,
  to: Address,
  data: string,
  kind: PlanSimulationStep["kind"],
): Promise<PlanSimulationStep> {
  const request = { chainId, to, data, valueWei: 0n };
  const simulated = await port.ethCall(request);
  if (!simulated.ok) {
    return { kind, ok: false, deferred: false, revertReason: simulated.revertReason, gasLimit: 0n };
  }
  const gasLimit = await port.estimateGas(request);
  return { kind, ok: true, deferred: false, revertReason: null, gasLimit };
}

async function simulateApprovals(
  header: PlanHeader,
  input: OpenPlanInput,
  approval: ApprovalPlan,
): Promise<ReadonlyArray<PlanSimulationStep>> {
  const steps: PlanSimulationStep[] = [];
  let resetPending = false;
  for (const [index, step] of approval.steps.entries()) {
    const data = approval.calldata[index];
    if (data === undefined) throw new Error("approval step calldata missing");
    // A step after a USDT zero-reset can never be simulated against pre-state:
    // the `eth_call` still sees the old non-zero allowance, so the exact
    // approval would look like a revert even though the reset precedes it.
    // Defer it and its gas instead of inventing a failure.
    if (resetPending) {
      steps.push({ kind: step.kind, ok: true, deferred: true, revertReason: null, gasLimit: 0n });
      continue;
    }
    steps.push(
      await simulateStep(
        input.port,
        header.context.contracts.chainId,
        header.context.settlementAddress,
        data,
        step.kind,
      ),
    );
    if (step.kind === "reset-zero") resetPending = true;
  }
  return steps;
}

function sumGasWei(steps: ReadonlyArray<PlanSimulationStep>): bigint {
  return steps.reduce((sum, step) => sum + step.gasLimit, 0n);
}

interface ApprovalGas {
  readonly deferral: boolean;
  readonly gasPriceWei: bigint;
  readonly gasWei: bigint | null;
}

async function measureApprovalGas(
  port: EvmClmmLivePort,
  steps: ReadonlyArray<PlanSimulationStep>,
): Promise<PlanStep<ApprovalGas>> {
  const deferral = steps.some((step) => step.deferred);
  const gasPriceWei = await readOnlyStep(() => port.getGasPriceWei(), "simulation");
  if (!gasPriceWei.ok) return gasPriceWei;
  return {
    ok: true,
    value: {
      deferral,
      gasPriceWei: gasPriceWei.value,
      gasWei: deferral ? null : sumGasWei(steps) * gasPriceWei.value,
    },
  };
}

async function simulateMint(
  header: PlanHeader,
  input: OpenPlanInput,
  geometry: PlanGeometry,
): Promise<PlanStep<PlanSimulationStep>> {
  const mint = await readOnlyStep(
    () =>
      simulateStep(
        input.port,
        header.context.contracts.chainId,
        header.context.contracts.nonfungiblePositionManager,
        geometry.mintCalldata,
        "mint",
      ),
    "simulation",
  );
  if (!mint.ok) return mint;
  if (!mint.value.ok) {
    return planFailure(
      "simulation",
      `mint simulation reverted: ${mint.value.revertReason ?? "unknown reason"}`,
    );
  }
  return mint;
}

async function measurePlanGas(
  header: PlanHeader,
  input: OpenPlanInput,
  geometry: PlanGeometry,
  funding: PlanFunding,
): Promise<PlanStep<PlanGas>> {
  const approvalSimulations = await readOnlyStep(
    () => simulateApprovals(header, input, funding.approval),
    "simulation",
  );
  if (!approvalSimulations.ok) return approvalSimulations;
  const reverted = approvalSimulations.value.find((step) => !step.deferred && !step.ok);
  if (reverted !== undefined) {
    return planFailure(
      "simulation",
      `approve simulation reverted: ${reverted.revertReason ?? "unknown reason"}`,
    );
  }
  const approvalGas = await measureApprovalGas(input.port, approvalSimulations.value);
  if (!approvalGas.ok) return approvalGas;
  const approvalSimulationDeferred = approvalGas.value.deferral;
  const approvalGasWei = approvalGas.value.gasWei;
  if (funding.approval.allowanceAtomic < header.quoteAmountAtomic) {
    return {
      ok: true,
      value: {
        approvalSimulations: approvalSimulations.value,
        approvalSimulationDeferred,
        mintSimulation: null,
        approvalGasWei,
        mintGasWei: null,
      },
    };
  }
  const mint = await simulateMint(header, input, geometry);
  if (!mint.ok) return mint;
  return {
    ok: true,
    value: {
      approvalSimulations: approvalSimulations.value,
      approvalSimulationDeferred,
      mintSimulation: mint.value,
      approvalGasWei,
      mintGasWei:
        approvalGasWei === null ? null : mint.value.gasLimit * approvalGas.value.gasPriceWei,
    },
  };
}

async function buildOpenPlan(input: OpenPlanInput): Promise<PlanStep<OpenPlan>> {
  const header = resolvePlanHeader(input);
  if (!header.ok) return header;
  const geometry = await readPlanGeometry(header.value, input);
  if (!geometry.ok) return geometry;
  const funding = await readPlanFunding(header.value, input);
  if (!funding.ok) return funding;
  const gas = await measurePlanGas(header.value, input, geometry.value, funding.value);
  if (!gas.ok) return gas;
  return {
    ok: true,
    value: {
      context: header.value.context,
      poolAddress: input.poolAddress,
      pool: geometry.value.pool,
      slot0: geometry.value.slot0,
      quoteIsToken0: geometry.value.quoteIsToken0,
      ownerAddress: header.value.ownerAddress,
      ticks: geometry.value.ticks,
      quoteAmountAtomic: header.value.quoteAmountAtomic,
      deadline: header.value.deadline,
      mintCalldata: geometry.value.mintCalldata,
      nativeBalanceWei: funding.value.nativeBalanceWei,
      quoteBalanceAtomic: funding.value.quoteBalanceAtomic,
      allowanceAtomic: funding.value.approval.allowanceAtomic,
      approveSteps: funding.value.approval.steps,
      approveCalldata: funding.value.approval.calldata,
      approvalSimulations: gas.value.approvalSimulations,
      approvalSimulationDeferred: gas.value.approvalSimulationDeferred,
      mintSimulation: gas.value.mintSimulation,
      approvalGasWei: gas.value.approvalGasWei,
      mintGasWei: gas.value.mintGasWei,
      approvalUsd:
        gas.value.approvalGasWei === null
          ? null
          : weiToUsd(gas.value.approvalGasWei, input.nativePriceUsd),
      mintUsd:
        gas.value.mintGasWei === null ? null : weiToUsd(gas.value.mintGasWei, input.nativePriceUsd),
    },
  };
}

function planTotalWei(plan: OpenPlan): bigint | null {
  if (plan.approvalGasWei === null || plan.mintGasWei === null) return null;
  return plan.approvalGasWei + plan.mintGasWei;
}

function planTotalUsd(plan: OpenPlan): number | null {
  if (plan.approvalUsd === null || plan.mintUsd === null) return null;
  return plan.approvalUsd + plan.mintUsd;
}

// ---------------------------------------------------------------------------
// Dry run
// ---------------------------------------------------------------------------

export interface EvmMicroCanaryDryRunInput {
  readonly chain: string;
  readonly enabled: boolean;
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly sizeUsd: number;
  readonly openPositions: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly nativePriceUsd?: number | null | undefined;
  readonly configMaxSizeUsd: number;
  readonly configMaxOpenPositions: number;
  readonly maxGasUsd?: number | null | undefined;
  readonly deadlineSeconds?: number | undefined;
  readonly port: EvmClmmLivePort;
}

function dryRunFromPlan(
  input: EvmMicroCanaryDryRunInput,
  plan: OpenPlan,
  guard: Extract<EvmLiveEntryGuardResult, { ok: true }>,
  gasCapEvaluated: boolean,
  warnings: ReadonlyArray<string>,
): EvmMicroCanaryDryRunSuccess {
  const totalWei = planTotalWei(plan);
  return {
    ok: true,
    dryRun: true,
    chain: plan.context.settlement.chain,
    chainId: guard.chainId,
    poolAddress: plan.poolAddress,
    pool: {
      token0: plan.pool.token0,
      token1: plan.pool.token1,
      fee: plan.pool.fee,
      tickSpacing: plan.pool.tickSpacing,
    },
    settlementToken: {
      symbol: plan.context.settlement.symbol,
      address: plan.context.settlementAddress,
      decimals: plan.context.settlement.decimals,
    },
    quoteIsToken0: plan.quoteIsToken0,
    ownerAddress: plan.ownerAddress,
    currentTick: plan.slot0.tick,
    sqrtPriceX96: plan.slot0.sqrtPriceX96.toString(),
    ticks: plan.ticks,
    sizeUsd: input.sizeUsd,
    quoteAmountAtomic: plan.quoteAmountAtomic.toString(),
    quoteBalanceAtomic: plan.quoteBalanceAtomic.toString(),
    allowanceAtomic: plan.allowanceAtomic.toString(),
    approvalPlan: {
      requiredAtomic: plan.quoteAmountAtomic.toString(),
      zeroResetRequired: plan.approveSteps.some((step) => step.kind === "reset-zero"),
      steps: plan.approveSteps.map((step) => ({
        kind: step.kind,
        amountAtomic: step.amountAtomic.toString(),
      })),
    },
    gas: {
      approvalUsd: plan.approvalUsd,
      mintUsd: plan.mintUsd,
      totalUsd: planTotalUsd(plan),
      totalWei: totalWei === null ? null : totalWei.toString(),
      nativeBalanceWei: plan.nativeBalanceWei.toString(),
      mintSimulationDeferred: plan.mintSimulation === null,
      approvalSimulationDeferred: plan.approvalSimulationDeferred,
    },
    gasCapEvaluated,
    guard: {
      effectiveMaxSizeUsd: guard.effectiveMaxSizeUsd,
      effectiveMaxOpenPositions: guard.effectiveMaxOpenPositions,
      maxGasUsd: guard.maxGasUsd,
    },
    warnings,
  };
}

function finalizeDryRun(
  input: EvmMicroCanaryDryRunInput,
  plan: OpenPlan,
  guard: Extract<EvmLiveEntryGuardResult, { ok: true }>,
  nativePriceUsd: number | null,
): EvmMicroCanaryDryRunResult {
  const warnings: string[] = [];
  if (plan.approvalSimulationDeferred) {
    warnings.push(
      "approve simulation deferred: the exact approval runs after the zero-reset and cannot be simulated against the pre-reset allowance",
    );
  }
  if (plan.mintSimulation === null) {
    warnings.push(
      "mint simulation deferred: the exact approval must land before the mint can be simulated",
    );
  }
  if (nativePriceUsd === null) {
    warnings.push("native price unknown: gas is reported in wei only; pass --native-price-usd");
  }
  const totalUsd = planTotalUsd(plan);
  if (totalUsd === null) {
    return dryRunFromPlan(input, plan, guard, false, warnings);
  }
  const measured = validateEvmLiveEntryGuard({
    chain: input.chain,
    observedChainId: guard.chainId,
    enabled: input.enabled,
    sizeUsd: input.sizeUsd,
    openPositions: input.openPositions,
    settlementTokenAddress: plan.context.settlementAddress,
    estimatedGasUsd: totalUsd,
    configMaxSizeUsd: input.configMaxSizeUsd,
    configMaxOpenPositions: input.configMaxOpenPositions,
    maxGasUsd: input.maxGasUsd ?? null,
  });
  if (!measured.ok) {
    return planFailure("guard", `${measured.reason}: ${measured.detail}`);
  }
  return dryRunFromPlan(input, plan, measured, true, warnings);
}

/**
 * Simulate a micro-canary entry WITHOUT signing, broadcasting or reserving a
 * nonce: reads the pool/tick, computes the single-sided band, plans the exact
 * finite approval, encodes the NPM mint calldata and runs `eth_call` +
 * `eth_estimateGas` on every measurable step.
 */
export async function dryRunMicroCanaryOpen(
  input: EvmMicroCanaryDryRunInput,
): Promise<EvmMicroCanaryDryRunResult> {
  const context = resolveSettlementContext(input.chain);
  if (context === null) {
    return planFailure("input", `unsupported chain "${input.chain}"`);
  }
  const observedChainId = await readOnlyStep(() => input.port.getChainId(), "chain-read");
  if (!observedChainId.ok) return observedChainId;
  const guard = validateEvmLiveEntryGuard({
    chain: input.chain,
    observedChainId: observedChainId.value,
    enabled: input.enabled,
    sizeUsd: input.sizeUsd,
    openPositions: input.openPositions,
    settlementTokenAddress: context.settlementAddress,
    // Structural pass; gas is re-checked once it is measured.
    estimatedGasUsd: 0,
    configMaxSizeUsd: input.configMaxSizeUsd,
    configMaxOpenPositions: input.configMaxOpenPositions,
    maxGasUsd: input.maxGasUsd ?? null,
  });
  if (!guard.ok) return planFailure("guard", `${guard.reason}: ${guard.detail}`);
  const nativePriceUsd = input.nativePriceUsd ?? null;
  const plan = await buildOpenPlan({
    chain: input.chain,
    poolAddress: input.poolAddress,
    ownerAddress: input.ownerAddress,
    sizeUsd: input.sizeUsd,
    lowerDropPct: input.lowerDropPct,
    upperDropPct: input.upperDropPct,
    nativePriceUsd,
    deadlineSeconds: input.deadlineSeconds,
    port: input.port,
  });
  if (!plan.ok) return plan;
  return finalizeDryRun(input, plan.value, guard, nativePriceUsd);
}

// ---------------------------------------------------------------------------
// Live open
// ---------------------------------------------------------------------------

export interface EvmMicroCanaryOpenInput {
  readonly chain: string;
  readonly enabled: boolean;
  readonly poolAddress: string;
  readonly ownerAddress: string;
  readonly sizeUsd: number;
  readonly openPositions: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly nativePriceUsd: number;
  readonly configMaxSizeUsd: number;
  readonly configMaxOpenPositions: number;
  /**
   * Entry gas cap in USD for L2 execution gas (estimate + price before
   * broadcast). The OP-stack L1 data fee is only measurable from the receipt,
   * so `gasPaidUsd` can exceed this cap by that fee.
   */
  readonly maxGasUsd?: number | null | undefined;
  readonly deadlineSeconds?: number | undefined;
  readonly port: EvmClmmLivePort;
  readonly nonceManager: EvmSequentialNonceManager;
  readonly paperShadow?: EvmTradeSnapshot | null | undefined;
  readonly shadowTolerance?: EvmShadowDriftTolerance | undefined;
  /**
   * Invoked immediately after the mint transaction hash is known and BEFORE
   * the receipt is awaited. A crash-safe caller persists the hash here so an
   * interrupted wait can recover via `previousMintTxHash` instead of minting a
   * second position. Callback failures are best-effort: the hash still travels
   * in the success/failure envelope.
   */
  readonly onMintBroadcast?:
    | ((txHash: string, approvalGasUsd: number | null) => Promise<void>)
    | undefined;
  /**
   * Hash of a mint an earlier attempt of THIS open may have broadcast before
   * the process crashed. When set, recovery runs first and the open never
   * mints twice: a landed mint returns that position (tokenId, range and
   * deposited quote amount reconstructed from the receipt + chain), a landed
   * revert or an unreadable receipt fails closed with the hash and measured
   * gas. Idempotent retry contract: pass the hash you already broadcast.
   */
  readonly previousMintTxHash?: string | undefined;
}

interface GuardedStepInput {
  readonly port: EvmClmmLivePort;
  readonly nonceManager: EvmSequentialNonceManager;
  readonly chainId: number;
  readonly nativePriceUsd: number;
  readonly maxGasUsd: number | null | undefined;
  readonly isExit: boolean;
  readonly to: Address;
  readonly data: string;
  /** Called with the broadcast hash before the receipt wait (mint only). */
  readonly onBroadcast?: ((txHash: string) => Promise<void>) | undefined;
}

type GuardedStepOutcome =
  | {
      readonly ok: true;
      readonly txHash: string;
      readonly gasPaidUsd: number;
      readonly receipt: EvmTxReceipt;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly txHash: string | null;
      readonly gasPaidUsd: number | null;
      /** A replacement call that mined and consumed the awaited nonce. */
      readonly replacementTxHash: string | null;
      /** Forwarded from the guardrail; `"unknown"` means resync the nonce. */
      readonly submitted: false | "unknown";
      readonly attemptedNonce: number | null;
    };

type GuardedStepFailure = Extract<GuardedStepOutcome, { ok: false }>;

/**
 * Name the exact nonce a failed broadcast may have consumed. The nonce manager
 * resyncs from the chain on the next call, but a caller that only sees a
 * generic send failure can retry a mint that already landed — the attempted
 * nonce is what makes that recovery explicit (pair it with
 * `previousMintTxHash`).
 */
function describeGuardedFailure(
  failure: Extract<Awaited<ReturnType<typeof executeGuardedEvmTransaction>>, { ok: false }>,
): string {
  const base = `${failure.stage}: ${failure.reason}`;
  if (failure.submitted !== "unknown") return base;
  const nonce = failure.nonce === null ? "unknown" : String(failure.nonce);
  return `${base} (broadcast outcome unknown at nonce ${nonce}; resync the nonce and reconcile before retrying)`;
}

async function runGuardedStep(input: GuardedStepInput): Promise<GuardedStepOutcome> {
  const submitted = await executeGuardedEvmTransaction({
    expectedChainId: input.chainId,
    tx: { chainId: input.chainId, to: input.to, data: input.data, valueWei: 0n },
    nativePriceUsd: input.nativePriceUsd,
    maxGasUsd: input.maxGasUsd ?? null,
    isExit: input.isExit,
    nonceManager: input.nonceManager,
    port: input.port,
  });
  if (!submitted.ok) {
    return {
      ok: false,
      reason: describeGuardedFailure(submitted),
      txHash: null,
      gasPaidUsd: null,
      replacementTxHash: null,
      // Machine-readable `submitted`/attempted nonce: only `"unknown"` needs a
      // nonce resync, a pre-broadcast rejection stays `false` with no nonce.
      submitted: submitted.submitted,
      attemptedNonce: submitted.nonce,
    };
  }
  if (input.onBroadcast !== undefined) {
    try {
      await input.onBroadcast(submitted.txHash);
    } catch {
      // Persistence is best-effort at this boundary: the hash is still
      // returned in the outcome so the caller can reconcile it.
    }
  }
  const signerAddress = input.port.signerAddress;
  let receipt: EvmTxReceipt;
  try {
    receipt = await input.port.waitForReceipt(
      submitted.txHash,
      signerAddress === null
        ? undefined
        : {
            from: signerAddress,
            nonce: submitted.nonce,
            to: input.to,
            input: input.data,
            valueWei: 0n,
          },
    );
  } catch (cause) {
    if (cause instanceof EvmReplacementRejectedError) {
      // The nonce was consumed by a different call: the original hash can never
      // mine, so report the replacement's hash and measured gas instead.
      return {
        ok: false,
        reason: `receipt wait failed: transaction ${submitted.txHash} was replaced; ${cause.reason}; replacement ${cause.receipt.transactionHash} mined`,
        txHash: cause.receipt.transactionHash,
        gasPaidUsd: receiptGasUsd(cause.receipt, input.nativePriceUsd, input.chainId),
        replacementTxHash: cause.receipt.transactionHash,
        submitted: false,
        attemptedNonce: null,
      };
    }
    return {
      ok: false,
      reason: `receipt wait failed: ${describeFailure(cause)}`,
      // The hash was broadcast and is known; only its receipt is unreadable, so
      // the gas is unknown (null) and recovers from that hash later. The
      // broadcast itself is not ambiguous, so `submitted` stays false.
      txHash: submitted.txHash,
      gasPaidUsd: null,
      replacementTxHash: null,
      submitted: false,
      attemptedNonce: null,
    };
  }
  const effectiveHash = receipt.transactionHash;
  const gasPaidUsd = receiptGasUsd(receipt, input.nativePriceUsd, input.chainId);
  if (gasPaidUsd === null) {
    return {
      ok: false,
      reason: `transaction ${effectiveHash} confirmed but its gas cost could not be priced (missing L1 data fee or overflowing value); recover it from the receipt`,
      txHash: effectiveHash,
      gasPaidUsd: null,
      replacementTxHash: null,
      submitted: false,
      attemptedNonce: null,
    };
  }
  if (receipt.status !== "success") {
    return {
      ok: false,
      reason: `transaction ${effectiveHash} reverted on chain`,
      txHash: effectiveHash,
      gasPaidUsd,
      replacementTxHash: null,
      submitted: false,
      attemptedNonce: null,
    };
  }
  return { ok: true, txHash: effectiveHash, gasPaidUsd, receipt };
}

/**
 * Gas for a step sequence that stopped at `outcome`: null when nothing landed
 * or when a landed transaction's gas is unknown (never a partial sum that
 * pretends the unknown step cost nothing), else the measured total.
 */
function aggregateFailureGas(
  priorHashes: ReadonlyArray<string>,
  priorGasPaidUsd: number,
  outcome: GuardedStepFailure,
): number | null {
  if (outcome.txHash === null) return priorHashes.length === 0 ? null : priorGasPaidUsd;
  if (outcome.gasPaidUsd === null) return null;
  return priorGasPaidUsd + outcome.gasPaidUsd;
}

interface ApprovalExecution {
  readonly approvals: ReadonlyArray<EvmMicroCanaryApprovalOutcome>;
  readonly txHashes: ReadonlyArray<string>;
  readonly gasPaidUsd: number;
}

async function executeApprovals(
  input: EvmMicroCanaryOpenInput,
  plan: OpenPlan,
): Promise<PlanStep<ApprovalExecution>> {
  const approvals: EvmMicroCanaryApprovalOutcome[] = [];
  const txHashes: string[] = [];
  let gasPaidUsd = 0;
  for (const [index, step] of plan.approveSteps.entries()) {
    const data = plan.approveCalldata[index];
    if (data === undefined) {
      return planFailure("approval-plan", "approval step calldata missing");
    }
    const outcome = await runGuardedStep({
      port: input.port,
      nonceManager: input.nonceManager,
      chainId: plan.context.contracts.chainId,
      nativePriceUsd: input.nativePriceUsd,
      maxGasUsd: input.maxGasUsd,
      isExit: false,
      to: plan.context.settlementAddress,
      data,
    });
    if (!outcome.ok) {
      return failure("approval", outcome.reason, {
        txHashes: outcome.txHash === null ? txHashes : [...txHashes, outcome.txHash],
        gasPaidUsd: aggregateFailureGas(txHashes, gasPaidUsd, outcome),
        replacementTxHash: outcome.replacementTxHash,
        submitted: outcome.submitted,
        attemptedNonce: outcome.attemptedNonce,
      });
    }
    approvals.push({ kind: step.kind, txHash: outcome.txHash, gasPaidUsd: outcome.gasPaidUsd });
    txHashes.push(outcome.txHash);
    gasPaidUsd += outcome.gasPaidUsd;
  }
  return { ok: true, value: { approvals, txHashes, gasPaidUsd } };
}

function ensureSigner(port: EvmClmmLivePort, ownerAddress: string): string | null {
  if (port.signerAddress === null) return "no local EVM signer is configured for live submission";
  if (port.signerAddress.toLowerCase() !== ownerAddress.toLowerCase()) {
    return "ownerAddress does not match the configured local signing account";
  }
  return null;
}

function measureEntryGasGuard(
  input: EvmMicroCanaryOpenInput,
  plan: OpenPlan,
  observedChainId: number,
): EvmMicroCanaryFailure | null {
  const totalUsd = planTotalUsd(plan);
  if (totalUsd === null) return null;
  const measured = validateEvmLiveEntryGuard({
    chain: input.chain,
    observedChainId,
    enabled: input.enabled,
    sizeUsd: input.sizeUsd,
    openPositions: input.openPositions,
    settlementTokenAddress: plan.context.settlementAddress,
    estimatedGasUsd: totalUsd,
    configMaxSizeUsd: input.configMaxSizeUsd,
    configMaxOpenPositions: input.configMaxOpenPositions,
    maxGasUsd: input.maxGasUsd ?? null,
  });
  if (measured.ok) return null;
  return planFailure("guard", `${measured.reason}: ${measured.detail}`);
}

interface RecoveredMint {
  readonly tokenId: bigint;
  readonly amount0: bigint;
  readonly amount1: bigint;
  readonly txHash: string;
  readonly gasPaidUsd: number;
}

/** Read and validate the receipt of a previously broadcast mint. */
async function readRecoveredMint(
  input: EvmMicroCanaryOpenInput,
  context: SettlementContext,
  previous: string,
  owner: Address,
): Promise<PlanStep<RecoveredMint>> {
  const npm = context.contracts.nonfungiblePositionManager;
  let receipt: EvmTxReceipt;
  try {
    receipt = await input.port.waitForReceipt(previous);
  } catch (cause) {
    // The hash may have landed: never mint a second position on an unknown
    // outcome. The hash is reported so the caller can reconcile it.
    return failure(
      "mint",
      `previous mint ${previous} could not be read (${describeFailure(cause)}); refusing to mint a second position`,
      { txHashes: [previous], mintTxHash: previous },
    );
  }
  const txHash = receipt.transactionHash;
  const gasPaidUsd = receiptGasUsd(receipt, input.nativePriceUsd, context.contracts.chainId);
  if (receipt.status !== "success") {
    return failure(
      "mint",
      `previous mint ${txHash} reverted on chain; no position exists — retry without previousMintTxHash`,
      { txHashes: [txHash], gasPaidUsd, mintTxHash: txHash },
    );
  }
  if (gasPaidUsd === null) {
    return failure(
      "mint",
      `previous mint ${txHash} confirmed but its gas cost could not be priced; recover it from the receipt`,
      { txHashes: [txHash], mintTxHash: txHash },
    );
  }
  const tokenId = mintedTokenId(receipt, npm, owner);
  if (tokenId === null) {
    return failure(
      "mint",
      `previous mint ${txHash} confirmed but no ERC-721 Transfer log named a tokenId`,
      { txHashes: [txHash], gasPaidUsd, mintTxHash: txHash },
    );
  }
  const amounts = increaseLiquidityAmounts(receipt, npm, tokenId);
  if (amounts === null) {
    return failure(
      "mint",
      `previous mint ${txHash} confirmed but its IncreaseLiquidity log is missing; cannot reconstruct the deposit`,
      { txHashes: [txHash], gasPaidUsd, mintTxHash: txHash },
    );
  }
  return {
    ok: true,
    value: {
      tokenId,
      amount0: amounts.amount0,
      amount1: amounts.amount1,
      txHash,
      gasPaidUsd,
    },
  };
}

/** Rebuild the open success envelope from the recovered mint + current chain state. */
async function recoveredOpenSuccess(
  input: EvmMicroCanaryOpenInput,
  context: SettlementContext,
  mint: RecoveredMint,
): Promise<PlanStep<EvmMicroCanaryOpenSuccess>> {
  const npm = context.contracts.nonfungiblePositionManager;
  // The mint is already known and paid for: every later failure must still
  // report its hash and measured gas so reconciliation never loses them.
  const recoveredFailure = (stage: EvmMicroCanaryStage, reason: string) =>
    failure(stage, reason, {
      txHashes: [mint.txHash],
      gasPaidUsd: mint.gasPaidUsd,
      mintTxHash: mint.txHash,
    });
  const reads = await readOnlyStep(
    () =>
      Promise.all([
        input.port.readPoolMeta(input.poolAddress),
        input.port.readPoolSlot0(input.poolAddress),
        input.port.readNpmPosition(npm, mint.tokenId),
      ]),
    "reads",
  );
  if (!reads.ok) return recoveredFailure(reads.stage, reads.reason);
  const [pool, slot0, position] = reads.value;
  const canonical = await canonicalPoolFailure(
    input.port,
    context.contracts,
    input.poolAddress,
    pool,
    input.chain,
  );
  if (canonical !== null) return recoveredFailure(canonical.stage, canonical.reason);
  const quoteIsToken0 = resolveQuoteSide(pool, context.settlement);
  if (quoteIsToken0 === null) {
    return recoveredFailure(
      "range",
      `${context.settlement.symbol} is not a pool token; the canary deposits settlement quote only`,
    );
  }
  if (
    position.token0.toLowerCase() !== pool.token0.toLowerCase() ||
    position.token1.toLowerCase() !== pool.token1.toLowerCase() ||
    position.fee !== pool.fee
  ) {
    return recoveredFailure(
      "reads",
      `position ${mint.tokenId} does not belong to pool ${input.poolAddress}`,
    );
  }
  const quoteAmountAtomic = quoteIsToken0 ? mint.amount0 : mint.amount1;
  if (quoteAmountAtomic <= 0n) {
    return recoveredFailure(
      "reads",
      `position ${mint.tokenId} recorded no ${context.settlement.symbol} deposit in its mint receipt`,
    );
  }
  if (position.tickLower >= position.tickUpper) {
    return recoveredFailure("reads", `position ${mint.tokenId} has a collapsed tick range`);
  }
  return {
    ok: true,
    value: {
      ok: true,
      chain: context.settlement.chain,
      chainId: context.contracts.chainId,
      poolAddress: input.poolAddress,
      pool: {
        token0: pool.token0,
        token1: pool.token1,
        fee: pool.fee,
        tickSpacing: pool.tickSpacing,
      },
      settlementToken: {
        symbol: context.settlement.symbol,
        address: context.settlementAddress,
        decimals: context.settlement.decimals,
      },
      quoteIsToken0,
      ownerAddress: input.ownerAddress,
      currentTick: slot0.tick,
      ticks: { tickLower: position.tickLower, tickUpper: position.tickUpper },
      quoteAmountAtomic: quoteAmountAtomic.toString(),
      tokenId: mint.tokenId.toString(),
      mintTxHash: mint.txHash,
      approvalOutcomes: [],
      gasPaidUsd: mint.gasPaidUsd,
      shadow: evmShadowFor(mint.gasPaidUsd, input.paperShadow, input.shadowTolerance),
    },
  };
}

/**
 * Idempotent mint recovery: read the mint an earlier attempt broadcast and
 * rebuild its success envelope from the receipt + chain instead of minting a
 * second position. Every other outcome fails closed, because a hash that is
 * unreadable or reverted cannot prove a position does not exist — except a
 * confirmed revert, which provably minted nothing and says so explicitly.
 */
async function recoverPreviousMint(
  input: EvmMicroCanaryOpenInput,
  context: SettlementContext,
): Promise<PlanStep<EvmMicroCanaryOpenSuccess>> {
  const previous = input.previousMintTxHash;
  if (previous === undefined) return planFailure("input", "previousMintTxHash is required");
  if (!TX_HASH_RE.test(previous)) {
    return planFailure(
      "input",
      `previousMintTxHash "${previous}" is not a 32-byte 0x transaction hash`,
    );
  }
  if (!isEvmAddress(input.ownerAddress)) {
    return planFailure("input", "ownerAddress must be a valid EVM address");
  }
  const mint = await readRecoveredMint(input, context, previous, input.ownerAddress);
  if (!mint.ok) return mint;
  return recoveredOpenSuccess(input, context, mint.value);
}

function validateOpenRequest(
  input: EvmMicroCanaryOpenInput,
): { readonly ok: true; readonly context: SettlementContext } | EvmMicroCanaryFailure {
  if (!Number.isFinite(input.nativePriceUsd) || input.nativePriceUsd <= 0) {
    return planFailure("input", "nativePriceUsd must be finite and > 0");
  }
  const context = resolveSettlementContext(input.chain);
  if (context === null) {
    return planFailure("input", `unsupported chain "${input.chain}"; expected "base" or "bsc"`);
  }
  const signerError = ensureSigner(input.port, input.ownerAddress);
  if (signerError !== null) return planFailure("input", signerError);
  return { ok: true, context };
}

/** Recovery runs before the entry guard: it must work on a disabled/full lane. */
async function maybeRecoverPreviousMint(
  input: EvmMicroCanaryOpenInput,
  context: SettlementContext,
  observedChainId: number,
): Promise<EvmMicroCanaryOpenResult | null> {
  if (input.previousMintTxHash === undefined) return null;
  if (observedChainId !== context.contracts.chainId) {
    return planFailure(
      "guard",
      `observed chain id ${observedChainId} does not match ${input.chain} (${context.contracts.chainId})`,
    );
  }
  const recovered = await recoverPreviousMint(input, context);
  return recovered.ok ? recovered.value : recovered;
}

/**
 * Execute one guarded micro-canary ENTER: entry guard -> single-sided plan ->
 * exact finite approvals -> guarded mint -> receipt -> tokenId. The plan's gas
 * is re-checked against `maxGasUsd` before the first broadcast; every later
 * transaction is re-estimated and capped by the guardrails.
 *
 * Pass `previousMintTxHash` to retry idempotently after a crash: a mint that
 * already landed is recovered (never re-minted), and an unknown outcome fails
 * closed rather than risking a second position.
 */
export async function openMicroCanaryPosition(
  input: EvmMicroCanaryOpenInput,
): Promise<EvmMicroCanaryOpenResult> {
  const request = validateOpenRequest(input);
  if (!request.ok) return request;
  const context = request.context;
  const observedChainId = await readOnlyStep(() => input.port.getChainId(), "chain-read");
  if (!observedChainId.ok) return observedChainId;
  const recovered = await maybeRecoverPreviousMint(input, context, observedChainId.value);
  if (recovered !== null) return recovered;
  const structural = validateEvmLiveEntryGuard({
    chain: input.chain,
    observedChainId: observedChainId.value,
    enabled: input.enabled,
    sizeUsd: input.sizeUsd,
    openPositions: input.openPositions,
    settlementTokenAddress: context.settlementAddress,
    estimatedGasUsd: 0,
    configMaxSizeUsd: input.configMaxSizeUsd,
    configMaxOpenPositions: input.configMaxOpenPositions,
    maxGasUsd: input.maxGasUsd ?? null,
  });
  if (!structural.ok) {
    return planFailure("guard", `${structural.reason}: ${structural.detail}`);
  }
  const plan = await buildOpenPlan({
    chain: input.chain,
    poolAddress: input.poolAddress,
    ownerAddress: input.ownerAddress,
    sizeUsd: input.sizeUsd,
    lowerDropPct: input.lowerDropPct,
    upperDropPct: input.upperDropPct,
    nativePriceUsd: input.nativePriceUsd,
    deadlineSeconds: input.deadlineSeconds,
    port: input.port,
  });
  if (!plan.ok) return plan;
  const gasGuard = measureEntryGasGuard(input, plan.value, observedChainId.value);
  if (gasGuard !== null) return gasGuard;
  return executeOpen(input, plan.value);
}

async function executeOpen(
  input: EvmMicroCanaryOpenInput,
  plan: OpenPlan,
): Promise<EvmMicroCanaryOpenResult> {
  const approvals = await executeApprovals(input, plan);
  if (!approvals.ok) return approvals;
  const mint = await runGuardedStep({
    port: input.port,
    nonceManager: input.nonceManager,
    chainId: plan.context.contracts.chainId,
    nativePriceUsd: input.nativePriceUsd,
    maxGasUsd: input.maxGasUsd,
    isExit: false,
    to: plan.context.contracts.nonfungiblePositionManager,
    data: plan.mintCalldata,
    onBroadcast:
      input.onMintBroadcast === undefined
        ? undefined
        : (txHash) =>
            input.onMintBroadcast?.(txHash, approvals.value.gasPaidUsd) ?? Promise.resolve(),
  });
  if (!mint.ok) {
    const replaced = mint.replacementTxHash !== null;
    return failure("mint", mint.reason, {
      txHashes:
        mint.txHash === null
          ? approvals.value.txHashes
          : [...approvals.value.txHashes, mint.txHash],
      gasPaidUsd: aggregateFailureGas(approvals.value.txHashes, approvals.value.gasPaidUsd, mint),
      // A replacement is a DIFFERENT call: the original mint never landed.
      mintTxHash: replaced ? null : mint.txHash,
      replacementTxHash: mint.replacementTxHash,
      submitted: mint.submitted,
      attemptedNonce: mint.attemptedNonce,
    });
  }
  const tokenId = mintedTokenId(
    mint.receipt,
    plan.context.contracts.nonfungiblePositionManager,
    plan.ownerAddress,
  );
  if (tokenId === null) {
    return failure(
      "mint",
      `mint ${mint.txHash} confirmed but no ERC-721 Transfer log named a tokenId`,
      {
        txHashes: [...approvals.value.txHashes, mint.txHash],
        gasPaidUsd: approvals.value.gasPaidUsd + mint.gasPaidUsd,
        mintTxHash: mint.txHash,
      },
    );
  }
  const consumed = increaseLiquidityAmounts(
    mint.receipt,
    plan.context.contracts.nonfungiblePositionManager,
    tokenId,
  );
  if (consumed === null) {
    return failure(
      "mint",
      `mint ${mint.txHash} confirmed but its IncreaseLiquidity log is missing; cannot measure the deposit`,
      {
        txHashes: [...approvals.value.txHashes, mint.txHash],
        gasPaidUsd: approvals.value.gasPaidUsd + mint.gasPaidUsd,
        mintTxHash: mint.txHash,
      },
    );
  }
  const consumedQuoteAtomic = plan.quoteIsToken0 ? consumed.amount0 : consumed.amount1;
  if (consumedQuoteAtomic <= 0n) {
    return failure(
      "mint",
      `mint ${mint.txHash} confirmed but deposited no ${plan.context.settlement.symbol}`,
      {
        txHashes: [...approvals.value.txHashes, mint.txHash],
        gasPaidUsd: approvals.value.gasPaidUsd + mint.gasPaidUsd,
        mintTxHash: mint.txHash,
      },
    );
  }
  const gasPaidUsd = approvals.value.gasPaidUsd + mint.gasPaidUsd;
  const shadow = evmShadowFor(gasPaidUsd, input.paperShadow, input.shadowTolerance);
  return {
    ok: true,
    chain: plan.context.settlement.chain,
    chainId: plan.context.contracts.chainId,
    poolAddress: plan.poolAddress,
    pool: {
      token0: plan.pool.token0,
      token1: plan.pool.token1,
      fee: plan.pool.fee,
      tickSpacing: plan.pool.tickSpacing,
    },
    settlementToken: {
      symbol: plan.context.settlement.symbol,
      address: plan.context.settlementAddress,
      decimals: plan.context.settlement.decimals,
    },
    quoteIsToken0: plan.quoteIsToken0,
    ownerAddress: plan.ownerAddress,
    currentTick: plan.slot0.tick,
    ticks: plan.ticks,
    quoteAmountAtomic: consumedQuoteAtomic.toString(),
    tokenId: tokenId.toString(),
    mintTxHash: mint.txHash,
    approvalOutcomes: approvals.value.approvals,
    gasPaidUsd,
    shadow,
  };
}

// ---------------------------------------------------------------------------
// Live close (EXIT-sovereign)
// ---------------------------------------------------------------------------

export interface EvmMicroCanaryCloseInput {
  readonly chain: string;
  readonly tokenId: bigint;
  readonly recipientAddress: string;
  /**
   * Live native-asset USD price used to price every exit transaction's gas
   * ceiling. Required: an EXIT is sovereign with respect to entry policy, but
   * not price-free — an unknown price refuses the close instead of closing
   * without a gas cap.
   */
  readonly nativePriceUsd: number;
  readonly port: EvmClmmLivePort;
  readonly nonceManager: EvmSequentialNonceManager;
  readonly maxGasUsd?: number | null | undefined;
  readonly burnEmptyPosition?: boolean | undefined;
  readonly deadlineSeconds?: number | undefined;
  readonly paperShadow?: EvmTradeSnapshot | null | undefined;
  readonly shadowTolerance?: EvmShadowDriftTolerance | undefined;
}

type CloseStepKind = "decrease" | "collect" | "burn";

function closeSteps(
  position: EvmNpmPositionState,
  burnEmpty: boolean,
): ReadonlyArray<CloseStepKind> {
  const steps: CloseStepKind[] = [];
  const hasLiquidity = position.liquidity > 0n;
  const hasOwed = position.tokensOwed0 > 0n || position.tokensOwed1 > 0n;
  if (hasLiquidity) steps.push("decrease");
  if (hasLiquidity || hasOwed) steps.push("collect");
  if (burnEmpty) steps.push("burn");
  return steps;
}

function closeStepCalldata(
  kind: CloseStepKind,
  position: EvmNpmPositionState,
  tokenId: bigint,
  recipient: Address,
  deadline: bigint,
): Hex {
  if (kind === "decrease") {
    return encodeFunctionData({
      abi: NPM_ABI,
      functionName: "decreaseLiquidity",
      args: [{ tokenId, liquidity: position.liquidity, amount0Min: 0n, amount1Min: 0n, deadline }],
    });
  }
  if (kind === "collect") {
    return encodeFunctionData({
      abi: NPM_ABI,
      functionName: "collect",
      args: [{ tokenId, recipient, amount0Max: maxUint128, amount1Max: maxUint128 }],
    });
  }
  return encodeFunctionData({ abi: NPM_ABI, functionName: "burn", args: [tokenId] });
}

/**
 * Execute a guarded EXIT: decrease the full liquidity, collect everything to
 * the recipient and (when requested) burn the emptied NFT. The exit guard has
 * no enabled/size/slot/drift input by construction, so this path is always
 * available for an open position; it does require a native-asset price to
 * price the per-transaction gas ceiling (see `EvmMicroCanaryCloseInput`).
 *
 * Existence and ownership are proven before any transaction: `ownerOf(tokenId)`
 * reverts for a tokenId that was never minted (a `positions()` read alone
 * returns zeros for one), and the NFT must belong to the configured signer —
 * the only account this lane can send the decrease/collect/burn from.
 */
interface CloseRequest {
  readonly context: SettlementContext;
  readonly recipient: Address;
  readonly deadline: bigint;
}

function validateCloseRequest(
  input: EvmMicroCanaryCloseInput,
): { readonly ok: true; readonly value: CloseRequest } | EvmMicroCanaryFailure {
  if (!Number.isFinite(input.nativePriceUsd) || input.nativePriceUsd <= 0) {
    return planFailure("input", "nativePriceUsd must be finite and > 0");
  }
  const context = resolveSettlementContext(input.chain);
  if (context === null) {
    return planFailure("input", `unsupported chain "${input.chain}"; expected "base" or "bsc"`);
  }
  if (!isEvmAddress(input.recipientAddress)) {
    return planFailure("input", "recipientAddress must be a valid EVM address");
  }
  const deadlineSeconds = resolveDeadlineSeconds(input.deadlineSeconds);
  if (deadlineSeconds === null) {
    return planFailure(
      "input",
      `deadlineSeconds must be an integer in [${MIN_DEADLINE_SECONDS}, ${MAX_DEADLINE_SECONDS}]`,
    );
  }
  return {
    ok: true,
    value: {
      context,
      recipient: input.recipientAddress,
      deadline: deadlineEpochSeconds(deadlineSeconds),
    },
  };
}

/**
 * Prove the position exists and belongs to the lane's signer before any
 * transaction: `ownerOf` reverts for a never-minted tokenId, and only the
 * owner can send the decrease/collect/burn.
 */
async function resolveCloseOwnership(
  input: EvmMicroCanaryCloseInput,
  context: SettlementContext,
): Promise<PlanStep<EvmNpmPositionState>> {
  const npm = context.contracts.nonfungiblePositionManager;
  const position = await readOnlyStep(
    () => input.port.readNpmPosition(npm, input.tokenId),
    "reads",
  );
  if (!position.ok) return position;
  const owner = await readOnlyStep(() => input.port.readNpmOwner(npm, input.tokenId), "reads");
  if (!owner.ok) {
    return planFailure(
      "reads",
      `position ${input.tokenId} does not exist on ${npm} (ownerOf reverted)`,
    );
  }
  const signer = input.port.signerAddress;
  if (signer === null) {
    return planFailure("input", "no local EVM signer is configured for live submission");
  }
  if (!isEvmAddress(owner.value) || owner.value.toLowerCase() !== signer.toLowerCase()) {
    return planFailure(
      "guard",
      `position ${input.tokenId} is owned by ${owner.value}, not the configured signer ${signer}; this lane cannot close it`,
    );
  }
  return position;
}

export async function closeMicroCanaryPosition(
  input: EvmMicroCanaryCloseInput,
): Promise<EvmMicroCanaryCloseResult> {
  const request = validateCloseRequest(input);
  if (!request.ok) return request;
  const observedChainId = await readOnlyStep(() => input.port.getChainId(), "chain-read");
  if (!observedChainId.ok) return observedChainId;
  const guard = validateEvmLiveExitGuard({
    chain: input.chain,
    observedChainId: observedChainId.value,
    targetAddress: input.recipientAddress,
  });
  if (!guard.ok) return planFailure("guard", `${guard.reason}: ${guard.detail}`);
  const position = await resolveCloseOwnership(input, request.value.context);
  if (!position.ok) return position;
  return executeClose(
    input,
    request.value.context,
    request.value.recipient,
    position.value,
    closeSteps(position.value, input.burnEmptyPosition === true),
    request.value.deadline,
  );
}

async function executeClose(
  input: EvmMicroCanaryCloseInput,
  context: SettlementContext,
  recipient: Address,
  position: EvmNpmPositionState,
  steps: ReadonlyArray<CloseStepKind>,
  deadline: bigint,
): Promise<EvmMicroCanaryCloseResult> {
  const actions: EvmMicroCanaryCloseAction[] = [];
  const txHashes: string[] = [];
  const receipts: EvmTxReceipt[] = [];
  let gasPaidUsd = 0;
  for (const kind of steps) {
    const outcome = await runGuardedStep({
      port: input.port,
      nonceManager: input.nonceManager,
      chainId: context.contracts.chainId,
      nativePriceUsd: input.nativePriceUsd,
      maxGasUsd: input.maxGasUsd,
      isExit: true,
      to: context.contracts.nonfungiblePositionManager,
      data: closeStepCalldata(kind, position, input.tokenId, recipient, deadline),
    });
    if (!outcome.ok) {
      // Cash already collected before a later step failed stays evidence: a
      // decrease+collect success followed by a burn revert has moved real
      // tokens to the recipient and must not be lost.
      const cashCollected = actions.some((action) => action.kind === "collect")
        ? collectAmounts(receipts, context.contracts.nonfungiblePositionManager, input.tokenId)
        : null;
      return failure(kind, outcome.reason, {
        txHashes: outcome.txHash === null ? txHashes : [...txHashes, outcome.txHash],
        gasPaidUsd: aggregateFailureGas(txHashes, gasPaidUsd, outcome),
        replacementTxHash: outcome.replacementTxHash,
        collected:
          cashCollected === null
            ? null
            : {
                amount0: cashCollected.amount0.toString(),
                amount1: cashCollected.amount1.toString(),
              },
        submitted: outcome.submitted,
        attemptedNonce: outcome.attemptedNonce,
      });
    }
    actions.push({ kind, txHash: outcome.txHash, gasPaidUsd: outcome.gasPaidUsd });
    txHashes.push(outcome.txHash);
    receipts.push(outcome.receipt);
    gasPaidUsd += outcome.gasPaidUsd;
  }
  const shadow = evmShadowFor(gasPaidUsd, input.paperShadow, input.shadowTolerance);
  const collected = collectAmounts(
    receipts,
    context.contracts.nonfungiblePositionManager,
    input.tokenId,
  );
  return {
    ok: true,
    chain: context.settlement.chain,
    chainId: context.contracts.chainId,
    tokenId: input.tokenId.toString(),
    recipientAddress: recipient,
    position: {
      liquidity: position.liquidity.toString(),
      tokensOwed0: position.tokensOwed0.toString(),
      tokensOwed1: position.tokensOwed1.toString(),
    },
    actions,
    gasPaidUsd,
    collected:
      collected === null
        ? null
        : { amount0: collected.amount0.toString(), amount1: collected.amount1.toString() },
    shadow,
  };
}
