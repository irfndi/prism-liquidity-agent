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
 *    nothing: the canary never pays a router or a slippage leg. Both amount
 *    minimums equal their desired amounts, so a price move into the band
 *    reverts the mint instead of filling a partial two-sided position.
 *  - Dry-run and live open share ONE planning path, so the simulation an
 *    operator inspects cannot drift from what the executor submits.
 *  - A mint can only be simulated once the allowance covers the deposit (an
 *    `eth_call` cannot observe a later `approve`), so the plan reports the
 *    mint simulation as deferred while the approval is pending and never
 *    invents its gas.
 *  - EXIT is sovereign: `validateEvmLiveExitGuard` takes no enabled flag, size,
 *    slot or drift input, so a disabled lane or a drifting paper shadow can
 *    never strand an open position.
 */
import { encodeFunctionData, maxUint128, parseAbi, type Address, type Hex } from "viem";
import {
  EVM_LIVE_SETTLEMENT_TOKENS,
  EVM_LIVE_SHADOW_DEFAULT_TOLERANCE,
  EVM_MAX_UINT256,
  compareEvmLiveVsPaperShadow,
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
import { EVM_CLMM_CONTRACTS } from "./evm-viem-port.js";
import type {
  EvmClmmContracts,
  EvmClmmReadPort,
  EvmNpmPositionState,
  EvmPoolMeta,
  EvmPoolSlot0,
  EvmTxLog,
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

// ---------------------------------------------------------------------------
// Pure single-sided range math
// ---------------------------------------------------------------------------

interface BelowSpotTicksInput {
  readonly currentTick: number;
  readonly tickSpacing: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly quoteIsToken0: boolean;
}

interface BelowSpotTicks {
  readonly tickLower: number;
  readonly tickUpper: number;
}

const MIN_TICK = -887_272;
const MAX_TICK = 887_272;
const TICK_BASE = 1.0001;
const MICRO_USD_SCALE = 1_000_000;
const MAX_TOKEN_DECIMALS = 18;
const DEFAULT_DEADLINE_SECONDS = 600;
const MIN_DEADLINE_SECONDS = 30;
const MAX_DEADLINE_SECONDS = 3_600;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ERC721_TRANSFER_TOPIC: Hex =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO_TOPIC: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";

const NPM_ABI = parseAbi([
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) returns (uint256 amount0, uint256 amount1)",
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)",
  "function burn(uint256 tokenId) payable",
]);

function isEvmAddress(value: string): value is Address {
  return EVM_ADDRESS_RE.test(value);
}

function isDropFraction(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value < 1;
}

/** Whole ticks crossed by a `dropPct` fall from spot (strictly negative). */
function dropTickDelta(dropPct: number): number | null {
  const delta = Math.floor(Math.log(1 - dropPct) / Math.log(TICK_BASE));
  return Number.isSafeInteger(delta) && delta < 0 ? delta : null;
}

function alignDown(tick: number, spacing: number): number {
  return Math.floor(tick / spacing) * spacing;
}

function alignUp(tick: number, spacing: number): number {
  return Math.ceil(tick / spacing) * spacing;
}

function strictlyBelow(tick: number, currentTick: number, spacing: number): number {
  let candidate = alignDown(tick, spacing);
  while (candidate >= currentTick) candidate -= spacing;
  return candidate;
}

function strictlyAbove(tick: number, currentTick: number, spacing: number): number {
  let candidate = alignUp(tick, spacing);
  while (candidate <= currentTick) candidate += spacing;
  return candidate;
}

function validateTicks(
  ticks: BelowSpotTicks,
  currentTick: number,
  quoteIsToken0: boolean,
): BelowSpotTicks | null {
  if (ticks.tickLower < MIN_TICK || ticks.tickUpper > MAX_TICK) return null;
  if (ticks.tickLower >= ticks.tickUpper) return null;
  if (quoteIsToken0 ? ticks.tickLower <= currentTick : ticks.tickUpper >= currentTick) return null;
  return ticks;
}

/**
 * Align a `[lowerDropPct, upperDropPct]` band onto `tickSpacing` strictly on
 * the single-sided QUOTE side of the active tick, so the mint deposits only the
 * settlement quote token (zero entry swap).
 *
 * - quote is token1 (USDC on Base, USDT on BSC when it sorts second): the band
 *   sits BELOW spot, so `tickUpper < currentTick`;
 * - quote is token0: the band mirrors ABOVE spot, so `tickLower > currentTick`.
 *
 * Returns null (fail closed) for non-finite / out-of-range ticks, a crossing or
 * collapsed band, an invalid spacing or drop fractions.
 */
function belowSpotInputsValid(input: BelowSpotTicksInput): boolean {
  if (
    !Number.isSafeInteger(input.currentTick) ||
    input.currentTick < MIN_TICK ||
    input.currentTick > MAX_TICK
  ) {
    return false;
  }
  if (!Number.isSafeInteger(input.tickSpacing) || input.tickSpacing <= 0) return false;
  if (!isDropFraction(input.lowerDropPct) || !isDropFraction(input.upperDropPct)) return false;
  return input.upperDropPct < input.lowerDropPct;
}

export function computeBelowSpotSingleSidedTicks(
  input: BelowSpotTicksInput,
): BelowSpotTicks | null {
  if (!belowSpotInputsValid(input)) return null;
  const farDelta = dropTickDelta(input.lowerDropPct);
  const nearDelta = dropTickDelta(input.upperDropPct);
  if (farDelta === null || nearDelta === null) return null;
  const spacing = input.tickSpacing;
  const currentTick = input.currentTick;
  if (input.quoteIsToken0) {
    // Mirrored above spot: the deeper drop is the HIGHER price edge, so the far
    // distance maps to tickUpper and the near distance to tickLower.
    return validateTicks(
      {
        tickLower: strictlyAbove(currentTick - nearDelta, currentTick, spacing),
        tickUpper: strictlyAbove(currentTick - farDelta, currentTick, spacing),
      },
      currentTick,
      true,
    );
  }
  return validateTicks(
    {
      tickLower: strictlyBelow(currentTick + farDelta, currentTick, spacing),
      tickUpper: strictlyBelow(currentTick + nearDelta, currentTick, spacing),
    },
    currentTick,
    false,
  );
}

// ---------------------------------------------------------------------------
// Settlement context, amounts and deadlines
// ---------------------------------------------------------------------------

interface SettlementContext {
  readonly settlement: EvmSettlementTokenDescriptor;
  readonly settlementAddress: Address;
  readonly contracts: EvmClmmContracts;
}

function settlementContextFor(
  chain: string,
  settlement: EvmSettlementTokenDescriptor,
): SettlementContext | null {
  if (!isEvmAddress(settlement.address)) return null;
  if (chain === "base") {
    return {
      settlement,
      settlementAddress: settlement.address,
      contracts: EVM_CLMM_CONTRACTS.base,
    };
  }
  if (chain === "bsc") {
    return { settlement, settlementAddress: settlement.address, contracts: EVM_CLMM_CONTRACTS.bsc };
  }
  return null;
}

function resolveSettlementContext(chain: string): SettlementContext | null {
  if (chain === "base") {
    return settlementContextFor(chain, EVM_LIVE_SETTLEMENT_TOKENS.base);
  }
  if (chain === "bsc") {
    return settlementContextFor(chain, EVM_LIVE_SETTLEMENT_TOKENS.bsc);
  }
  return null;
}

function toAtomicAmount(sizeUsd: number, decimals: number): bigint | null {
  if (!Number.isFinite(sizeUsd) || sizeUsd <= 0) return null;
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) return null;
  const microUsd = Math.round(sizeUsd * MICRO_USD_SCALE);
  if (!Number.isSafeInteger(microUsd) || microUsd <= 0) return null;
  if (decimals >= 6) return BigInt(microUsd) * 10n ** BigInt(decimals - 6);
  const scaled = BigInt(microUsd) / 10n ** BigInt(6 - decimals);
  return scaled > 0n ? scaled : null;
}

function weiToUsd(wei: bigint, nativePriceUsd: number | null): number | null {
  if (nativePriceUsd === null || !Number.isFinite(nativePriceUsd) || nativePriceUsd <= 0) {
    return null;
  }
  const usd = (Number(wei) / 1e18) * nativePriceUsd;
  return Number.isFinite(usd) && usd >= 0 ? usd : null;
}

function receiptGasUsd(receipt: EvmTxReceipt, nativePriceUsd: number): number {
  const usd = weiToUsd(receipt.gasUsed * receipt.effectiveGasPriceWei, nativePriceUsd);
  if (usd === null) throw new Error("gas cost overflowed a finite USD value");
  return usd;
}

function resolveDeadlineSeconds(value: number | undefined): number | null {
  if (value === undefined) return DEFAULT_DEADLINE_SECONDS;
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_DEADLINE_SECONDS ||
    value > MAX_DEADLINE_SECONDS
  ) {
    return null;
  }
  return value;
}

function deadlineEpochSeconds(seconds: number): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + seconds);
}

function describeFailure(cause: unknown): string {
  return cause instanceof Error ? cause.message : "non-Error thrown";
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

type EvmMicroCanaryPlanStage =
  | "input"
  | "chain-read"
  | "guard"
  | "reads"
  | "range"
  | "funding"
  | "approval-plan"
  | "simulation";

type EvmMicroCanaryExecutionStage = "approval" | "mint" | "decrease" | "collect" | "burn";

interface EvmMicroCanaryFailure {
  readonly ok: false;
  readonly stage: EvmMicroCanaryPlanStage | EvmMicroCanaryExecutionStage;
  readonly reason: string;
  /** Broadcast hashes, in submission order. */
  readonly txHashes: ReadonlyArray<string>;
  /** Gas confirmed so far; null when nothing landed. */
  readonly gasPaidUsd: number | null;
}

interface EvmMicroCanarySettlementView {
  readonly symbol: string;
  readonly address: string;
  readonly decimals: number;
}

interface EvmMicroCanaryPoolView {
  readonly token0: string;
  readonly token1: string;
  readonly fee: number;
  readonly tickSpacing: number;
}

interface EvmMicroCanaryApproveStepView {
  readonly kind: "reset-zero" | "exact-approve";
  readonly amountAtomic: string;
}

interface EvmMicroCanaryGasView {
  /** Approve-step gas priced in USD; null when the native price is unknown. */
  readonly approvalUsd: number | null;
  /** Mint gas priced in USD; null when deferred or the native price is unknown. */
  readonly mintUsd: number | null;
  /** approvalUsd + mintUsd; null unless both are known. */
  readonly totalUsd: number | null;
  /** Total gas in wei for the measurable steps; null when the mint is deferred. */
  readonly totalWei: string | null;
  readonly nativeBalanceWei: string;
  readonly mintSimulationDeferred: boolean;
}

interface EvmMicroCanaryDryRunSuccess {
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
  readonly approve: {
    readonly requiredAtomic: string;
    readonly zeroResetRequired: boolean;
    readonly steps: ReadonlyArray<EvmMicroCanaryApproveStepView>;
  };
  readonly gas: EvmMicroCanaryGasView;
  readonly gasCapEvaluated: boolean;
  readonly guard: {
    readonly effectiveMaxSizeUsd: number;
    readonly effectiveMaxOpenPositions: number;
    readonly maxGasUsd: number;
  };
  readonly warnings: ReadonlyArray<string>;
}

type EvmMicroCanaryDryRunResult =
  | EvmMicroCanaryDryRunSuccess
  | {
      readonly ok: false;
      readonly stage: EvmMicroCanaryFailure["stage"];
      readonly reason: string;
    };

interface EvmMicroCanaryApprovalOutcome {
  readonly kind: "reset-zero" | "exact-approve";
  readonly txHash: string;
  readonly gasPaidUsd: number;
}

interface EvmMicroCanaryOpenSuccess {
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
  readonly approvals: ReadonlyArray<EvmMicroCanaryApprovalOutcome>;
  readonly gasPaidUsd: number;
  readonly shadow: EvmShadowDriftComparison | null;
}

type EvmMicroCanaryOpenResult = EvmMicroCanaryOpenSuccess | EvmMicroCanaryFailure;

interface EvmMicroCanaryCloseAction {
  readonly kind: "decrease" | "collect" | "burn";
  readonly txHash: string;
  readonly gasPaidUsd: number;
}

interface EvmMicroCanaryCloseSuccess {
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
  readonly shadow: EvmShadowDriftComparison | null;
}

type EvmMicroCanaryCloseResult = EvmMicroCanaryCloseSuccess | EvmMicroCanaryFailure;

type PlanStep<T> = { readonly ok: true; readonly value: T } | EvmMicroCanaryFailure;

function planFailure(stage: EvmMicroCanaryPlanStage, reason: string): EvmMicroCanaryFailure {
  return { ok: false, stage, reason, txHashes: [], gasPaidUsd: null };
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
  readonly revertReason: string | null;
  readonly gasLimit: bigint;
}

interface PlanGas {
  readonly approvalSimulations: ReadonlyArray<PlanSimulationStep>;
  readonly mintSimulation: PlanSimulationStep | null;
  readonly approvalGasWei: bigint;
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
  readonly mintSimulation: PlanSimulationStep | null;
  readonly approvalGasWei: bigint;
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

function singleSidedAmounts(quoteIsToken0: boolean, quoteAmountAtomic: bigint) {
  return quoteIsToken0
    ? { amount0Desired: quoteAmountAtomic, amount1Desired: 0n }
    : { amount0Desired: 0n, amount1Desired: quoteAmountAtomic };
}

function encodeMintCalldata(input: {
  readonly pool: EvmPoolMeta;
  readonly ticks: BelowSpotTicks;
  readonly ownerAddress: Address;
  readonly deadline: bigint;
  readonly amount0Desired: bigint;
  readonly amount1Desired: bigint;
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
        // Exact single-sided fill or revert: a price move into the band would
        // otherwise mint a partial two-sided position from one funded leg.
        amount0Min: input.amount0Desired,
        amount1Min: input.amount1Desired,
        recipient: input.ownerAddress,
        deadline: input.deadline,
      },
    ],
  });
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
  const amounts = singleSidedAmounts(quoteIsToken0, header.quoteAmountAtomic);
  const mintCalldata = encodeMintCalldata({
    pool,
    ticks,
    ownerAddress: header.ownerAddress,
    deadline: header.deadline,
    amount0Desired: amounts.amount0Desired,
    amount1Desired: amounts.amount1Desired,
  });
  return { ok: true, value: { pool, slot0, quoteIsToken0, ticks, ...amounts, mintCalldata } };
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
    return { kind, ok: false, revertReason: simulated.revertReason, gasLimit: 0n };
  }
  const gasLimit = await port.estimateGas(request);
  return { kind, ok: true, revertReason: null, gasLimit };
}

async function simulateApprovals(
  header: PlanHeader,
  input: OpenPlanInput,
  approval: ApprovalPlan,
): Promise<ReadonlyArray<PlanSimulationStep>> {
  const steps: PlanSimulationStep[] = [];
  for (const [index, step] of approval.steps.entries()) {
    const data = approval.calldata[index];
    if (data === undefined) throw new Error("approval step calldata missing");
    steps.push(
      await simulateStep(
        input.port,
        header.context.contracts.chainId,
        header.context.settlementAddress,
        data,
        step.kind,
      ),
    );
  }
  return steps;
}

function sumGasWei(steps: ReadonlyArray<PlanSimulationStep>): bigint {
  return steps.reduce((sum, step) => sum + step.gasLimit, 0n);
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
  const reverted = approvalSimulations.value.find((step) => !step.ok);
  if (reverted !== undefined) {
    return planFailure(
      "simulation",
      `approve simulation reverted: ${reverted.revertReason ?? "unknown reason"}`,
    );
  }
  const gasPriceWei = await readOnlyStep(() => input.port.getGasPriceWei(), "simulation");
  if (!gasPriceWei.ok) return gasPriceWei;
  const approvalGasWei = sumGasWei(approvalSimulations.value) * gasPriceWei.value;
  const allowanceCovers = funding.approval.allowanceAtomic >= header.quoteAmountAtomic;
  if (!allowanceCovers) {
    return {
      ok: true,
      value: {
        approvalSimulations: approvalSimulations.value,
        mintSimulation: null,
        approvalGasWei,
        mintGasWei: null,
      },
    };
  }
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
  return {
    ok: true,
    value: {
      approvalSimulations: approvalSimulations.value,
      mintSimulation: mint.value,
      approvalGasWei,
      mintGasWei: mint.value.gasLimit * gasPriceWei.value,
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
      mintSimulation: gas.value.mintSimulation,
      approvalGasWei: gas.value.approvalGasWei,
      mintGasWei: gas.value.mintGasWei,
      approvalUsd: weiToUsd(gas.value.approvalGasWei, input.nativePriceUsd),
      mintUsd:
        gas.value.mintGasWei === null ? null : weiToUsd(gas.value.mintGasWei, input.nativePriceUsd),
    },
  };
}

function planTotalWei(plan: OpenPlan): bigint | null {
  if (plan.mintGasWei === null) return null;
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
    approve: {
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
    return { ok: false, stage: "guard", reason: `${measured.reason}: ${measured.detail}` };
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
    return { ok: false, stage: "input", reason: `unsupported chain "${input.chain}"` };
  }
  const observedChainId = await readOnlyStep(() => input.port.getChainId(), "chain-read");
  if (!observedChainId.ok)
    return { ok: false, stage: "chain-read", reason: observedChainId.reason };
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
  if (!guard.ok) return { ok: false, stage: "guard", reason: `${guard.reason}: ${guard.detail}` };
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
  if (!plan.ok) return { ok: false, stage: plan.stage, reason: plan.reason };
  return finalizeDryRun(input, plan.value, guard, nativePriceUsd);
}

// ---------------------------------------------------------------------------
// Live open
// ---------------------------------------------------------------------------

interface EvmMicroCanaryOpenInput {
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
  readonly maxGasUsd?: number | null | undefined;
  readonly deadlineSeconds?: number | undefined;
  readonly port: EvmClmmLivePort;
  readonly nonceManager: EvmSequentialNonceManager;
  readonly paperShadow?: EvmTradeSnapshot | null | undefined;
  readonly shadowTolerance?: EvmShadowDriftTolerance | undefined;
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
    };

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
      reason: `${submitted.stage}: ${submitted.reason}`,
      txHash: null,
      gasPaidUsd: null,
    };
  }
  let receipt: EvmTxReceipt;
  try {
    receipt = await input.port.waitForReceipt(submitted.txHash);
  } catch (cause) {
    return {
      ok: false,
      reason: `receipt wait failed: ${describeFailure(cause)}`,
      txHash: submitted.txHash,
      gasPaidUsd: null,
    };
  }
  const gasPaidUsd = receiptGasUsd(receipt, input.nativePriceUsd);
  if (receipt.status !== "success") {
    return {
      ok: false,
      reason: `transaction ${submitted.txHash} reverted on chain`,
      txHash: submitted.txHash,
      gasPaidUsd,
    };
  }
  return { ok: true, txHash: submitted.txHash, gasPaidUsd, receipt };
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
      return {
        ok: false,
        stage: "approval",
        reason: outcome.reason,
        txHashes: outcome.txHash === null ? txHashes : [...txHashes, outcome.txHash],
        gasPaidUsd: txHashes.length === 0 ? null : gasPaidUsd + (outcome.gasPaidUsd ?? 0),
      };
    }
    approvals.push({ kind: step.kind, txHash: outcome.txHash, gasPaidUsd: outcome.gasPaidUsd });
    txHashes.push(outcome.txHash);
    gasPaidUsd += outcome.gasPaidUsd;
  }
  return { ok: true, value: { approvals, txHashes, gasPaidUsd } };
}

function isMintTransfer(log: EvmTxLog, npm: string, recipientTopic: string): boolean {
  if (log.address.toLowerCase() !== npm) return false;
  if (log.topics.length < 3) return false;
  if (log.topics[0]?.toLowerCase() !== ERC721_TRANSFER_TOPIC) return false;
  if (log.topics[1]?.toLowerCase() !== ZERO_TOPIC) return false;
  return log.topics[2]?.toLowerCase() === recipientTopic;
}

function tokenIdFromLog(log: EvmTxLog): bigint | null {
  // ERC-721 indexes tokenId, so it is topics[3]; tolerate a non-indexed
  // encoder that appends it as the first data word instead.
  const topic = log.topics[3];
  if (topic !== undefined) return BigInt(topic);
  if (log.data.length < 66) return null;
  return BigInt(`0x${log.data.slice(2, 66)}`);
}

function mintedTokenId(
  receipt: EvmTxReceipt,
  npmAddress: Address,
  recipient: Address,
): bigint | null {
  const npm = npmAddress.toLowerCase();
  const recipientTopic = `0x${recipient.slice(2).toLowerCase().padStart(64, "0")}`;
  for (const log of receipt.logs) {
    if (!isMintTransfer(log, npm, recipientTopic)) continue;
    return tokenIdFromLog(log);
  }
  return null;
}

function shadowFor(
  gasPaidUsd: number,
  paperShadow: EvmTradeSnapshot | null | undefined,
  tolerance: EvmShadowDriftTolerance | undefined,
): EvmShadowDriftComparison | null {
  if (paperShadow === null || paperShadow === undefined) return null;
  return compareEvmLiveVsPaperShadow(
    // Only gas is measurable at the open/close boundary: no fill price, fees or
    // net PnL exist yet, and a fabricated zero would fake a healthy drift.
    { fillPriceUsd: null, gasUsd: gasPaidUsd, feesUsd: null, netPnlUsd: null },
    paperShadow,
    tolerance ?? EVM_LIVE_SHADOW_DEFAULT_TOLERANCE,
  );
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

/**
 * Execute one guarded micro-canary ENTER: entry guard -> single-sided plan ->
 * exact finite approvals -> guarded mint -> receipt -> tokenId. The plan's gas
 * is re-checked against `maxGasUsd` before the first broadcast; every later
 * transaction is re-estimated and capped by the guardrails.
 */
export async function openMicroCanaryPosition(
  input: EvmMicroCanaryOpenInput,
): Promise<EvmMicroCanaryOpenResult> {
  if (!Number.isFinite(input.nativePriceUsd) || input.nativePriceUsd <= 0) {
    return planFailure("input", "nativePriceUsd must be finite and > 0");
  }
  const context = resolveSettlementContext(input.chain);
  if (context === null) {
    return planFailure("input", `unsupported chain "${input.chain}"; expected "base" or "bsc"`);
  }
  const signerError = ensureSigner(input.port, input.ownerAddress);
  if (signerError !== null) return planFailure("input", signerError);
  const observedChainId = await readOnlyStep(() => input.port.getChainId(), "chain-read");
  if (!observedChainId.ok) return observedChainId;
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
  });
  if (!mint.ok) {
    return {
      ok: false,
      stage: "mint",
      reason: mint.reason,
      txHashes:
        mint.txHash === null
          ? approvals.value.txHashes
          : [...approvals.value.txHashes, mint.txHash],
      gasPaidUsd: approvals.value.gasPaidUsd + (mint.gasPaidUsd ?? 0),
    };
  }
  const tokenId = mintedTokenId(
    mint.receipt,
    plan.context.contracts.nonfungiblePositionManager,
    plan.ownerAddress,
  );
  if (tokenId === null) {
    return {
      ok: false,
      stage: "mint",
      reason: `mint ${mint.txHash} confirmed but no ERC-721 Transfer log named a tokenId`,
      txHashes: [...approvals.value.txHashes, mint.txHash],
      gasPaidUsd: approvals.value.gasPaidUsd + mint.gasPaidUsd,
    };
  }
  const gasPaidUsd = approvals.value.gasPaidUsd + mint.gasPaidUsd;
  const shadow = shadowFor(gasPaidUsd, input.paperShadow, input.shadowTolerance);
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
    quoteAmountAtomic: plan.quoteAmountAtomic.toString(),
    tokenId: tokenId.toString(),
    mintTxHash: mint.txHash,
    approvals: approvals.value.approvals,
    gasPaidUsd,
    shadow,
  };
}

// ---------------------------------------------------------------------------
// Live close (EXIT-sovereign)
// ---------------------------------------------------------------------------

interface EvmMicroCanaryCloseInput {
  readonly chain: string;
  readonly tokenId: bigint;
  readonly recipientAddress: string;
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
 * available for an open position.
 */
export async function closeMicroCanaryPosition(
  input: EvmMicroCanaryCloseInput,
): Promise<EvmMicroCanaryCloseResult> {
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
  const recipient = input.recipientAddress;
  const deadlineSeconds = resolveDeadlineSeconds(input.deadlineSeconds);
  if (deadlineSeconds === null) {
    return planFailure(
      "input",
      `deadlineSeconds must be an integer in [${MIN_DEADLINE_SECONDS}, ${MAX_DEADLINE_SECONDS}]`,
    );
  }
  const observedChainId = await readOnlyStep(() => input.port.getChainId(), "chain-read");
  if (!observedChainId.ok) return observedChainId;
  const guard = validateEvmLiveExitGuard({
    chain: input.chain,
    observedChainId: observedChainId.value,
    targetAddress: input.recipientAddress,
  });
  if (!guard.ok) return planFailure("guard", `${guard.reason}: ${guard.detail}`);
  const position = await readOnlyStep(
    () => input.port.readNpmPosition(context.contracts.nonfungiblePositionManager, input.tokenId),
    "reads",
  );
  if (!position.ok) return position;
  const deadline = deadlineEpochSeconds(deadlineSeconds);
  return executeClose(
    input,
    context,
    recipient,
    position.value,
    closeSteps(position.value, input.burnEmptyPosition === true),
    deadline,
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
      return {
        ok: false,
        stage: kind,
        reason: outcome.reason,
        txHashes: outcome.txHash === null ? txHashes : [...txHashes, outcome.txHash],
        gasPaidUsd: txHashes.length === 0 ? null : gasPaidUsd + (outcome.gasPaidUsd ?? 0),
      };
    }
    actions.push({ kind, txHash: outcome.txHash, gasPaidUsd: outcome.gasPaidUsd });
    txHashes.push(outcome.txHash);
    gasPaidUsd += outcome.gasPaidUsd;
  }
  const shadow = shadowFor(gasPaidUsd, input.paperShadow, input.shadowTolerance);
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
    shadow,
  };
}
