/**
 * Pure, fail-closed EVM live micro-canary execution guardrails.
 *
 * Wave 9B wraps every Base / BSC CLMM transaction in this module. There is no
 * signer, no RPC client, no database access and no `viem` dependency: callers
 * inject an `EvmTxExecutionPort` plus a sequential nonce manager, so every
 * decision here is deterministic and testable.
 *
 * Invariants:
 *  - ENTER is capped at the absolute micro-canary ceiling ($20 / 1 open
 *    position) even when configuration asks for more; every rejection carries
 *    a closed reason code.
 *  - EXIT sovereignty is structural: `validateEvmLiveExitGuard` has no size,
 *    slot, enabled-flag or shadow-drift input, so a flag toggle or a failed
 *    entry gate can never strand an open position.
 *  - ERC-20 approvals are exact and finite. `EVM_MAX_UINT256` itself is
 *    rejected, and USDT-style tokens get the required zero-reset step.
 *  - One nonce manager per (chainId, owner): a submitted transaction advances
 *    the counter, a `submitted: false` attempt does not, and an ambiguous
 *    broadcast invalidates the local counter so the next attempt resyncs from
 *    the chain's pending count.
 *  - `eth_call` simulation and the gas cap run BEFORE a nonce is reserved, so
 *    a reverted or over-cap transaction can never create a nonce gap.
 *  - Shadow drift never fabricates a zero: an unmeasurable leg is `null` and
 *    marks the comparison `incomplete`.
 */

export type EvmLiveChainKey = "base" | "bsc";

export interface EvmSettlementTokenDescriptor {
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  readonly symbol: "USDC" | "USDT";
  readonly address: string;
  readonly decimals: number;
  readonly requiresZeroResetApprove: boolean;
}

/**
 * Canonical settlement quotes. Base USDC is a standard ERC-20; BSC USDT is the
 * non-standard token that reverts on a non-zero -> non-zero `approve()`, so it
 * needs the zero-reset step before every exact approval.
 */
export const EVM_LIVE_SETTLEMENT_TOKENS: Readonly<
  Record<EvmLiveChainKey, EvmSettlementTokenDescriptor>
> = Object.freeze({
  base: Object.freeze({
    chain: "base",
    chainId: 8453,
    symbol: "USDC",
    address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    decimals: 6,
    requiresZeroResetApprove: false,
  }),
  bsc: Object.freeze({
    chain: "bsc",
    chainId: 56,
    symbol: "USDT",
    address: "0x55d398326f99059ff775485246999027b3197955",
    decimals: 18,
    requiresZeroResetApprove: true,
  }),
});

/** Absolute micro-canary ceiling; configuration can only tighten it. */
export const EVM_LIVE_HARD_MAX_SIZE_USD = 20;

/** Absolute open-position ceiling; configuration can only tighten it. */
export const EVM_LIVE_HARD_MAX_OPEN_POSITIONS = 1;

/** Default per-transaction gas ceiling for entries, USD. */
export const EVM_LIVE_DEFAULT_MAX_GAS_USD = 0.5;

/** The maximum unsigned 256-bit integer; the value itself is never approvable. */
export const EVM_MAX_UINT256 = (1n << 256n) - 1n;

const EVM_LIVE_EXIT_MIN_GAS_CEILING_USD = 2.5;
const UINT256_HEX_WIDTH = 64;
const ERC20_APPROVE_SELECTOR = "0x095ea7b3";
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function normalizeAddress(input: string): string | null {
  const trimmed = input.trim();
  if (!EVM_ADDRESS_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  return lower === ZERO_ADDRESS ? null : lower;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return value != null && Number.isFinite(value);
}

function isFinitePositive(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isFiniteNonNegative(value: number | null | undefined): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeSafeInteger(value: number | null | undefined): value is number {
  return value != null && Number.isSafeInteger(value) && value >= 0;
}

function resolveChainKey(input: string): EvmLiveChainKey | null {
  if (input === "base") return "base";
  if (input === "bsc") return "bsc";
  return null;
}

function isSupportedChainId(chainId: number): boolean {
  return (
    chainId === EVM_LIVE_SETTLEMENT_TOKENS.base.chainId ||
    chainId === EVM_LIVE_SETTLEMENT_TOKENS.bsc.chainId
  );
}

function describeFailure(cause: unknown): string {
  return cause instanceof Error ? cause.message : "non-Error thrown";
}

// ---------------------------------------------------------------------------
// Entry / exit policy
// ---------------------------------------------------------------------------

export type EvmLiveEntryGuardRejectionReason =
  | "invalid-chain"
  | "chain-id-mismatch"
  | "guard-disabled"
  | "invalid-config"
  | "invalid-size"
  | "size-exceeds-cap"
  | "invalid-open-positions"
  | "slot-cap-reached"
  | "settlement-token-mismatch"
  | "gas-unknown"
  | "gas-exceeds-cap";

export interface EvmLiveEntryGuardInput {
  /** Runtime value from configuration; validated, never trusted. */
  readonly chain: string;
  readonly observedChainId: number;
  readonly enabled: boolean;
  readonly sizeUsd: number;
  readonly openPositions: number;
  readonly settlementTokenAddress: string;
  readonly estimatedGasUsd: number | null | undefined;
  /** Lane configuration; required so a missing cap cannot silently widen. */
  readonly configMaxSizeUsd?: number | null | undefined;
  readonly configMaxOpenPositions?: number | null | undefined;
  readonly maxGasUsd?: number | null | undefined;
}

interface EvmLiveEntryGuardApproved {
  readonly ok: true;
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  readonly settlementToken: EvmSettlementTokenDescriptor;
  readonly effectiveMaxSizeUsd: number;
  readonly effectiveMaxOpenPositions: number;
  readonly maxGasUsd: number;
}

interface EvmLiveEntryGuardRejected {
  readonly ok: false;
  readonly reason: EvmLiveEntryGuardRejectionReason;
  readonly detail: string;
}

export type EvmLiveEntryGuardResult = EvmLiveEntryGuardApproved | EvmLiveEntryGuardRejected;

interface EntryChainApproved {
  readonly ok: true;
  readonly chain: EvmLiveChainKey;
  readonly descriptor: EvmSettlementTokenDescriptor;
}

function entryRejected(
  reason: EvmLiveEntryGuardRejectionReason,
  detail: string,
): EvmLiveEntryGuardRejected {
  return { ok: false, reason, detail };
}

function checkEntryChain(
  input: EvmLiveEntryGuardInput,
): EntryChainApproved | EvmLiveEntryGuardRejected {
  const chain = resolveChainKey(input.chain);
  if (chain === null) {
    return entryRejected(
      "invalid-chain",
      `unsupported chain "${input.chain}"; expected "base" or "bsc"`,
    );
  }
  const descriptor = EVM_LIVE_SETTLEMENT_TOKENS[chain];
  if (
    !Number.isSafeInteger(input.observedChainId) ||
    input.observedChainId !== descriptor.chainId
  ) {
    return entryRejected(
      "chain-id-mismatch",
      `observed chain id ${String(input.observedChainId)} does not match ${chain} (${descriptor.chainId})`,
    );
  }
  if (input.enabled !== true) {
    return entryRejected(
      "guard-disabled",
      `EVM live entries are disabled for ${chain}; an open position may still exit`,
    );
  }
  return { ok: true, chain, descriptor };
}

interface EntrySizingApproved {
  readonly ok: true;
  readonly effectiveMaxSizeUsd: number;
}

function checkEntrySizing(
  input: EvmLiveEntryGuardInput,
): EntrySizingApproved | EvmLiveEntryGuardRejected {
  const configuredMaxSizeUsd = input.configMaxSizeUsd;
  if (!isFinitePositive(configuredMaxSizeUsd)) {
    return entryRejected("invalid-config", "configMaxSizeUsd must be finite and > 0");
  }
  const effectiveMaxSizeUsd = Math.min(configuredMaxSizeUsd, EVM_LIVE_HARD_MAX_SIZE_USD);
  if (!isFinitePositive(input.sizeUsd)) {
    return entryRejected("invalid-size", "sizeUsd must be finite and > 0");
  }
  if (input.sizeUsd > effectiveMaxSizeUsd) {
    return entryRejected(
      "size-exceeds-cap",
      `sizeUsd $${input.sizeUsd} exceeds the effective cap $${effectiveMaxSizeUsd} (hard cap $${EVM_LIVE_HARD_MAX_SIZE_USD})`,
    );
  }
  return { ok: true, effectiveMaxSizeUsd };
}

interface EntrySlotsApproved {
  readonly ok: true;
  readonly effectiveMaxOpenPositions: number;
}

function checkEntrySlots(
  input: EvmLiveEntryGuardInput,
): EntrySlotsApproved | EvmLiveEntryGuardRejected {
  const configuredMaxOpenPositions = input.configMaxOpenPositions;
  if (!isNonNegativeSafeInteger(configuredMaxOpenPositions)) {
    return entryRejected(
      "invalid-config",
      "configMaxOpenPositions must be a non-negative safe integer",
    );
  }
  const effectiveMaxOpenPositions = Math.min(
    configuredMaxOpenPositions,
    EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  );
  if (!isNonNegativeSafeInteger(input.openPositions)) {
    return entryRejected(
      "invalid-open-positions",
      "openPositions must be a non-negative safe integer",
    );
  }
  if (input.openPositions >= effectiveMaxOpenPositions) {
    return entryRejected(
      "slot-cap-reached",
      `openPositions ${input.openPositions} reaches the effective cap ${effectiveMaxOpenPositions} (hard cap ${EVM_LIVE_HARD_MAX_OPEN_POSITIONS})`,
    );
  }
  return { ok: true, effectiveMaxOpenPositions };
}

function checkEntrySettlement(
  input: EvmLiveEntryGuardInput,
  descriptor: EvmSettlementTokenDescriptor,
): { readonly ok: true } | EvmLiveEntryGuardRejected {
  if (normalizeAddress(input.settlementTokenAddress) !== descriptor.address) {
    return entryRejected(
      "settlement-token-mismatch",
      `${descriptor.chain} requires settlement token ${descriptor.symbol} (${descriptor.address})`,
    );
  }
  return { ok: true };
}

interface EntryGasApproved {
  readonly ok: true;
  readonly maxGasUsd: number;
}

function checkEntryGas(
  input: EvmLiveEntryGuardInput,
): EntryGasApproved | EvmLiveEntryGuardRejected {
  const maxGasUsd = input.maxGasUsd ?? EVM_LIVE_DEFAULT_MAX_GAS_USD;
  if (!isFinitePositive(maxGasUsd)) {
    return entryRejected("gas-unknown", "maxGasUsd must be finite and > 0");
  }
  if (!isFiniteNonNegative(input.estimatedGasUsd)) {
    return entryRejected("gas-unknown", "estimatedGasUsd must be finite and >= 0");
  }
  if (input.estimatedGasUsd > maxGasUsd) {
    return entryRejected(
      "gas-exceeds-cap",
      `estimatedGasUsd $${input.estimatedGasUsd} exceeds $${maxGasUsd}`,
    );
  }
  return { ok: true, maxGasUsd };
}

/**
 * Validate a new live micro-canary ENTER against every hard cap. Rejections are
 * closed reason codes; a missing, non-finite, negative or non-positive input
 * never passes.
 */
export function validateEvmLiveEntryGuard(input: EvmLiveEntryGuardInput): EvmLiveEntryGuardResult {
  const chain = checkEntryChain(input);
  if (!chain.ok) return chain;
  const sizing = checkEntrySizing(input);
  if (!sizing.ok) return sizing;
  const slots = checkEntrySlots(input);
  if (!slots.ok) return slots;
  const settlement = checkEntrySettlement(input, chain.descriptor);
  if (!settlement.ok) return settlement;
  const gas = checkEntryGas(input);
  if (!gas.ok) return gas;
  return {
    ok: true,
    chain: chain.chain,
    chainId: chain.descriptor.chainId,
    settlementToken: chain.descriptor,
    effectiveMaxSizeUsd: sizing.effectiveMaxSizeUsd,
    effectiveMaxOpenPositions: slots.effectiveMaxOpenPositions,
    maxGasUsd: gas.maxGasUsd,
  };
}

type EvmLiveExitGuardRejectionReason =
  | "invalid-chain"
  | "chain-id-mismatch"
  | "invalid-target-address";

export interface EvmLiveExitGuardInput {
  readonly chain: string;
  readonly observedChainId: number;
  readonly targetAddress: string;
}

interface EvmLiveExitGuardApproved {
  readonly ok: true;
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  readonly targetAddress: string;
}

interface EvmLiveExitGuardRejected {
  readonly ok: false;
  readonly reason: EvmLiveExitGuardRejectionReason;
  readonly detail: string;
}

export type EvmLiveExitGuardResult = EvmLiveExitGuardApproved | EvmLiveExitGuardRejected;

/**
 * Validate an EXIT. This guard intentionally accepts only chain and target
 * facts: it has no entry flag, size, slot or drift input, so an open position
 * can always be closed even after the lane is disabled or the paper shadow
 * diverges.
 */
export function validateEvmLiveExitGuard(input: EvmLiveExitGuardInput): EvmLiveExitGuardResult {
  const chain = resolveChainKey(input.chain);
  if (chain === null) {
    return {
      ok: false,
      reason: "invalid-chain",
      detail: `unsupported chain "${input.chain}"; expected "base" or "bsc"`,
    };
  }
  const descriptor = EVM_LIVE_SETTLEMENT_TOKENS[chain];
  if (
    !Number.isSafeInteger(input.observedChainId) ||
    input.observedChainId !== descriptor.chainId
  ) {
    return {
      ok: false,
      reason: "chain-id-mismatch",
      detail: `observed chain id ${String(input.observedChainId)} does not match ${chain} (${descriptor.chainId})`,
    };
  }
  const targetAddress = normalizeAddress(input.targetAddress);
  if (targetAddress === null) {
    return {
      ok: false,
      reason: "invalid-target-address",
      detail: "targetAddress must be a valid non-zero EVM address",
    };
  }
  return { ok: true, chain, chainId: descriptor.chainId, targetAddress };
}

// ---------------------------------------------------------------------------
// Exact ERC-20 approval planning
// ---------------------------------------------------------------------------

export interface EvmErc20ApprovePlanInput {
  readonly tokenAddress: string;
  readonly spenderAddress: string;
  readonly currentAllowanceAtomic: bigint;
  readonly requiredAmountAtomic: bigint;
  readonly requiresZeroResetApprove: boolean;
}

interface EvmErc20ResetZeroStep {
  readonly kind: "reset-zero";
  readonly tokenAddress: string;
  readonly spenderAddress: string;
  readonly amountAtomic: 0n;
}

interface EvmErc20ExactApproveStep {
  readonly kind: "exact-approve";
  readonly tokenAddress: string;
  readonly spenderAddress: string;
  readonly amountAtomic: bigint;
}

export type EvmErc20ApproveStep = EvmErc20ResetZeroStep | EvmErc20ExactApproveStep;

type EvmErc20ApprovePlanRejectionReason =
  | "invalid-token-address"
  | "invalid-spender-address"
  | "negative-current-allowance"
  | "current-allowance-out-of-range"
  | "invalid-required-amount"
  | "unlimited-approval";

interface EvmErc20ApprovePlanApproved {
  readonly ok: true;
  readonly steps: ReadonlyArray<EvmErc20ApproveStep>;
}

interface EvmErc20ApprovePlanRejected {
  readonly ok: false;
  readonly reason: EvmErc20ApprovePlanRejectionReason;
  readonly detail: string;
}

export type EvmErc20ApprovePlan = EvmErc20ApprovePlanApproved | EvmErc20ApprovePlanRejected;

function approvePlanRejected(
  reason: EvmErc20ApprovePlanRejectionReason,
  detail: string,
): EvmErc20ApprovePlanRejected {
  return { ok: false, reason, detail };
}

/**
 * Plan the minimal exact-amount `approve()` sequence. The caller supplies the
 * current allowance read from chain and the exact amount the position needs;
 * unlimited approvals are structurally impossible.
 *
 * USDT-style tokens (`requiresZeroResetApprove`) revert on a non-zero ->
 * non-zero approval, so a positive current allowance yields a `reset-zero`
 * step followed by the exact approval.
 */
export function planErc20ExactApprove(input: EvmErc20ApprovePlanInput): EvmErc20ApprovePlan {
  const tokenAddress = normalizeAddress(input.tokenAddress);
  if (tokenAddress === null) {
    return approvePlanRejected(
      "invalid-token-address",
      "tokenAddress must be a valid non-zero EVM address",
    );
  }
  const spenderAddress = normalizeAddress(input.spenderAddress);
  if (spenderAddress === null) {
    return approvePlanRejected(
      "invalid-spender-address",
      "spenderAddress must be a valid non-zero EVM address",
    );
  }
  if (input.currentAllowanceAtomic < 0n) {
    return approvePlanRejected("negative-current-allowance", "currentAllowanceAtomic must be >= 0");
  }
  if (input.currentAllowanceAtomic > EVM_MAX_UINT256) {
    return approvePlanRejected(
      "current-allowance-out-of-range",
      "currentAllowanceAtomic must fit an unsigned 256-bit integer",
    );
  }
  if (input.requiredAmountAtomic <= 0n) {
    return approvePlanRejected("invalid-required-amount", "requiredAmountAtomic must be > 0");
  }
  if (input.requiredAmountAtomic >= EVM_MAX_UINT256) {
    return approvePlanRejected(
      "unlimited-approval",
      "requiredAmountAtomic must be below the unsigned 256-bit maximum; unlimited approvals are refused",
    );
  }
  if (input.currentAllowanceAtomic >= input.requiredAmountAtomic) {
    return { ok: true, steps: [] };
  }
  if (input.requiresZeroResetApprove && input.currentAllowanceAtomic > 0n) {
    return {
      ok: true,
      steps: [
        { kind: "reset-zero", tokenAddress, spenderAddress, amountAtomic: 0n },
        {
          kind: "exact-approve",
          tokenAddress,
          spenderAddress,
          amountAtomic: input.requiredAmountAtomic,
        },
      ],
    };
  }
  return {
    ok: true,
    steps: [
      {
        kind: "exact-approve",
        tokenAddress,
        spenderAddress,
        amountAtomic: input.requiredAmountAtomic,
      },
    ],
  };
}

/**
 * ABI-encode `approve(address,uint256)` without `viem`. Returns `null` for an
 * invalid spender or an amount that is negative, the uint256 maximum, or
 * larger; the zero amount is valid for the USDT reset step.
 */
export function encodeErc20ApproveCalldata(
  spenderAddress: string,
  amountAtomic: bigint,
): string | null {
  const spender = normalizeAddress(spenderAddress);
  if (spender === null) return null;
  if (amountAtomic < 0n || amountAtomic >= EVM_MAX_UINT256) return null;
  const addressWord = spender.slice(2).padStart(UINT256_HEX_WIDTH, "0");
  const amountWord = amountAtomic.toString(16).padStart(UINT256_HEX_WIDTH, "0");
  return `${ERC20_APPROVE_SELECTOR}${addressWord}${amountWord}`;
}

// ---------------------------------------------------------------------------
// Sequential nonce manager
// ---------------------------------------------------------------------------

export interface EvmPendingNoncePort {
  getPendingTransactionCount(ownerAddress: string): Promise<number>;
}

export interface EvmSequentialNonceManagerOptions {
  readonly chainId: number;
  readonly ownerAddress: string;
  readonly port: EvmPendingNoncePort;
}

export interface EvmNonceTaskOutcome<T> {
  readonly submitted: boolean;
  readonly result: T;
}

export interface EvmSequentialNonceManager {
  readonly chainId: number;
  withNextNonce<T>(task: (nonce: number) => Promise<EvmNonceTaskOutcome<T>>): Promise<T>;
  invalidate(): void;
}

/**
 * Create the serialized nonce queue for one (chainId, owner). Concurrent
 * callers are chained; a task that reports `submitted: false` (for example a
 * pre-flight rejection before broadcast) leaves the counter untouched, while a
 * thrown task invalidates it so the next call re-reads the chain's pending
 * nonce instead of guessing.
 */
export function createSequentialNonceManager(
  options: EvmSequentialNonceManagerOptions,
): EvmSequentialNonceManager {
  const ownerAddress = normalizeAddress(options.ownerAddress);
  if (ownerAddress === null) {
    throw new Error("nonce manager requires a valid non-zero EVM owner address");
  }
  const owner = ownerAddress;
  const { chainId, port } = options;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) {
    throw new Error("nonce manager requires a positive safe-integer chainId");
  }

  let nextNonce: number | null = null;
  let invalidationEpoch = 0;
  let queue: Promise<void> = Promise.resolve();

  const MAX_NONCE_RESYNC_RETRIES = 8;

  async function resolveNextNonce(): Promise<{ readonly nonce: number; readonly epoch: number }> {
    for (let attempt = 0; attempt <= MAX_NONCE_RESYNC_RETRIES; attempt += 1) {
      if (nextNonce !== null) return { nonce: nextNonce, epoch: invalidationEpoch };
      const readEpoch = invalidationEpoch;
      const pending = await port.getPendingTransactionCount(owner);
      if (!isNonNegativeSafeInteger(pending)) {
        throw new Error(
          `chain ${chainId} returned an invalid pending transaction count (${String(pending)}) for ${owner}`,
        );
      }
      if (readEpoch !== invalidationEpoch) continue;
      nextNonce = pending;
      return { nonce: pending, epoch: readEpoch };
    }
    throw new Error(
      `chain ${chainId} nonce resync invalidated repeatedly for ${owner}; refusing stale nonce`,
    );
  }

  function withNextNonce<T>(task: (nonce: number) => Promise<EvmNonceTaskOutcome<T>>): Promise<T> {
    const run = queue.then(async () => {
      const { nonce, epoch } = await resolveNextNonce();
      let submitted = false;
      let result: T;
      try {
        const outcome = await task(nonce);
        submitted = outcome.submitted === true;
        result = outcome.result;
      } catch (cause) {
        nextNonce = null;
        throw cause;
      }
      if (submitted) {
        nextNonce = epoch === invalidationEpoch ? nonce + 1 : null;
      }
      return result;
    });
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function invalidate(): void {
    invalidationEpoch += 1;
    nextNonce = null;
  }

  return { chainId, withNextNonce, invalidate };
}

// ---------------------------------------------------------------------------
// Pre-flight simulation + gas cap + submit gate
// ---------------------------------------------------------------------------

export interface EvmTransactionRequest {
  readonly chainId: number;
  readonly to: string;
  readonly data: string;
  readonly valueWei: bigint;
}

export interface EvmTransactionWithFees extends EvmTransactionRequest {
  readonly nonce: number;
  readonly gasLimit: bigint;
  readonly gasPriceWei: bigint;
}

export type EvmSimulationResult =
  | { readonly ok: true; readonly returnData: string }
  | { readonly ok: false; readonly revertReason: string };

export interface EvmTxExecutionPort {
  getChainId(): Promise<number>;
  ethCall(tx: EvmTransactionRequest): Promise<EvmSimulationResult>;
  estimateGas(tx: EvmTransactionRequest): Promise<bigint>;
  getGasPriceWei(): Promise<bigint>;
  sendTransaction(tx: EvmTransactionWithFees): Promise<{ readonly txHash: string }>;
}

export interface EvmGuardedTransactionInput {
  readonly expectedChainId: number;
  readonly tx: EvmTransactionRequest;
  /** Live native-asset USD price; missing/non-positive/non-finite fails closed. */
  readonly nativePriceUsd: number | null | undefined;
  readonly maxGasUsd?: number | null | undefined;
  readonly isExit?: boolean | undefined;
  /** Extreme sanity ceiling for EXITs; defaults to max(maxGasUsd * 5, $2.50). */
  readonly exitMaxGasUsd?: number | null | undefined;
  readonly nonceManager: EvmSequentialNonceManager;
  readonly port: EvmTxExecutionPort;
}

export type EvmGuardedTransactionFailureStage =
  | "unsupported-chain"
  | "chain-id-mismatch"
  | "invalid-transaction"
  | "preflight-revert"
  | "gas-unknown"
  | "gas-cap-exceeded"
  | "nonce-unavailable"
  | "send-failed";

interface EvmGuardedTransactionSubmitted {
  readonly ok: true;
  readonly stage: "submitted";
  readonly submitted: true;
  readonly txHash: string;
  readonly chainId: number;
  readonly nonce: number;
  readonly gasLimit: bigint;
  readonly gasPriceWei: bigint;
  readonly estimatedGasUsd: number;
}

interface EvmGuardedTransactionFailed {
  readonly ok: false;
  readonly stage: EvmGuardedTransactionFailureStage;
  readonly reason: string;
  /** `"unknown"` means the broadcast may have landed; resync before retrying. */
  readonly submitted: false | "unknown";
  readonly estimatedGasUsd: number | null;
  readonly nonce: number | null;
}

export type EvmGuardedTransactionResult =
  | EvmGuardedTransactionSubmitted
  | EvmGuardedTransactionFailed;

interface EvmFailureDetails {
  readonly submitted?: false | "unknown" | undefined;
  readonly estimatedGasUsd?: number | undefined;
  readonly nonce?: number | undefined;
}

function failed(
  stage: EvmGuardedTransactionFailureStage,
  reason: string,
  details?: EvmFailureDetails,
): EvmGuardedTransactionFailed {
  return {
    ok: false,
    stage,
    reason,
    submitted: details?.submitted ?? false,
    estimatedGasUsd: details?.estimatedGasUsd ?? null,
    nonce: details?.nonce ?? null,
  };
}

type TransactionValidation =
  | { readonly ok: true; readonly tx: EvmTransactionRequest }
  | {
      readonly ok: false;
      readonly stage: "chain-id-mismatch" | "invalid-transaction";
      readonly reason: string;
    };

function validateTransactionRequest(
  tx: EvmTransactionRequest,
  expectedChainId: number,
): TransactionValidation {
  if (tx.chainId !== expectedChainId) {
    return {
      ok: false,
      stage: "chain-id-mismatch",
      reason: `transaction chainId ${tx.chainId} does not match expected ${expectedChainId}`,
    };
  }
  const normalizedTo = normalizeAddress(tx.to);
  if (normalizedTo === null) {
    return {
      ok: false,
      stage: "invalid-transaction",
      reason: "transaction target must be a valid non-zero EVM address",
    };
  }
  if (!HEX_BYTES_RE.test(tx.data)) {
    return {
      ok: false,
      stage: "invalid-transaction",
      reason: "transaction data must be 0x-prefixed hex bytes",
    };
  }
  if (tx.valueWei < 0n || tx.valueWei > EVM_MAX_UINT256) {
    return {
      ok: false,
      stage: "invalid-transaction",
      reason: "transaction valueWei must fit an unsigned 256-bit integer",
    };
  }
  return { ok: true, tx: { ...tx, to: normalizedTo } };
}

type ChainIdRead =
  | { readonly ok: true; readonly chainId: number }
  | { readonly ok: false; readonly reason: string };

async function readChainId(port: EvmTxExecutionPort): Promise<ChainIdRead> {
  try {
    const observed = await port.getChainId();
    if (!Number.isSafeInteger(observed) || observed <= 0) {
      return { ok: false, reason: `invalid chain id ${String(observed)}` };
    }
    return { ok: true, chainId: observed };
  } catch (cause) {
    return { ok: false, reason: `chain id read failed: ${describeFailure(cause)}` };
  }
}

type PreflightOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

async function runPreflight(
  port: EvmTxExecutionPort,
  tx: EvmTransactionRequest,
): Promise<PreflightOutcome> {
  let simulation: EvmSimulationResult;
  try {
    simulation = await port.ethCall(tx);
  } catch (cause) {
    return { ok: false, reason: `eth_call failed before broadcast: ${describeFailure(cause)}` };
  }
  if (!simulation.ok) {
    return {
      ok: false,
      reason:
        simulation.revertReason.trim().length > 0
          ? simulation.revertReason
          : "eth_call reverted without a reason",
    };
  }
  if (!HEX_BYTES_RE.test(simulation.returnData)) {
    return { ok: false, reason: "eth_call returned non-hex return data; refusing to broadcast" };
  }
  return { ok: true };
}

type GasMeasurement =
  | {
      readonly ok: true;
      readonly gasLimit: bigint;
      readonly gasPriceWei: bigint;
      readonly estimatedGasUsd: number;
    }
  | { readonly ok: false; readonly reason: string };

async function measureGasUsd(
  port: EvmTxExecutionPort,
  tx: EvmTransactionRequest,
  nativePriceUsd: number | null | undefined,
): Promise<GasMeasurement> {
  if (!isFinitePositive(nativePriceUsd)) {
    return {
      ok: false,
      reason: "nativePriceUsd must be finite and > 0 to price the gas cap",
    };
  }
  let gasLimit: bigint;
  let gasPriceWei: bigint;
  try {
    [gasLimit, gasPriceWei] = await Promise.all([port.estimateGas(tx), port.getGasPriceWei()]);
  } catch (cause) {
    return { ok: false, reason: `gas estimation failed: ${describeFailure(cause)}` };
  }
  if (gasLimit <= 0n || gasPriceWei <= 0n) {
    return { ok: false, reason: "gas limit and gas price must both be positive" };
  }
  const estimatedGasUsd = (Number(gasLimit * gasPriceWei) / 1e18) * nativePriceUsd;
  if (!Number.isFinite(estimatedGasUsd) || estimatedGasUsd < 0) {
    return { ok: false, reason: "gas cost overflowed a finite USD value" };
  }
  return { ok: true, gasLimit, gasPriceWei, estimatedGasUsd };
}

type GasCap =
  | { readonly ok: true; readonly capUsd: number; readonly kind: "entry" | "exit" }
  | { readonly ok: false; readonly reason: string };

function resolveGasCap(input: EvmGuardedTransactionInput): GasCap {
  if (input.isExit === true && input.exitMaxGasUsd !== undefined && input.exitMaxGasUsd !== null) {
    if (!isFinitePositive(input.exitMaxGasUsd)) {
      return { ok: false, reason: "exitMaxGasUsd must be finite and > 0" };
    }
    return { ok: true, capUsd: input.exitMaxGasUsd, kind: "exit" };
  }
  const configuredMaxGasUsd = input.maxGasUsd ?? EVM_LIVE_DEFAULT_MAX_GAS_USD;
  if (!isFinitePositive(configuredMaxGasUsd)) {
    return { ok: false, reason: "maxGasUsd must be finite and > 0" };
  }
  if (input.isExit !== true) {
    return { ok: true, capUsd: configuredMaxGasUsd, kind: "entry" };
  }
  const exitMaxGasUsd = Math.max(configuredMaxGasUsd * 5, EVM_LIVE_EXIT_MIN_GAS_CEILING_USD);
  if (!isFinitePositive(exitMaxGasUsd)) {
    return { ok: false, reason: "exitMaxGasUsd must be finite and > 0" };
  }
  return { ok: true, capUsd: exitMaxGasUsd, kind: "exit" };
}

interface SubmissionInput {
  readonly port: EvmTxExecutionPort;
  readonly nonceManager: EvmSequentialNonceManager;
  readonly tx: EvmTransactionRequest;
  readonly chainId: number;
  readonly gasLimit: bigint;
  readonly gasPriceWei: bigint;
  readonly estimatedGasUsd: number;
}

async function submitGuardedTransaction(
  input: SubmissionInput,
): Promise<EvmGuardedTransactionResult> {
  let attemptedNonce: number | null = null;
  try {
    const sent = await input.nonceManager.withNextNonce(async (nonce) => {
      attemptedNonce = nonce;
      const receipt = await input.port.sendTransaction({
        ...input.tx,
        nonce,
        gasLimit: input.gasLimit,
        gasPriceWei: input.gasPriceWei,
      });
      if (receipt.txHash.trim().length === 0) {
        throw new Error("sendTransaction returned an empty transaction hash");
      }
      return { submitted: true, result: { txHash: receipt.txHash, nonce } };
    });
    return {
      ok: true,
      stage: "submitted",
      submitted: true,
      txHash: sent.txHash,
      chainId: input.chainId,
      nonce: sent.nonce,
      gasLimit: input.gasLimit,
      gasPriceWei: input.gasPriceWei,
      estimatedGasUsd: input.estimatedGasUsd,
    };
  } catch (cause) {
    const nonce = attemptedNonce;
    if (nonce === null) {
      return failed("nonce-unavailable", `nonce reservation failed: ${describeFailure(cause)}`);
    }
    return failed("send-failed", `broadcast outcome is unknown: ${describeFailure(cause)}`, {
      submitted: "unknown",
      nonce,
      estimatedGasUsd: input.estimatedGasUsd,
    });
  }
}

/**
 * Execute one transaction through the strict gate order:
 * chain check -> `eth_call` pre-flight -> gas measurement -> gas cap ->
 * sequential nonce -> broadcast. A pre-flight revert, unknown gas or over-cap
 * transaction never reaches the nonce manager, so it cannot consume a nonce.
 *
 * EXITs use a much wider gas sanity ceiling than entries: normal gas
 * fluctuation must never trap an open position, while a malformed bid is still
 * refused.
 */
export async function executeGuardedEvmTransaction(
  input: EvmGuardedTransactionInput,
): Promise<EvmGuardedTransactionResult> {
  if (!isSupportedChainId(input.expectedChainId)) {
    return failed(
      "unsupported-chain",
      `chain id ${input.expectedChainId} is not Base (8453) or BSC (56)`,
    );
  }
  const validation = validateTransactionRequest(input.tx, input.expectedChainId);
  if (!validation.ok) return failed(validation.stage, validation.reason);
  const normalizedTx = validation.tx;
  if (input.nonceManager.chainId !== input.expectedChainId) {
    return failed(
      "chain-id-mismatch",
      `nonce manager is scoped to chain ${input.nonceManager.chainId}, expected ${input.expectedChainId}`,
    );
  }
  const cap = resolveGasCap(input);
  if (!cap.ok) return failed("gas-unknown", cap.reason);
  const observed = await readChainId(input.port);
  if (!observed.ok) return failed("chain-id-mismatch", observed.reason);
  if (observed.chainId !== input.expectedChainId) {
    return failed(
      "chain-id-mismatch",
      `observed chain id ${observed.chainId} does not match expected ${input.expectedChainId}`,
    );
  }
  const preflight = await runPreflight(input.port, normalizedTx);
  if (!preflight.ok) return failed("preflight-revert", preflight.reason);
  const gas = await measureGasUsd(input.port, normalizedTx, input.nativePriceUsd);
  if (!gas.ok) return failed("gas-unknown", gas.reason);
  if (gas.estimatedGasUsd > cap.capUsd) {
    return failed(
      "gas-cap-exceeded",
      `estimated gas $${gas.estimatedGasUsd} exceeds the ${cap.kind} cap $${cap.capUsd}`,
      { estimatedGasUsd: gas.estimatedGasUsd },
    );
  }
  return submitGuardedTransaction({
    port: input.port,
    nonceManager: input.nonceManager,
    tx: normalizedTx,
    chainId: input.expectedChainId,
    gasLimit: gas.gasLimit,
    gasPriceWei: gas.gasPriceWei,
    estimatedGasUsd: gas.estimatedGasUsd,
  });
}

// ---------------------------------------------------------------------------
// Live-vs-paper shadow drift
// ---------------------------------------------------------------------------

export interface EvmTradeSnapshot {
  /** Execution price in USD; null/undefined when unmeasured. */
  readonly fillPriceUsd: number | null | undefined;
  /** Gas paid in USD; null/undefined when unmeasured. */
  readonly gasUsd: number | null | undefined;
  /** Gross LP fees in USD; null/undefined when unmeasured. */
  readonly feesUsd: number | null | undefined;
  /** Net PnL in USD (fees and gas included); null/undefined when unmeasured. */
  readonly netPnlUsd: number | null | undefined;
}

export interface EvmShadowDriftTolerance {
  readonly maxAbsNetPnlDriftUsd: number;
  readonly maxAbsGasDriftUsd: number;
}

export const EVM_LIVE_SHADOW_DEFAULT_TOLERANCE: EvmShadowDriftTolerance = Object.freeze({
  maxAbsNetPnlDriftUsd: 1,
  maxAbsGasDriftUsd: 0.25,
});

export interface EvmShadowDriftComparison {
  /** Live minus paper fill price in basis points; null when either is unmeasured. */
  readonly fillPriceDriftBps: number | null;
  /** Live minus paper gas cost, USD. */
  readonly gasDriftUsd: number | null;
  /** Live minus paper gross fees, USD. */
  readonly feesDriftUsd: number | null;
  /** Live minus paper net PnL, USD. */
  readonly netPnlDriftUsd: number | null;
  /** True when |net PnL drift| or |gas drift| strictly exceeds its tolerance. */
  readonly driftAlert: boolean;
  /** True when any drift leg could not be measured; nothing is defaulted to 0. */
  readonly incomplete: boolean;
  readonly tolerance: EvmShadowDriftTolerance;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return isFiniteNumber(value) ? value : null;
}

function measuredUsd(value: number | null | undefined, allowNegative: boolean): number | null {
  const measured = finiteOrNull(value);
  if (measured === null) return null;
  if (!allowNegative && measured < 0) return null;
  return measured;
}

function measuredPrice(value: number | null | undefined): number | null {
  const measured = finiteOrNull(value);
  if (measured === null || measured <= 0) return null;
  return measured;
}

function subtractMeasured(
  live: number | null | undefined,
  paper: number | null | undefined,
  allowNegative: boolean,
): number | null {
  const liveValue = measuredUsd(live, allowNegative);
  const paperValue = measuredUsd(paper, allowNegative);
  if (liveValue === null || paperValue === null) return null;
  const delta = liveValue - paperValue;
  return Number.isFinite(delta) ? delta : null;
}

function fillPriceDriftBps(
  livePriceUsd: number | null | undefined,
  paperPriceUsd: number | null | undefined,
): number | null {
  const live = measuredPrice(livePriceUsd);
  const paper = measuredPrice(paperPriceUsd);
  if (live === null || paper === null) return null;
  const bps = ((live - paper) / paper) * 10_000;
  return Number.isFinite(bps) ? bps : null;
}

function exceedsTolerance(value: number | null, limit: number): boolean {
  return value !== null && Math.abs(value) > limit;
}

function assertTolerance(tolerance: EvmShadowDriftTolerance): void {
  if (
    !isFiniteNonNegative(tolerance.maxAbsNetPnlDriftUsd) ||
    !isFiniteNonNegative(tolerance.maxAbsGasDriftUsd)
  ) {
    throw new RangeError("shadow drift tolerances must be finite and >= 0");
  }
}

/**
 * Compare a live micro-canary trade with its parallel paper shadow. Deltas are
 * live minus paper. A leg that is missing on either side is `null` — never a
 * fabricated zero — and any such leg marks the comparison `incomplete`.
 *
 * A paper shadow can be mapped from `EvmClmmLadderMetrics` as
 * `{ fillPriceUsd: entryPriceUsd, gasUsd: gasOverheadUsd, feesUsd:
 * accruedFeesUsd, netPnlUsd: feeIncludedNetPnlUsd }`, or supplied as a
 * single-position paper summary.
 */
export function compareEvmLiveVsPaperShadow(
  live: EvmTradeSnapshot,
  paper: EvmTradeSnapshot,
  tolerance: EvmShadowDriftTolerance = EVM_LIVE_SHADOW_DEFAULT_TOLERANCE,
): EvmShadowDriftComparison {
  assertTolerance(tolerance);
  const fill = fillPriceDriftBps(live.fillPriceUsd, paper.fillPriceUsd);
  const gas = subtractMeasured(live.gasUsd, paper.gasUsd, false);
  const fees = subtractMeasured(live.feesUsd, paper.feesUsd, false);
  const net = subtractMeasured(live.netPnlUsd, paper.netPnlUsd, true);
  return {
    fillPriceDriftBps: fill,
    gasDriftUsd: gas,
    feesDriftUsd: fees,
    netPnlDriftUsd: net,
    driftAlert:
      exceedsTolerance(net, tolerance.maxAbsNetPnlDriftUsd) ||
      exceedsTolerance(gas, tolerance.maxAbsGasDriftUsd),
    incomplete: [fill, gas, fees, net].some((delta) => delta === null),
    tolerance,
  };
}
