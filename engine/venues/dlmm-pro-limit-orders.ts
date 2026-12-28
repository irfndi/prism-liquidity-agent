/**
 * Native Meteora DLMM Pro limit-order unwind (issue #521, Slice 3).
 *
 * Live forensics for classic DLMM showed that a position filled out-of-range
 * below its lower bin (100% Token X) loses most of its earned LP fees when
 * closed with an immediate taker swap. `engine/maker-unwind.ts` already owns
 * the integer-exact policy: relist the acquired Token X as a maker Ask just
 * above the active price, while keeping hard exit sovereignty (loss cap,
 * timeout, downside break, quote/stable X leg, uneconomic ticket all fall back
 * to a taker exit).
 *
 * This module maps that policy kernel onto the REAL
 * `@meteora-ag/dlmm-pro-sdk@0.2.0` limit-order instructions:
 *
 *   - `limitOrder.openLimitOrder({ parameters: { isAskSide, maxAmount,
 *     relativeTick, ticks } })` — 1..`LIMIT_ORDER_MAX_TICK` (25) strictly
 *     ascending tick entries;
 *   - `limitOrder.cancelLimitOrder` — withdraws the parked order ticks;
 *   - `limitOrder.closeLimitOrder` — closes the order NFT;
 *   - `decodeLimitOrderDataFromData` + `state.fetchTickArraysWithTicks` —
 *     the read/fill projection (`openOrderAmount` +
 *     `processedOrderRemainingAmount` vs the tick `fulfilledOrderAmountX/Y`).
 *
 * It performs no I/O until `executeDlmmProLimitUnwind`, and every signed
 * transaction passes through `PolicyGuardedSigner` with
 * `allowDlmmProPrograms: true`. Placement additionally requires the full live
 * gate + `addLiquidityEnabled` + the `OpenLimitOrder` circuit-breaker group;
 * cancel/close are EXIT-sovereign and never consult the live flag or the
 * add-liquidity group (only the on-chain `CloseLimitOrder` group).
 */
import { Effect } from "effect";
import type { Keypair } from "@solana/web3.js";
import {
  resolveMakerUnwindConfig,
  type MakerUnwindConfig,
  type MakerUnwindForceExitReason,
  type MakerUnwindInput,
} from "../maker-unwind.js";
import { evaluateMakerUnwindKernel, type ExitKernelDeps } from "../cycle/blood-exit-pipeline.js";
import { PolicyGuardedSigner, type Signer } from "../signer-policy.js";
import {
  evaluateVenueLiveGate,
  type VenueLiveGateInput,
  type VenueLiveGateResult,
  type VenueSideEffectResult,
} from "../venue-execution.js";
import {
  DLMM_PRO_LIMIT_ORDER_MAX_TICKS,
  type DlmmProBuiltTransaction,
  type DlmmProLimitOrderRead,
  type DlmmProLimitOrderTickRequest,
  type DlmmProPoolRead,
  type DlmmProSdkPort,
} from "./dlmm-pro-sdk-port.js";

const DLMM_PRO_VENUE_ID = "meteora-dlmm-pro";
/** `ActionGroup.OpenLimitOrder` / `ActionGroup.CloseLimitOrder` bits. */
const OPEN_LIMIT_ORDER_GROUP = 3;
const CLOSE_LIMIT_ORDER_GROUP = 4;

type DlmmProLimitUnwindReason =
  | MakerUnwindForceExitReason
  | "filled"
  | "order-missing"
  | "order-cancelled"
  | "invalid-pool"
  | "ask-side-required"
  | "not-above-active"
  | "unaligned-ticks"
  | "span-too-wide"
  | "amount-unusable"
  | "already-open";

export interface DlmmProLimitUnwindOptions {
  /** Atomic Token X amount to deposit when placing a new ask. */
  readonly amountXAtomic: string;
  /** The currently open limit order for this position-NFT, if any. */
  readonly existingOrder: DlmmProLimitOrderRead | null;
}

export type DlmmProLimitUnwindPlan =
  | {
      readonly kind: "place-limit-order";
      readonly lowerTickId: number;
      readonly upperTickId: number;
      readonly ticks: ReadonlyArray<DlmmProLimitOrderTickRequest>;
      readonly maxAmountAtomic: string;
      readonly isAskSide: true;
      readonly expectedEdgeBps: number;
      readonly timeoutAtMs: number;
      readonly reason: "place-maker-unwind";
    }
  | {
      readonly kind: "hold-limit-order";
      readonly remainingMs: number;
      readonly reason: "holding";
    }
  | {
      readonly kind: "cancel-and-market-exit";
      readonly reason: DlmmProLimitUnwindReason;
    }
  | {
      readonly kind: "fallback-market-exit";
      readonly reason: DlmmProLimitUnwindReason;
    };

type PoolFacts = Pick<DlmmProPoolRead, "tickSpacing" | "tickCurrentId">;

function parseAtomic(value: string): bigint | null {
  if (!/^\d+$/.test(value)) return null;
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function fallback(reason: DlmmProLimitUnwindReason): DlmmProLimitUnwindPlan {
  return { kind: "fallback-market-exit", reason };
}

function cancel(reason: DlmmProLimitUnwindReason): DlmmProLimitUnwindPlan {
  return { kind: "cancel-and-market-exit", reason };
}

function safeSpacing(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function safeTick(value: number | null): number | null {
  return value !== null && Number.isSafeInteger(value) ? value : null;
}

type AskBand =
  | {
      readonly ok: true;
      readonly lowerTickId: number;
      readonly upperTickId: number;
      readonly spacing: number;
      readonly spanTicks: number;
    }
  | { readonly ok: false; readonly reason: DlmmProLimitUnwindReason };

function alignAskBand(
  spacing: number,
  currentTick: number,
  lowerBinId: number,
  upperBinId: number,
): { readonly lowerTickId: number; readonly upperTickId: number } | null {
  const lowerTickId = Math.ceil(lowerBinId / spacing) * spacing;
  if (!Number.isSafeInteger(lowerTickId) || lowerTickId <= currentTick) return null;
  let upperTickId = Math.floor(upperBinId / spacing) * spacing;
  if (!Number.isSafeInteger(upperTickId) || upperTickId <= lowerTickId) {
    upperTickId = lowerTickId + spacing;
  }
  if (!Number.isSafeInteger(upperTickId) || upperTickId <= currentTick) return null;
  return { lowerTickId, upperTickId };
}

function resolveAskBand(poolRead: PoolFacts, lowerBinId: number, upperBinId: number): AskBand {
  const spacing = safeSpacing(poolRead.tickSpacing);
  const currentTick = safeTick(poolRead.tickCurrentId);
  if (spacing === null || currentTick === null) {
    return { ok: false, reason: "invalid-pool" };
  }
  const band = alignAskBand(spacing, currentTick, lowerBinId, upperBinId);
  if (band === null) return { ok: false, reason: "not-above-active" };
  if (band.lowerTickId % spacing !== 0 || band.upperTickId % spacing !== 0) {
    return { ok: false, reason: "unaligned-ticks" };
  }
  const spanTicks = (band.upperTickId - band.lowerTickId) / spacing + 1;
  if (spanTicks < 2 || spanTicks > DLMM_PRO_LIMIT_ORDER_MAX_TICKS) {
    return { ok: false, reason: "span-too-wide" };
  }
  return {
    ok: true,
    lowerTickId: band.lowerTickId,
    upperTickId: band.upperTickId,
    spacing,
    spanTicks,
  };
}

function allocateAskTicks(
  lowerTickId: number,
  spacing: number,
  spanTicks: number,
  amount: bigint,
): ReadonlyArray<DlmmProLimitOrderTickRequest> | null {
  if (amount < BigInt(spanTicks)) return null;
  const perTick = amount / BigInt(spanTicks);
  const remainder = amount % BigInt(spanTicks);
  const ticks: DlmmProLimitOrderTickRequest[] = [];
  for (let index = 0; index < spanTicks; index += 1) {
    const tickId = lowerTickId + index * spacing;
    if (!Number.isSafeInteger(tickId)) return null;
    const tickAmount = index === spanTicks - 1 ? perTick + remainder : perTick;
    ticks.push({ tickId, amountAtomic: tickAmount.toString(10) });
  }
  return ticks;
}

function planExistingOrder(
  order: DlmmProLimitOrderRead,
  policyInput: MakerUnwindInput,
  configOverrides?: Partial<MakerUnwindConfig>,
): DlmmProLimitUnwindPlan {
  if (order.cancelled) return fallback("order-cancelled");
  if (order.filled) return cancel("filled");
  const resolved = resolveMakerUnwindConfig(configOverrides);
  const startedAt = policyInput.unwindStartedAtMs;
  const elapsedMs = startedAt === null ? 0 : Math.max(0, policyInput.nowMs - startedAt);
  return {
    kind: "hold-limit-order",
    remainingMs: Math.max(0, resolved.maxTimeoutMs - elapsedMs),
    reason: "holding",
  };
}

function planPlacement(
  policyInput: MakerUnwindInput,
  poolRead: PoolFacts,
  amountXAtomic: string,
  lowerBinId: number,
  upperBinId: number,
  expectedEdgeBps: number,
  timeoutAtMs: number,
): DlmmProLimitUnwindPlan {
  if (policyInput.isQuoteStableOrSolX) return fallback("ask-side-required");
  if (!policyInput.hasTokenX) return fallback("no-token-x");
  const band = resolveAskBand(poolRead, lowerBinId, upperBinId);
  if (!band.ok) return fallback(band.reason);
  const amount = parseAtomic(amountXAtomic);
  if (amount === null || amount <= 0n) return fallback("amount-unusable");
  const ticks = allocateAskTicks(band.lowerTickId, band.spacing, band.spanTicks, amount);
  if (ticks === null) return fallback("amount-unusable");
  return {
    kind: "place-limit-order",
    lowerTickId: band.lowerTickId,
    upperTickId: band.upperTickId,
    ticks,
    maxAmountAtomic: amount.toString(10),
    isAskSide: true,
    expectedEdgeBps,
    timeoutAtMs,
    reason: "place-maker-unwind",
  };
}

/**
 * Planner: Blood `maker-unwind` kernel verdict (the primary and only policy
 * computation; an unavailable/malformed Blood result fails safe to a taker
 * exit, never a synthesized unwind) + DLMM Pro ask geometry.
 *
 * Exit sovereignty: a loss cap, timeout, downside break, quote/stable X leg,
 * missing Token X, malformed input or disabled policy always wins. If an
 * order is already open the plan cancels it and exits to market; otherwise it
 * falls back to a market exit directly.
 *
 * Placement is strictly above the active tick (`lowerTickId > tickCurrentId`),
 * spacing-aligned, `lower < upper`, and bounded to 1..25 tick entries. A
 * filled order, an inconsistent/missing order, or unusable geometry falls
 * back to an explicit market exit — never a parked limit order.
 */
export async function planDlmmProLimitUnwind(
  policyInput: MakerUnwindInput,
  poolRead: PoolFacts,
  options: DlmmProLimitUnwindOptions,
  configOverrides?: Partial<MakerUnwindConfig>,
  deps: ExitKernelDeps = {},
): Promise<DlmmProLimitUnwindPlan> {
  const verdict = await evaluateMakerUnwindKernel(policyInput, configOverrides, deps);
  const order = options.existingOrder;
  const activeOrder = order !== null && !order.cancelled;

  if (verdict.action === "force-taker-exit") {
    return activeOrder ? cancel(verdict.reason) : fallback(verdict.reason);
  }

  if (verdict.action === "hold-maker-unwind") {
    if (order === null) return fallback("order-missing");
    if (order.cancelled) return fallback("order-cancelled");
    if (order.filled) return cancel("filled");
    return { kind: "hold-limit-order", remainingMs: verdict.remainingMs, reason: "holding" };
  }

  // The maker kernel wants a placement. Never duplicate an existing live
  // order: hold it for the remainder of its window; a filled order is closed.
  if (order !== null) return planExistingOrder(order, policyInput, configOverrides);
  return planPlacement(
    policyInput,
    poolRead,
    options.amountXAtomic,
    verdict.lowerBinId,
    verdict.upperBinId,
    verdict.expectedEdgeBps,
    verdict.timeoutAtMs,
  );
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- error boundary: catch bindings are unknown by construction and narrowed only for messages.
function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function limitOrderGroupEnabled(
  pool: Pick<DlmmProPoolRead, "circuitBreaker">,
  group: number,
): boolean {
  try {
    const mask = BigInt(pool.circuitBreaker.disabledActionsMask);
    return (mask & (1n << BigInt(group))) === 0n;
  } catch {
    return false;
  }
}

type PlacementPlan = Extract<DlmmProLimitUnwindPlan, { kind: "place-limit-order" }>;

function askBandRefusal(pool: DlmmProPoolRead, plan: PlacementPlan): string | null {
  const spacing = pool.tickSpacing;
  if (spacing === null || !Number.isSafeInteger(spacing) || spacing <= 0) {
    return "invalid-pool";
  }
  if (plan.lowerTickId % spacing !== 0 || plan.upperTickId % spacing !== 0) {
    return "unaligned-ticks";
  }
  if (pool.tickCurrentId === null || plan.lowerTickId <= pool.tickCurrentId) {
    return "not-above-active";
  }
  return null;
}

function placementRefusal(
  pool: DlmmProPoolRead,
  gate: VenueLiveGateResult,
  plan: PlacementPlan,
): string | null {
  if (!gate.allowed) return `live-gate: ${gate.reasons.join("; ")}`;
  if (pool.addLiquidityEnabled !== true) return "add-liquidity-disabled";
  if (!limitOrderGroupEnabled(pool, OPEN_LIMIT_ORDER_GROUP)) {
    return "open-limit-order-disabled";
  }
  const bandRefusal = askBandRefusal(pool, plan);
  if (bandRefusal !== null) return bandRefusal;
  if (plan.ticks.length === 0 || plan.ticks.length > DLMM_PRO_LIMIT_ORDER_MAX_TICKS) {
    return "span-too-wide";
  }
  return null;
}

/** Read the current fill state of a limit order; null when the account is gone. */
export async function inspectLimitUnwindFill(
  port: Pick<DlmmProSdkPort, "readLimitOrder">,
  input: {
    readonly poolAddress: string;
    readonly nftMint: string;
    readonly ownerAddress: string;
  },
): Promise<DlmmProLimitOrderRead | null> {
  return port.readLimitOrder(input);
}

export interface DlmmProLimitUnwindDeps {
  readonly port: DlmmProSdkPort;
  readonly gate: VenueLiveGateInput;
  readonly signer: Signer;
  readonly ownerAddress: string;
  /**
   * Taker exit for the underlying position (the venue adapter's
   * `closePosition` / `decreasePosition`). Called on every fallback and after
   * a cancel/close, so capital protection never depends on the maker window.
   */
  readonly marketExit: (reason: string) => Promise<VenueSideEffectResult>;
}

export interface DlmmProLimitUnwindExecutionInput {
  readonly plan: DlmmProLimitUnwindPlan;
  readonly pool: DlmmProPoolRead;
  readonly existingOrder: DlmmProLimitOrderRead | null;
}

export type DlmmProLimitUnwindExecution =
  | {
      readonly kind: "placed";
      readonly txSignatures: ReadonlyArray<string>;
      readonly limitOrderAddress: string;
      readonly nftMint: string;
      readonly nftAccount: string;
    }
  | { readonly kind: "holding"; readonly order: DlmmProLimitOrderRead }
  | {
      readonly kind: "cancelled";
      readonly reason: DlmmProLimitUnwindReason;
      readonly txSignatures: ReadonlyArray<string>;
      readonly marketExitTxSignatures: ReadonlyArray<string>;
    }
  | {
      readonly kind: "market-exit";
      readonly reason: string;
      readonly txSignatures: ReadonlyArray<string>;
    };

/**
 * Execute one planned limit-order unwind.
 *
 * Placement: full live gate + `addLiquidityEnabled` + `OpenLimitOrder` group.
 * A rejected placement (gate/group/pool/SDK build) falls back to the supplied
 * market exit; a signing/send failure propagates (the order may have landed).
 *
 * Hold: re-reads the order. Filled -> cancel + close + market exit; missing or
 * cancelled -> market exit; otherwise hold.
 *
 * Cancel/close: EXIT-sovereign — never checks `DLMM_PRO_LIVE_ENABLED` or
 * `addLiquidityEnabled`; only the on-chain `CloseLimitOrder` group can block.
 * Every transaction signs through `PolicyGuardedSigner` with
 * `allowDlmmProPrograms: true`.
 */
export async function executeDlmmProLimitUnwind(
  deps: DlmmProLimitUnwindDeps,
  input: DlmmProLimitUnwindExecutionInput,
): Promise<DlmmProLimitUnwindExecution> {
  const guardedSigner = new PolicyGuardedSigner(deps.signer, {
    allowDlmmProPrograms: true,
  });
  const { plan, pool } = input;

  async function sendBuilt(built: DlmmProBuiltTransaction, extraSigner?: Keypair): Promise<string> {
    const { PublicKey, Transaction } = await import("@solana/web3.js");
    const transaction = new Transaction({
      feePayer: new PublicKey(built.feePayer),
      recentBlockhash: await deps.port.getLatestBlockhash(),
    });
    transaction.add(...built.instructions);
    const signed = await Effect.runPromise(guardedSigner.signTransaction(transaction));
    // A limit-order open creates a fresh NFT mint that must co-sign. Attach it
    // AFTER the policy-guarded wallet signature so it cannot be dropped by a
    // signer that replaces the signature array.
    if (extraSigner !== undefined) signed.partialSign(extraSigner);
    return deps.port.sendAndConfirmTransaction(signed);
  }

  async function exitToMarket(
    reason: string,
  ): Promise<Extract<DlmmProLimitUnwindExecution, { kind: "market-exit" }>> {
    const exit = await deps.marketExit(reason);
    return { kind: "market-exit", reason, txSignatures: exit.txSignatures };
  }

  async function cancelAndExit(
    order: DlmmProLimitOrderRead | null,
    reason: DlmmProLimitUnwindReason,
  ): Promise<DlmmProLimitUnwindExecution> {
    if (order === null || order.cancelled) return exitToMarket(reason);
    if (order.poolAddress !== pool.poolAddress) {
      throw new Error("[dlmm-pro-limit-orders] cancel refused: order does not belong to the pool");
    }
    if (!limitOrderGroupEnabled(pool, CLOSE_LIMIT_ORDER_GROUP)) {
      throw new Error(
        "[dlmm-pro-limit-orders] cancel refused: close-limit-order is disabled on-chain",
      );
    }
    const cancelBuilt = await deps.port.buildCancelLimitOrder({
      order,
      minAmountXAtomic: "0",
      minAmountYAtomic: "0",
    });
    const txSignatures: string[] = [await sendBuilt(cancelBuilt)];
    const closeBuilt = await deps.port.buildCloseLimitOrder({ order });
    txSignatures.push(await sendBuilt(closeBuilt));
    const exit = await deps.marketExit(reason);
    return {
      kind: "cancelled",
      reason,
      txSignatures,
      marketExitTxSignatures: exit.txSignatures,
    };
  }

  async function executeHold(
    order: DlmmProLimitOrderRead | null,
  ): Promise<DlmmProLimitUnwindExecution> {
    if (order === null) return exitToMarket("order-missing");
    if (order.poolAddress !== pool.poolAddress) return exitToMarket("order-pool-mismatch");
    const current = await inspectLimitUnwindFill(deps.port, {
      poolAddress: pool.poolAddress,
      nftMint: order.nftMint,
      ownerAddress: deps.ownerAddress,
    });
    if (current === null) return exitToMarket("order-missing");
    if (current.cancelled) return exitToMarket("order-cancelled");
    if (current.filled) return cancelAndExit(current, "filled");
    return { kind: "holding", order: current };
  }

  async function executePlacement(plan: PlacementPlan): Promise<DlmmProLimitUnwindExecution> {
    const refusal = placementRefusal(
      pool,
      evaluateVenueLiveGate(DLMM_PRO_VENUE_ID, deps.gate),
      plan,
    );
    if (refusal !== null) return exitToMarket(refusal);
    const { Keypair } = await import("@solana/web3.js");
    const nft = Keypair.generate();
    let built: Awaited<ReturnType<DlmmProSdkPort["buildOpenLimitOrder"]>>;
    try {
      built = await deps.port.buildOpenLimitOrder({
        poolAddress: pool.poolAddress,
        ownerAddress: deps.ownerAddress,
        payerAddress: deps.ownerAddress,
        nftMint: nft.publicKey.toBase58(),
        tokenMint: pool.tokenX.mint,
        isAskSide: true,
        maxAmountAtomic: plan.maxAmountAtomic,
        ticks: plan.ticks,
      });
    } catch (error) {
      return exitToMarket(`placement-rejected: ${formatError(error)}`);
    }
    const signature = await sendBuilt(built, nft);
    return {
      kind: "placed",
      txSignatures: [signature],
      limitOrderAddress: built.limitOrderAddress,
      nftMint: nft.publicKey.toBase58(),
      nftAccount: built.nftAccount,
    };
  }

  switch (plan.kind) {
    case "fallback-market-exit":
      return exitToMarket(plan.reason);
    case "cancel-and-market-exit":
      return cancelAndExit(input.existingOrder, plan.reason);
    case "hold-limit-order":
      return executeHold(input.existingOrder);
    case "place-limit-order":
      return executePlacement(plan);
  }
}
