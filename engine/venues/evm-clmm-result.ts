/**
 * Result envelopes for the EVM micro-canary executor.
 *
 * Split out of `evm-clmm-live.ts` so the executor stays within the file-size
 * ratchet; the types and the failure constructor are shared by the executor,
 * the autonomous lane and the CLI.
 */
import type { EvmShadowDriftComparison, EvmLiveChainKey } from "./evm-live-guardrails.js";
import type { BelowSpotTicks } from "./evm-clmm-range.js";

export function describeFailure(cause: unknown): string {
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

export type PlanStep<T> = { readonly ok: true; readonly value: T } | EvmMicroCanaryFailure;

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
export function failure(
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

export function planFailure(stage: EvmMicroCanaryStage, reason: string): EvmMicroCanaryFailure {
  return failure(stage, reason);
}

/**
 * A settled non-broadcast rejection provably spent nothing: its gas is 0, not
 * unknown. `submitted: "unknown"` and any broadcast hash keep NULL (the
 * transaction may have landed with unmeasured gas).
 */
export function noBroadcastGasFailure(failure: EvmMicroCanaryFailure): EvmMicroCanaryFailure {
  if (failure.submitted === false && failure.txHashes.length === 0 && failure.gasPaidUsd === null) {
    return { ...failure, gasPaidUsd: 0 };
  }
  return failure;
}

export async function readOnlyStep<T>(
  run: () => Promise<T>,
  stage: EvmMicroCanaryPlanStage,
): Promise<PlanStep<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (cause) {
    return planFailure(stage, describeFailure(cause));
  }
}
