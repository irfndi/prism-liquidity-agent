/**
 * Pure decision table for the autonomous EVM micro-canary lane.
 *
 * Kept separate from the Effect/RPC tick so the whole policy — one-position
 * invariant, EXIT sovereignty, daily caps and per-pool cooldown — is testable
 * without a chain, a clock or a database. The tick only assembles state,
 * executes the returned action, and persists the outcome.
 *
 * Invariants:
 *  - at most ONE position may be open or pending; a pending (ambiguous mint)
 *    row blocks every ENTER until recovery resolves it;
 *  - EXIT decisions ignore `enabled`, daily caps and cooldown (capital
 *    protection is sovereign); only paper mode idles the lane entirely;
 *  - a recovered mint requires a gas-pricing native price like any live
 *    transaction, so the lane idles with an explicit reason instead of
 *    guessing one;
 *  - an unknown/unpriceable mark never fabricates a drawdown: the loss-cap
 *    exit needs a measured mark.
 */
import type { EvmCanaryDailyCaps, EvmCanaryTradeRecord } from "../evm-canary-ledger.js";
import { EVM_LIVE_HARD_MAX_SIZE_USD, type EvmLiveChainKey } from "./evm-live-guardrails.js";

export interface EvmCanaryPolicy {
  readonly enabled: boolean;
  readonly paperTrading: boolean;
  readonly chain: EvmLiveChainKey;
  readonly pools: ReadonlyArray<string>;
  readonly maxSizeUsd: number;
  readonly maxGasUsd: number;
  readonly maxHoldMs: number;
  readonly entryCooldownMs: number;
  readonly maxDailyEntries: number;
  readonly maxDailyLossUsd: number;
  readonly maxDailyGasUsd: number;
  readonly exitLossPct: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  /** Operator-supplied native-asset USD price; 0/null = unset. */
  readonly nativePriceUsd: number;
}

export type EvmCanaryPositionObservation =
  | {
      readonly kind: "tracked";
      /** Measured mark in USD; null when a price leg is unmeasurable. */
      readonly markUsd: number | null;
      readonly currentTick: number;
      readonly tickLower: number;
      readonly tickUpper: number;
    }
  | { readonly kind: "missing" }
  | { readonly kind: "read-failed"; readonly reason: string };

export interface EvmCanaryOpenPositionState {
  readonly trade: EvmCanaryTradeRecord;
  readonly observation: EvmCanaryPositionObservation;
  /**
   * Consecutive ticks on the ADVERSE side of the band: strictly below
   * `tickLower` when the settlement quote is token1, strictly above
   * `tickUpper` when it is token0 (the resting side flips with the band).
   */
  readonly adverseStreak: number;
}

export interface EvmCanaryPendingTradeState {
  readonly trade: EvmCanaryTradeRecord;
  /** Broadcast mint hash from the ambiguous attempt; null = unrecoverable. */
  readonly recoveryHash: string | null;
}

export interface EvmCanaryPoolActivity {
  readonly poolAddress: string;
  readonly atMs: number;
}

export interface EvmCanaryDecisionState {
  readonly openPositions: ReadonlyArray<EvmCanaryOpenPositionState>;
  readonly pendingTrades: ReadonlyArray<EvmCanaryPendingTradeState>;
  readonly caps: EvmCanaryDailyCaps;
  /** Latest lane activity per pool (from the ledger), for the re-entry cooldown. */
  readonly poolActivity: ReadonlyArray<EvmCanaryPoolActivity>;
}

export type EvmCanaryCloseReason = "max-hold" | "loss-cap" | "adverse-range" | "external-vanish";

export type EvmCanaryIdleCode =
  | "paper-mode"
  | "lane-disabled"
  | "no-pools"
  | "invalid-config"
  | "pending-without-hash"
  | "native-price-unset"
  | "close-blocked-no-price"
  | "daily-entry-cap"
  | "daily-gas-unknown"
  | "daily-gas-cap"
  | "daily-loss-unknown"
  | "daily-loss-cap"
  | "cooldown"
  | "ledger-unavailable";

export type EvmCanaryAction =
  | { readonly kind: "idle"; readonly code: EvmCanaryIdleCode; readonly detail: string }
  | {
      readonly kind: "recover";
      readonly tradeId: string;
      readonly poolAddress: string;
      readonly previousMintTxHash: string;
    }
  | {
      readonly kind: "open";
      readonly poolAddress: string;
      readonly sizeUsd: number;
      readonly lowerDropPct: number;
      readonly upperDropPct: number;
    }
  | {
      readonly kind: "close";
      readonly tradeId: string;
      readonly poolAddress: string;
      readonly reason: EvmCanaryCloseReason;
    }
  | {
      readonly kind: "hold";
      readonly tradeId: string;
      readonly poolAddress: string;
      readonly reason: string;
    };

function idle(code: EvmCanaryIdleCode, detail: string): EvmCanaryAction {
  return { kind: "idle", code, detail };
}

function normalizePool(pool: string): string {
  return pool.trim().toLowerCase();
}

function isMeasuredPositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/** `0` means "any realized loss blocks", a positive cap is inclusive. */
function dailyLossCapBreached(lossUsd: number, capUsd: number): boolean {
  if (!Number.isFinite(capUsd) || capUsd < 0) return true;
  if (!Number.isFinite(lossUsd)) return true;
  return capUsd === 0 ? lossUsd > 0 : lossUsd >= capUsd;
}

function cooldownEligible(
  poolAddress: string,
  state: EvmCanaryDecisionState,
  policy: EvmCanaryPolicy,
  nowMs: number,
): boolean {
  const pool = normalizePool(poolAddress);
  let latest: number | null = null;
  for (const activity of state.poolActivity) {
    if (normalizePool(activity.poolAddress) !== pool) continue;
    if (latest === null || activity.atMs > latest) latest = activity.atMs;
  }
  if (latest === null) return true;
  return nowMs - latest >= policy.entryCooldownMs;
}

function decideOpenExit(
  position: EvmCanaryOpenPositionState,
  policy: EvmCanaryPolicy,
  nowMs: number,
): EvmCanaryAction {
  const trade = position.trade;
  const observation = position.observation;
  if (observation.kind === "missing") {
    return {
      kind: "close",
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      reason: "external-vanish",
    };
  }
  // The timebox needs no position read: closing by tokenId works even while
  // the mark is unreadable, so a read failure can never wedge the lane.
  if (nowMs - trade.openedAtMs > policy.maxHoldMs) {
    return {
      kind: "close",
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      reason: "max-hold",
    };
  }
  if (observation.kind === "read-failed") {
    return {
      kind: "hold",
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      reason: `chain-read-unavailable: ${observation.reason}`,
    };
  }
  const mark = observation.markUsd;
  if (
    mark !== null &&
    Number.isFinite(mark) &&
    isMeasuredPositive(trade.depositedUsd) &&
    (trade.depositedUsd - mark) / trade.depositedUsd > policy.exitLossPct
  ) {
    return {
      kind: "close",
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      reason: "loss-cap",
    };
  }
  if (position.adverseStreak >= 2) {
    return {
      kind: "close",
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      reason: "adverse-range",
    };
  }
  return {
    kind: "hold",
    tradeId: trade.tradeId,
    poolAddress: trade.poolAddress,
    reason:
      position.adverseStreak === 1
        ? "adverse-range (first observation; second consecutive tick exits)"
        : "holding (inside the band or on the resting side)",
  };
}

function nextPool(
  policy: EvmCanaryPolicy,
  state: EvmCanaryDecisionState,
  nowMs: number,
): string | null {
  for (const pool of policy.pools) {
    if (cooldownEligible(pool, state, policy, nowMs)) return normalizePool(pool);
  }
  return null;
}

interface EnterGateMode {
  /**
   * Live readiness gates (`EVM_LIVE_ENABLED`, native gas price) apply to the
   * live lane only; the paper-shadow table models the same caps and simulator
   * gas schedule without pretending a live broadcast is possible.
   */
  readonly requireLiveReadiness: boolean;
}

/** ENTER capability gates (everything except the per-pool cooldown). */
// oxlint-disable-next-line complexity -- ordered fail-closed ENTER gate list.
function enterGateIdle(
  state: EvmCanaryDecisionState,
  policy: EvmCanaryPolicy,
  mode: EnterGateMode,
): EvmCanaryAction | null {
  if (mode.requireLiveReadiness && !policy.enabled) {
    return idle("lane-disabled", "EVM_LIVE_ENABLED=false; no new position opens");
  }
  if (policy.pools.length === 0) {
    return idle("no-pools", "EVM_LIVE_POOLS is empty; the lane never guesses a pool");
  }
  if (
    !isMeasuredPositive(policy.maxSizeUsd) ||
    !Number.isFinite(policy.maxGasUsd) ||
    policy.maxGasUsd <= 0 ||
    !Number.isFinite(policy.exitLossPct) ||
    policy.exitLossPct <= 0 ||
    policy.exitLossPct >= 1 ||
    !(policy.upperDropPct < policy.lowerDropPct)
  ) {
    return idle("invalid-config", "lane size/gas/exit/range configuration is invalid");
  }
  if (mode.requireLiveReadiness && !isMeasuredPositive(policy.nativePriceUsd)) {
    return idle(
      "native-price-unset",
      "set EVM_LIVE_NATIVE_PRICE_USD to price the gas ceiling; the lane never invents a native price",
    );
  }
  if (state.caps.entriesToday >= policy.maxDailyEntries) {
    return idle(
      "daily-entry-cap",
      `today's entries ${state.caps.entriesToday} reached EVM_LIVE_MAX_DAILY_ENTRIES ${policy.maxDailyEntries}`,
    );
  }
  if (state.caps.gasUsdToday === null) {
    return idle(
      "daily-gas-unknown",
      "today's gas is unmeasured; the ENTER gas projection fails closed",
    );
  }
  if (state.caps.gasUsdToday + policy.maxGasUsd > policy.maxDailyGasUsd) {
    return idle(
      "daily-gas-cap",
      `today's gas $${state.caps.gasUsdToday.toFixed(4)} plus this entry's $${policy.maxGasUsd} gas ceiling exceeds EVM_LIVE_MAX_DAILY_GAS_USD ${policy.maxDailyGasUsd}`,
    );
  }
  if (state.caps.realizedLossUsdToday === null) {
    return idle(
      "daily-loss-unknown",
      "today's realized loss is unmeasured; the ENTER loss cap fails closed",
    );
  }
  if (dailyLossCapBreached(state.caps.realizedLossUsdToday, policy.maxDailyLossUsd)) {
    return idle(
      "daily-loss-cap",
      `today's realized loss $${state.caps.realizedLossUsdToday.toFixed(2)} reached EVM_LIVE_MAX_DAILY_LOSS_USD ${policy.maxDailyLossUsd}`,
    );
  }
  return null;
}

/**
 * Decide the single next action. Precedence: paper-mode idle -> pending
 * recovery -> open-position EXIT/HOLD -> ENTER gates -> idle.
 */
export function decideEvmCanaryAction(
  state: EvmCanaryDecisionState,
  policy: EvmCanaryPolicy,
  nowMs: number,
): EvmCanaryAction {
  // EXIT sovereignty: an open position is evaluated before paper mode and
  // every ENTER gate. Paper mode only stops new entries/recovery.
  const open = state.openPositions[0];
  if (open !== undefined) return decideOpenExit(open, policy, nowMs);
  if (policy.paperTrading) {
    return idle("paper-mode", "PAPER_TRADING=true; the EVM live lane stays idle");
  }
  const pending = state.pendingTrades[0];
  if (pending !== undefined) {
    if (pending.recoveryHash === null || pending.recoveryHash.trim() === "") {
      return idle(
        "pending-without-hash",
        `pending trade ${pending.trade.tradeId} has no recoverable mint hash; no new position may open`,
      );
    }
    if (!isMeasuredPositive(policy.nativePriceUsd)) {
      return idle(
        "native-price-unset",
        "pending mint recovery needs EVM_LIVE_NATIVE_PRICE_USD to price its gas ceiling",
      );
    }
    return {
      kind: "recover",
      tradeId: pending.trade.tradeId,
      poolAddress: pending.trade.poolAddress,
      previousMintTxHash: pending.recoveryHash,
    };
  }
  const gate = enterGateIdle(state, policy, { requireLiveReadiness: true });
  if (gate !== null) return gate;
  return openActionFor(policy, state, nowMs);
}

/**
 * Paper-shadow decision table: the same EXIT ladder, ENTER caps and per-pool
 * cooldown as `decideEvmCanaryAction`, without the live-only readiness gates
 * (`EVM_LIVE_ENABLED`, paper mode and the gas-pricing native price). A paper
 * run is offline evidence: it may open a simulated position while the live lane
 * is disabled, and it never touches a wallet, RPC or ledger.
 */
export function decideEvmCanaryPaperAction(
  state: EvmCanaryDecisionState,
  policy: EvmCanaryPolicy,
  nowMs: number,
): EvmCanaryAction {
  const open = state.openPositions[0];
  if (open !== undefined) return decideOpenExit(open, policy, nowMs);
  const gate = enterGateIdle(state, policy, { requireLiveReadiness: false });
  if (gate !== null) return gate;
  return openActionFor(policy, state, nowMs);
}

function openActionFor(
  policy: EvmCanaryPolicy,
  state: EvmCanaryDecisionState,
  nowMs: number,
): EvmCanaryAction {
  const pool = nextPool(policy, state, nowMs);
  if (pool === null) {
    return idle(
      "cooldown",
      `every configured pool is inside its EVM_LIVE_ENTRY_COOLDOWN_MS ${policy.entryCooldownMs} window`,
    );
  }
  return {
    kind: "open",
    poolAddress: pool,
    sizeUsd: Math.min(policy.maxSizeUsd, EVM_LIVE_HARD_MAX_SIZE_USD),
    lowerDropPct: policy.lowerDropPct,
    upperDropPct: policy.upperDropPct,
  };
}
