/**
 * Autonomous EVM micro-canary lane tick.
 *
 * One tick = read the isolated ledger + chain state, decide ONE action through
 * the pure `evm-canary-decision` table, execute at most one transaction
 * sequence, and persist every outcome (including failures) back to the ledger.
 *
 * Boundaries:
 *  - the lane never opens a second position while one is open or `pending`;
 *  - EXIT is sovereign: age, measured loss, a two-tick adverse-side break or an
 *    externally vanished position close even when the lane is disabled or its
 *    daily caps are exhausted;
 *  - daily caps are derived from the ledger (UTC day), never from memory;
 *  - every transaction still passes the pure guardrails (hard $20 / 1-slot
 *    caps, exact finite approvals, per-transaction gas ceiling);
 *  - unmeasured money is NULL in the ledger, never a fabricated zero.
 */
import { randomUUID } from "node:crypto";
import * as Effect from "effect/Effect";
import {
  EVM_CANARY_PROTOCOL_BY_CHAIN,
  summarizeEvmCanaryDay,
  type EvmCanaryChain,
  type EvmCanaryDailyCaps,
  type EvmCanaryLedger,
  type EvmCanaryTradeInsert,
  type EvmCanaryTradeRecord,
} from "../evm-canary-ledger.js";
import { createLogger } from "../logger.js";
import {
  closeMicroCanaryPosition,
  openMicroCanaryPosition,
  type EvmClmmLivePort,
} from "./evm-clmm-live.js";
import type { EvmMicroCanaryFailure, EvmMicroCanaryOpenResult } from "./evm-clmm-result.js";
import {
  decideEvmCanaryAction,
  type EvmCanaryAction,
  type EvmCanaryDecisionState,
  type EvmCanaryIdleCode,
  type EvmCanaryOpenPositionState,
  type EvmCanaryPendingTradeState,
  type EvmCanaryPolicy,
  type EvmCanaryPoolActivity,
  type EvmCanaryPositionObservation,
} from "./evm-canary-decision.js";
import {
  evmAmountUsd,
  evmBasePriceSettlement,
  evmClmmPositionValue,
} from "./evm-clmm-position-value.js";
import { receiptGasUsd } from "./evm-clmm-context.js";
import {
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_SETTLEMENT_TOKENS,
  type EvmSequentialNonceManager,
} from "./evm-live-guardrails.js";
import { EVM_CLMM_CONTRACTS } from "./evm-viem-port.js";

const logger = createLogger("evm-canary-lane");

/** UTC-midnight start of the day containing `nowMs`. */
export function utcDayStartMs(nowMs: number): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export interface EvmCanaryTickDeps {
  readonly policy: EvmCanaryPolicy;
  readonly ledger: EvmCanaryLedger;
  readonly port: EvmClmmLivePort;
  readonly nonceManager: EvmSequentialNonceManager;
  /**
   * Consecutive ADVERSE-side observation counter per trade, process-local by
   * design: a restart re-arms the two-tick confirmation instead of acting on a
   * single post-restart observation. The adverse side is `tick < tickLower`
   * when the settlement quote is token1 and `tick > tickUpper` when it is
   * token0 (the single-sided band sits above spot in that case).
   */
  readonly adverseStreak: Map<string, number>;
}

export type EvmCanaryTickDecision = "idle" | "hold" | "recover" | "open" | "close" | "error";

export interface EvmCanaryTickResult {
  readonly atMs: number;
  readonly decision: EvmCanaryTickDecision;
  readonly reason: string;
  readonly code: EvmCanaryIdleCode | null;
  readonly caps: EvmCanaryDailyCaps;
  readonly openCount: number;
  readonly pendingCount: number;
  readonly tradeId: string | null;
  readonly poolAddress: string | null;
  readonly txHashes: ReadonlyArray<string>;
  readonly gasUsd: number | null;
  readonly realizedPnlUsd: number | null;
}

const EMPTY_CAPS: EvmCanaryDailyCaps = {
  entriesToday: 0,
  gasUsdToday: 0,
  realizedLossUsdToday: 0,
};

type ReadResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "non-Error thrown";
}

function attempt<T>(run: () => Promise<T>): Effect.Effect<ReadResult<T>, never> {
  return Effect.tryPromise({ try: run, catch: (cause) => new Error(errorText(cause)) }).pipe(
    Effect.map((value): ReadResult<T> => ({ ok: true, value })),
    Effect.catch((error) => Effect.succeed<ReadResult<T>>({ ok: false, error: error.message })),
  );
}

function readLedger<T>(run: () => Effect.Effect<T, Error>): Effect.Effect<ReadResult<T>, never> {
  return run().pipe(
    Effect.map((value): ReadResult<T> => ({ ok: true, value })),
    Effect.catch((error) => Effect.succeed<ReadResult<T>>({ ok: false, error: error.message })),
  );
}

function baseResult(
  atMs: number,
  decision: EvmCanaryTickDecision,
  reason: string,
  caps: EvmCanaryDailyCaps,
  extra: Partial<Omit<EvmCanaryTickResult, "atMs" | "decision" | "reason" | "caps">> = {},
): EvmCanaryTickResult {
  return {
    atMs,
    decision,
    reason,
    code: extra.code ?? null,
    caps,
    openCount: extra.openCount ?? 0,
    pendingCount: extra.pendingCount ?? 0,
    tradeId: extra.tradeId ?? null,
    poolAddress: extra.poolAddress ?? null,
    txHashes: extra.txHashes ?? [],
    gasUsd: extra.gasUsd ?? null,
    realizedPnlUsd: extra.realizedPnlUsd ?? null,
  };
}

function finish(result: EvmCanaryTickResult): EvmCanaryTickResult {
  const data = {
    decision: result.decision,
    reason: result.reason,
    code: result.code,
    entriesToday: result.caps.entriesToday,
    gasUsdToday: result.caps.gasUsdToday,
    realizedLossUsdToday: result.caps.realizedLossUsdToday,
    openCount: result.openCount,
    pendingCount: result.pendingCount,
    tradeId: result.tradeId,
    poolAddress: result.poolAddress,
    txHashes: result.txHashes,
    gasUsd: result.gasUsd,
    realizedPnlUsd: result.realizedPnlUsd,
    atMs: result.atMs,
  };
  if (result.decision === "error") logger.warn("[evm-lane] tick failed", data);
  else logger.info("[evm-lane] tick", data);
  return result;
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------

interface MarketView {
  readonly quoteIsToken0: boolean;
  readonly baseToken: string;
  readonly baseDecimals: number | null;
  readonly basePriceSettlement: number | null;
}

function settlementFor(chain: EvmCanaryChain) {
  return EVM_LIVE_SETTLEMENT_TOKENS[chain];
}

function resolveQuoteSide(
  meta: { readonly token0: string; readonly token1: string },
  settlementAddress: string,
): boolean | null {
  const settlement = settlementAddress.toLowerCase();
  if (meta.token0.toLowerCase() === settlement) return true;
  if (meta.token1.toLowerCase() === settlement) return false;
  return null;
}

function readBaseDecimals(
  deps: EvmCanaryTickDeps,
  baseToken: string,
): Effect.Effect<ReadResult<number>, never> {
  return attempt(() => deps.port.readErc20Decimals(baseToken));
}

function readMarket(
  deps: EvmCanaryTickDeps,
  poolAddress: string,
): Effect.Effect<MarketView | null, never> {
  // oxlint-disable-next-line complexity -- pool meta/slot/decimals reads + settlement-side resolution.
  return Effect.gen(function* () {
    const settlement = settlementFor(deps.policy.chain);
    const reads = yield* Effect.all(
      [
        attempt(() => deps.port.readPoolMeta(poolAddress)),
        attempt(() => deps.port.readPoolSlot0(poolAddress)),
      ],
      { concurrency: 2 },
    );
    const [meta, slot0] = reads;
    if (!meta.ok || !slot0.ok) return null;
    const quoteIsToken0 = resolveQuoteSide(meta.value, settlement.address);
    if (quoteIsToken0 === null) return null;
    const baseToken = quoteIsToken0 ? meta.value.token1 : meta.value.token0;
    const decimals = yield* readBaseDecimals(deps, baseToken);
    if (!decimals.ok) {
      return { quoteIsToken0, baseToken, baseDecimals: null, basePriceSettlement: null };
    }
    const basePriceSettlement = evmBasePriceSettlement({
      sqrtPriceX96: slot0.value.sqrtPriceX96,
      settlementDecimals: settlement.decimals,
      baseDecimals: decimals.value,
      quoteIsToken0,
    });
    return {
      quoteIsToken0,
      baseToken,
      baseDecimals: decimals.value,
      basePriceSettlement,
    };
  });
}

function observePosition(
  deps: EvmCanaryTickDeps,
  trade: EvmCanaryTradeRecord,
): Effect.Effect<EvmCanaryPositionObservation, never> {
  // oxlint-disable-next-line complexity -- owner/position/slot/decimals reconciliation + streak bookkeeping.
  return Effect.gen(function* () {
    const resetStreak = () => deps.adverseStreak.set(trade.tradeId, 0);
    if (trade.tokenId === null) {
      resetStreak();
      return {
        kind: "read-failed",
        reason: "open row has no tokenId; refusing a blind close",
      } satisfies EvmCanaryPositionObservation;
    }
    let tokenId: bigint;
    try {
      tokenId = BigInt(trade.tokenId);
    } catch {
      resetStreak();
      return {
        kind: "read-failed",
        reason: `open row tokenId "${trade.tokenId}" is not an integer`,
      } satisfies EvmCanaryPositionObservation;
    }
    const npm = EVM_CLMM_CONTRACTS[deps.policy.chain].nonfungiblePositionManager;
    const owner = yield* attempt(() => deps.port.readNpmOwnerStatus(npm, tokenId));
    if (!owner.ok) {
      resetStreak();
      return {
        kind: "read-failed",
        reason: owner.error,
      } satisfies EvmCanaryPositionObservation;
    }
    if (owner.value === "missing") {
      resetStreak();
      return { kind: "missing" } satisfies EvmCanaryPositionObservation;
    }
    if (owner.value === "unknown") {
      resetStreak();
      return {
        kind: "read-failed",
        reason: "owner status unknown (transport failure or an undecodable revert)",
      } satisfies EvmCanaryPositionObservation;
    }
    const reads = yield* Effect.all(
      [
        attempt(() => deps.port.readNpmPosition(npm, tokenId)),
        attempt(() => deps.port.readPoolSlot0(trade.poolAddress)),
      ],
      { concurrency: 2 },
    );
    const [position, slot0] = reads;
    if (!position.ok) {
      resetStreak();
      return { kind: "read-failed", reason: position.error };
    }
    if (!slot0.ok) {
      resetStreak();
      return { kind: "read-failed", reason: slot0.error };
    }
    const settlement = settlementFor(deps.policy.chain);
    const quoteIsToken0 = resolveQuoteSide(position.value, settlement.address);
    if (quoteIsToken0 === null) {
      resetStreak();
      return {
        kind: "read-failed",
        reason: "position does not hold the configured settlement token",
      };
    }
    const baseToken = quoteIsToken0 ? position.value.token1 : position.value.token0;
    const decimals = yield* readBaseDecimals(deps, baseToken);
    const value = decimals.ok
      ? evmClmmPositionValue({
          sqrtPriceX96: slot0.value.sqrtPriceX96,
          liquidity: position.value.liquidity,
          tickLower: position.value.tickLower,
          tickUpper: position.value.tickUpper,
          settlementDecimals: settlement.decimals,
          baseDecimals: decimals.value,
          quoteIsToken0,
        })
      : null;
    const adverse = quoteIsToken0
      ? slot0.value.tick > position.value.tickUpper
      : slot0.value.tick < position.value.tickLower;
    const previous = deps.adverseStreak.get(trade.tradeId) ?? 0;
    deps.adverseStreak.set(trade.tradeId, adverse ? previous + 1 : 0);
    return {
      kind: "tracked",
      markUsd: value === null ? null : value.totalUsd,
      currentTick: slot0.value.tick,
      tickLower: position.value.tickLower,
      tickUpper: position.value.tickUpper,
    } satisfies EvmCanaryPositionObservation;
  });
}

// ---------------------------------------------------------------------------
// Ledger writes
// ---------------------------------------------------------------------------

function newTradeId(prefix: "pending" | "failed", chain: EvmCanaryChain, atMs: number): string {
  return `${prefix}-${chain}-${atMs}-${randomUUID().slice(0, 8)}`;
}

function describeHashes(hashes: ReadonlyArray<string>): string {
  return hashes.length === 0 ? "none" : hashes.join(",");
}

function openFailureNotes(failure: EvmMicroCanaryFailure, nonce: number | null): string {
  return [
    `stage=${failure.stage}`,
    `submitted=${failure.submitted === "unknown" ? "unknown" : "false"}`,
    `attemptedNonce=${nonce === null ? "unknown" : String(nonce)}`,
    `txHashes=${describeHashes(failure.txHashes)}`,
    `replacementTxHash=${failure.replacementTxHash ?? "none"}`,
    `reason=${failure.reason}`,
  ].join(" ");
}

interface PendingClassification {
  readonly kind: "pending" | "failed";
  readonly hash: string | null;
  readonly notes: string;
}

function classifyOpenFailure(
  deps: EvmCanaryTickDeps,
  failure: EvmMicroCanaryFailure,
): Effect.Effect<PendingClassification, never> {
  const hash = failure.mintTxHash;
  const notes = openFailureNotes(failure, failure.attemptedNonce);
  // Only a MINT-stage ambiguous broadcast can have created a position. An
  // approval-stage unknown means no mint ran: retry later, never wedge on a
  // pending-without-hash row.
  if (failure.stage !== "mint") {
    return Effect.succeed({ kind: "failed", hash, notes });
  }
  if (failure.submitted === "unknown") {
    return Effect.succeed({ kind: "pending", hash, notes: `${notes} | ambiguous broadcast` });
  }
  if (hash === null) {
    return Effect.succeed({ kind: "failed", hash, notes });
  }
  return attempt(() => deps.port.waitForReceipt(hash)).pipe(
    Effect.map((receipt): PendingClassification => {
      if (!receipt.ok) {
        return { kind: "pending", hash, notes: `${notes} | receipt unreadable` };
      }
      if (receipt.value.status === "reverted") {
        return { kind: "failed", hash, notes: `${notes} | mint reverted` };
      }
      return { kind: "pending", hash, notes: `${notes} | mint landed but was not resolved` };
    }),
  );
}

function insertTrade(
  deps: EvmCanaryTickDeps,
  trade: EvmCanaryTradeInsert,
): Effect.Effect<ReadResult<void>, never> {
  return readLedger(() => deps.ledger.insertEvmCanaryTrade(trade));
}

function updateTrade(
  deps: EvmCanaryTickDeps,
  tradeId: string,
  patch: Parameters<EvmCanaryLedger["updateEvmCanaryTrade"]>[1],
): Effect.Effect<ReadResult<void>, never> {
  return readLedger(() => deps.ledger.updateEvmCanaryTrade(tradeId, patch));
}

function ensureSigner(deps: EvmCanaryTickDeps): string | null {
  const signer = deps.port.signerAddress;
  return signer === null ? "no local EVM signer is configured for the lane" : signer;
}

/** Sum measured gas; an unknown leg keeps the total unknown (never a partial sum). */
function addMeasuredGas(base: number | null, extra: number | null): number | null {
  return base === null || extra === null ? null : base + extra;
}

/** Entry-side gas basis: v70 component, or the legacy lifetime total. */
function entryGasBasis(trade: EvmCanaryTradeRecord): number | null {
  return trade.entryGasUsd ?? trade.liveGasUsd;
}

/** Cumulative close-only gas; a prior unknown stays unknown, never reset to 0. */
function cumulativeCloseGas(
  trade: EvmCanaryTradeRecord,
  attemptGasUsd: number | null,
  txHashes: ReadonlyArray<string>,
): number | null {
  // `null` means either legacy (no components) or a poisoned prior attempt.
  // A row without entry components is legacy: treat its close gas as 0.
  const prior = trade.closeGasUsd ?? (trade.entryGasUsd === null ? 0 : null);
  if (prior === null) return null;
  if (attemptGasUsd !== null) return prior + attemptGasUsd;
  return txHashes.length === 0 ? prior : null;
}

/** Lifetime total = entry basis + close-only gas (unknown if either leg is). */
function lifetimeGas(trade: EvmCanaryTradeRecord, closeGasUsd: number | null): number | null {
  return addMeasuredGas(entryGasBasis(trade), closeGasUsd);
}

/**
 * Total entry gas for a recovered mint: the approval gas persisted at broadcast
 * (v69 `pre_mint_gas_usd`) plus the recovered mint's gas, exactly once. A row
 * without the pre-mint column stays unknown rather than guessing.
 */
function recoveryTotalGas(trade: EvmCanaryTradeRecord, mintGasUsd: number | null): number | null {
  return trade.preMintGasUsd === null ? null : addMeasuredGas(trade.preMintGasUsd, mintGasUsd);
}

/** A failed lifecycle write is a tick failure, never a reported transition. */
function writeFailed(
  nowMs: number,
  error: string,
  state: {
    readonly caps: EvmCanaryDailyCaps;
    readonly openCount: number;
    readonly pendingCount: number;
  },
  tradeId: string,
  poolAddress: string,
): EvmCanaryTickResult {
  return baseResult(nowMs, "error", `ledger write failed: ${error}`, state.caps, {
    ...state,
    tradeId,
    poolAddress,
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function executeOpen(
  deps: EvmCanaryTickDeps,
  action: Extract<EvmCanaryAction, { kind: "open" }>,
  state: {
    readonly caps: EvmCanaryDailyCaps;
    readonly openCount: number;
    readonly pendingCount: number;
  },
  nowMs: number,
): Effect.Effect<EvmCanaryTickResult, never> {
  // oxlint-disable-next-line complexity -- open orchestration: durable intent, mint and failure classification.
  return Effect.gen(function* () {
    const signer = ensureSigner(deps);
    if (signer === null) {
      return baseResult(nowMs, "error", "no EVM signer configured for the lane", state.caps, {
        ...state,
      });
    }
    const settlement = settlementFor(deps.policy.chain);
    const remainingGasBudget =
      state.caps.gasUsdToday === null
        ? null
        : Math.max(0, deps.policy.maxDailyGasUsd - state.caps.gasUsdToday);
    const market = yield* readMarket(deps, action.poolAddress);
    // Durable pre-broadcast intent: a row must exist BEFORE any transaction is
    // signed, otherwise a crash (or a failed post-mint write) could leave an
    // unrecorded position and a later tick would open a second one. The row
    // starts pending with no hash; every outcome updates THIS row.
    const tradeId = newTradeId("pending", deps.policy.chain, nowMs);
    const intent = yield* insertTrade(deps, {
      tradeId,
      chain: deps.policy.chain,
      chainId: settlement.chainId,
      protocol: EVM_CANARY_PROTOCOL_BY_CHAIN[deps.policy.chain],
      poolAddress: action.poolAddress.toLowerCase(),
      tokenId: null,
      settlementSymbol: settlement.symbol,
      status: "pending",
      openedAtMs: nowMs,
      closedAtMs: null,
      // The deposit is unmeasured until the mint receipt says otherwise; the
      // NOT NULL column carries the planned size and the notes say so.
      depositedUsd: action.sizeUsd,
      liveFillPriceUsd: null,
      liveGasUsd: null,
      liveFeesUsd: null,
      liveNetPnlUsd: null,
      entryGasUsd: 0,
      closeGasUsd: 0,
      paperFillPriceUsd: null,
      paperGasUsd: null,
      openTxHash: null,
      closeTxHash: null,
      notes: `intent=pre-broadcast mint; deposit unmeasured (planned $${action.sizeUsd})`,
    });
    if (!intent.ok) {
      // No durable intent row means no broadcast: fail closed and retry later.
      return baseResult(nowMs, "error", `intent write failed: ${intent.error}`, state.caps, {
        ...state,
        poolAddress: action.poolAddress,
      });
    }
    const opened = yield* attempt<EvmMicroCanaryOpenResult>(() =>
      openMicroCanaryPosition({
        chain: deps.policy.chain,
        enabled: deps.policy.enabled,
        poolAddress: action.poolAddress,
        ownerAddress: signer,
        sizeUsd: action.sizeUsd,
        openPositions: state.openCount,
        lowerDropPct: action.lowerDropPct,
        upperDropPct: action.upperDropPct,
        nativePriceUsd: deps.policy.nativePriceUsd,
        configMaxSizeUsd: deps.policy.maxSizeUsd,
        configMaxOpenPositions: EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
        maxGasUsd: deps.policy.maxGasUsd,
        entryGasBudgetUsd: remainingGasBudget,
        port: deps.port,
        nonceManager: deps.nonceManager,
        onMintBroadcast: async (txHash, approvalGasUsd) => {
          // Promise boundary: the executor is promise-based, so the hash and
          // the approval gas already paid are persisted through the ledger's
          // Effect API BEFORE the receipt wait.
          const basePatch = {
            openTxHash: txHash,
            notes: `intent=pre-broadcast mint; broadcast=${txHash}; approvalGas=${approvalGasUsd ?? "unknown"}; receipt pending`,
          };
          const broadcastPatch =
            approvalGasUsd === null
              ? basePatch
              : { ...basePatch, liveGasUsd: approvalGasUsd, preMintGasUsd: approvalGasUsd };
          const persisted = await Effect.runPromise(updateTrade(deps, tradeId, broadcastPatch));
          if (!persisted.ok) throw new Error(persisted.error);
        },
      }),
    );
    if (!opened.ok) {
      yield* updateTrade(deps, tradeId, {
        notes: `intent=pre-broadcast mint; attempt threw: ${opened.error}; no position can be assumed`,
      });
      return baseResult(nowMs, "error", opened.error, state.caps, {
        ...state,
        tradeId,
        poolAddress: action.poolAddress,
      });
    }
    const result = opened.value;
    if (!result.ok) {
      const classified = yield* classifyOpenFailure(deps, result);
      const failurePatch = {
        status: classified.kind,
        // A failed attempt minted nothing (measured zero deposit); a pending
        // one keeps the planned size and names the unmeasured deposit.
        depositedUsd: classified.kind === "pending" ? action.sizeUsd : 0,
        openTxHash: classified.hash,
        entryGasUsd: result.gasPaidUsd,
        closeGasUsd: 0,
        notes:
          classified.kind === "pending"
            ? `${classified.notes} | deposit unmeasured (planned $${action.sizeUsd}); recovery pending`
            : classified.notes,
      };
      // The lifetime total is unknown when the mint cost is unknown (NULL);
      // the approval subtotal stays visible in pre_mint_gas_usd, never as the
      // trade's reported total.
      const updated = yield* updateTrade(deps, tradeId, {
        ...failurePatch,
        liveGasUsd: result.gasPaidUsd,
      });
      if (!updated.ok) {
        return baseResult(nowMs, "error", updated.error, state.caps, {
          ...state,
          tradeId,
          poolAddress: action.poolAddress,
        });
      }
      const decision: EvmCanaryTickDecision = classified.kind === "pending" ? "open" : "error";
      return baseResult(
        nowMs,
        decision,
        classified.kind === "pending" ? "mint outcome ambiguous; recorded pending" : result.reason,
        state.caps,
        {
          ...state,
          pendingCount: state.pendingCount + (classified.kind === "pending" ? 1 : 0),
          tradeId,
          poolAddress: action.poolAddress,
          txHashes: result.txHashes,
          gasUsd: result.gasPaidUsd,
        },
      );
    }
    const entryPrice = market === null ? null : market.basePriceSettlement;
    const depositedUsd = Number(result.quoteAmountAtomic) / 10 ** settlement.decimals;
    const updated = yield* updateTrade(deps, tradeId, {
      status: "open",
      tokenId: result.tokenId,
      depositedUsd,
      liveFillPriceUsd: entryPrice,
      liveGasUsd: result.gasPaidUsd,
      // The paper shadow replays the same plan: same entry price and measured
      // gas; its fees/PnL stay unmeasured (NULL) until an independent paper run
      // exists, never a fabricated zero.
      paperFillPriceUsd: entryPrice,
      paperGasUsd: result.gasPaidUsd,
      openTxHash: result.mintTxHash,
      notes: `single-sided quote mint; approvals=${result.approvalOutcomes.length}; ticks=[${result.ticks.tickLower},${result.ticks.tickUpper}]`,
    });
    if (!updated.ok) {
      // The position exists on chain but the row stays `pending`: that blocks
      // every later ENTER (never a second position) and is loud in the log.
      logger.error("[evm-lane] opened position but ledger update failed", {
        tradeId,
        tokenId: result.tokenId,
        txHash: result.mintTxHash,
        error: updated.error,
      });
      return baseResult(
        nowMs,
        "open",
        `opened ${result.tokenId} but ledger update failed; the pending row keeps the mint hash for next-tick recovery`,
        state.caps,
        {
          ...state,
          tradeId,
          poolAddress: action.poolAddress,
          txHashes: [result.mintTxHash],
          gasUsd: result.gasPaidUsd,
        },
      );
    }
    return baseResult(nowMs, "open", `opened tokenId ${result.tokenId}`, state.caps, {
      ...state,
      openCount: state.openCount + 1,
      tradeId,
      poolAddress: action.poolAddress,
      txHashes: [result.mintTxHash],
      gasUsd: result.gasPaidUsd,
    });
  });
}

function executeRecover(
  deps: EvmCanaryTickDeps,
  action: Extract<EvmCanaryAction, { kind: "recover" }>,
  trade: EvmCanaryTradeRecord,
  state: {
    readonly caps: EvmCanaryDailyCaps;
    readonly openCount: number;
    readonly pendingCount: number;
  },
  nowMs: number,
): Effect.Effect<EvmCanaryTickResult, never> {
  // oxlint-disable-next-line complexity -- recovery orchestration: receipt classification + idempotent re-plan.
  return Effect.gen(function* () {
    const signer = ensureSigner(deps);
    if (signer === null) {
      return baseResult(nowMs, "error", "no EVM signer configured for the lane", state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
      });
    }
    const settlement = settlementFor(deps.policy.chain);
    const receipt = yield* attempt(() => deps.port.waitForReceipt(action.previousMintTxHash));
    if (!receipt.ok) {
      const wrote = yield* updateTrade(deps, trade.tradeId, {
        notes: `${trade.notes ?? ""} | recovery receipt unreadable: ${receipt.error}`.trim(),
      });
      if (!wrote.ok)
        return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
      return baseResult(nowMs, "hold", "recovery receipt unreadable; staying pending", state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
        txHashes: [action.previousMintTxHash],
      });
    }
    if (receipt.value.status !== "success") {
      const revertedGas = receiptGasUsd(
        receipt.value,
        deps.policy.nativePriceUsd,
        settlement.chainId,
      );
      const gasUsd = recoveryTotalGas(trade, revertedGas);
      const wrote = yield* updateTrade(deps, trade.tradeId, {
        status: "failed",
        // A confirmed revert minted nothing: clear the planned deposit.
        depositedUsd: 0,
        liveGasUsd: gasUsd,
        entryGasUsd: gasUsd,
        closeGasUsd: 0,
        openTxHash: action.previousMintTxHash,
        notes: `${trade.notes ?? ""} | previous mint reverted on chain; no position exists`.trim(),
      });
      if (!wrote.ok)
        return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
      return baseResult(nowMs, "recover", "previous mint reverted; resend allowed", state.caps, {
        ...state,
        pendingCount: Math.max(0, state.pendingCount - 1),
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
        txHashes: [action.previousMintTxHash],
        gasUsd,
      });
    }
    const recovered = yield* attempt<EvmMicroCanaryOpenResult>(() =>
      openMicroCanaryPosition({
        chain: deps.policy.chain,
        enabled: deps.policy.enabled,
        poolAddress: trade.poolAddress,
        ownerAddress: signer,
        sizeUsd: trade.depositedUsd,
        openPositions: state.openCount + 1,
        lowerDropPct: deps.policy.lowerDropPct,
        upperDropPct: deps.policy.upperDropPct,
        nativePriceUsd: deps.policy.nativePriceUsd,
        configMaxSizeUsd: deps.policy.maxSizeUsd,
        configMaxOpenPositions: EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
        maxGasUsd: deps.policy.maxGasUsd,
        port: deps.port,
        nonceManager: deps.nonceManager,
        previousMintTxHash: action.previousMintTxHash,
      }),
    );
    if (!recovered.ok) {
      const wrote = yield* updateTrade(deps, trade.tradeId, {
        notes: `${trade.notes ?? ""} | recovery failed: ${recovered.error}`.trim(),
      });
      if (!wrote.ok)
        return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
      return baseResult(nowMs, "error", recovered.error, state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
      });
    }
    const result = recovered.value;
    if (!result.ok) {
      const wrote = yield* updateTrade(deps, trade.tradeId, {
        notes: `${trade.notes ?? ""} | recovery failed: ${result.reason} (${result.stage})`.trim(),
      });
      if (!wrote.ok)
        return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
      return baseResult(nowMs, "hold", `recovery not resolved: ${result.reason}`, state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
        txHashes: result.txHashes,
        gasUsd: result.gasPaidUsd,
      });
    }
    const market = yield* readMarket(deps, trade.poolAddress);
    const entryPrice = market === null ? null : market.basePriceSettlement;
    const depositedUsd = Number(result.quoteAmountAtomic) / 10 ** settlement.decimals;
    // Recovery only pays the mint now; approvals were paid before the pending
    // row was written, so the total adds that persisted pre-mint gas once.
    const gasUsd = recoveryTotalGas(trade, result.gasPaidUsd);
    const wrote = yield* updateTrade(deps, trade.tradeId, {
      status: "open",
      tokenId: result.tokenId,
      depositedUsd,
      liveFillPriceUsd: entryPrice,
      liveGasUsd: gasUsd,
      entryGasUsd: gasUsd,
      closeGasUsd: 0,
      paperFillPriceUsd: entryPrice,
      paperGasUsd: gasUsd,
      openTxHash: result.mintTxHash,
      notes: `recovered pending mint ${result.mintTxHash}; tokenId ${result.tokenId}`,
    });
    if (!wrote.ok) return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
    return baseResult(nowMs, "recover", `recovered tokenId ${result.tokenId}`, state.caps, {
      ...state,
      openCount: state.openCount + 1,
      pendingCount: Math.max(0, state.pendingCount - 1),
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      txHashes: [result.mintTxHash],
      gasUsd: result.gasPaidUsd,
    });
  });
}

interface CloseValue {
  readonly realizedPnlUsd: number | null;
}

// oxlint-disable-next-line complexity -- measured-leg composition + gas/deposit identity.
function closeRealizedValue(
  deps: EvmCanaryTickDeps,
  trade: EvmCanaryTradeRecord,
  market: MarketView,
  collected: { readonly amount0: string; readonly amount1: string },
  totalGasUsd: number | null,
): CloseValue {
  const settlement = settlementFor(deps.policy.chain);
  let amount0: bigint;
  let amount1: bigint;
  try {
    amount0 = BigInt(collected.amount0);
    amount1 = BigInt(collected.amount1);
  } catch {
    return { realizedPnlUsd: null };
  }
  const settlementAtomic = market.quoteIsToken0 ? amount0 : amount1;
  const baseAtomic = market.quoteIsToken0 ? amount1 : amount0;
  const settlementUsd = evmAmountUsd(settlementAtomic, settlement.decimals, 1);
  const baseUsd =
    baseAtomic === 0n
      ? 0
      : market.baseDecimals === null || market.basePriceSettlement === null
        ? null
        : evmAmountUsd(baseAtomic, market.baseDecimals, market.basePriceSettlement);
  if (
    settlementUsd === null ||
    baseUsd === null ||
    totalGasUsd === null ||
    !Number.isFinite(trade.depositedUsd)
  ) {
    return { realizedPnlUsd: null };
  }
  const realized = settlementUsd + baseUsd - trade.depositedUsd - totalGasUsd;
  return { realizedPnlUsd: Number.isFinite(realized) ? realized : null };
}

function executeClose(
  deps: EvmCanaryTickDeps,
  action: Extract<EvmCanaryAction, { kind: "close" }>,
  trade: EvmCanaryTradeRecord,
  state: {
    readonly caps: EvmCanaryDailyCaps;
    readonly openCount: number;
    readonly pendingCount: number;
  },
  nowMs: number,
): Effect.Effect<EvmCanaryTickResult, never> {
  // oxlint-disable-next-line complexity -- close orchestration: vanish/timebox paths + realized-value derivation.
  return Effect.gen(function* () {
    if (action.reason === "external-vanish") {
      const wrote = yield* updateTrade(deps, trade.tradeId, {
        status: "closed",
        closedAtMs: nowMs,
        liveNetPnlUsd: null,
        closeTxHash: null,
        closeGasUsd: 0,
        lastCloseAttemptAtMs: nowMs,
        notes: `external close: position ${trade.tokenId ?? "unknown"} no longer exists on chain; realized PnL unmeasured (NULL)`,
      });
      if (!wrote.ok) {
        return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
      }
      deps.adverseStreak.delete(trade.tradeId);
      return baseResult(
        nowMs,
        "close",
        "position vanished on chain; row closed with NULL realized",
        state.caps,
        {
          ...state,
          openCount: Math.max(0, state.openCount - 1),
          tradeId: trade.tradeId,
          poolAddress: trade.poolAddress,
        },
      );
    }
    const signer = ensureSigner(deps);
    if (signer === null) {
      return baseResult(nowMs, "error", "no EVM signer configured for the lane", state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
      });
    }
    if (trade.tokenId === null) {
      return baseResult(
        nowMs,
        "error",
        "open row has no tokenId; refusing a blind close",
        state.caps,
        {
          ...state,
          tradeId: trade.tradeId,
          poolAddress: trade.poolAddress,
        },
      );
    }
    let tokenId: bigint;
    try {
      tokenId = BigInt(trade.tokenId);
    } catch {
      return baseResult(
        nowMs,
        "error",
        `tokenId "${trade.tokenId}" is not an integer`,
        state.caps,
        {
          ...state,
          tradeId: trade.tradeId,
          poolAddress: trade.poolAddress,
        },
      );
    }
    const market = yield* readMarket(deps, trade.poolAddress);
    const closed = yield* attempt(() =>
      closeMicroCanaryPosition({
        chain: deps.policy.chain,
        tokenId,
        recipientAddress: signer,
        nativePriceUsd: deps.policy.nativePriceUsd,
        port: deps.port,
        nonceManager: deps.nonceManager,
        maxGasUsd: deps.policy.maxGasUsd,
        burnEmptyPosition: true,
      }),
    );
    if (!closed.ok) {
      return baseResult(nowMs, "error", closed.error, state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
      });
    }
    const result = closed.value;
    if (!result.ok) {
      // Gas spent by a failed attempt is real: add the measured attempt spend
      // to the CLOSE-only component (unknown poisons to NULL) so a retry cannot
      // overstate PnL or re-charge entry gas on a later day.
      const closeGasUsd = cumulativeCloseGas(trade, result.gasPaidUsd, result.txHashes);
      const totalGasUsd = lifetimeGas(trade, closeGasUsd);
      const collectedNote =
        result.collected === null
          ? "unmeasured"
          : `token0=${result.collected.amount0},token1=${result.collected.amount1}`;
      // A decrease+collect that landed followed by a burn failure already moved
      // the cash: book it now (economically closed) instead of losing it on a
      // retry that would collect zero.
      if (result.stage === "burn" && result.collected !== null) {
        const realized =
          market === null
            ? { realizedPnlUsd: null }
            : closeRealizedValue(deps, trade, market, result.collected, totalGasUsd);
        const wrote = yield* updateTrade(deps, trade.tradeId, {
          status: "closed",
          closedAtMs: nowMs,
          liveGasUsd: totalGasUsd,
          closeGasUsd,
          lastCloseAttemptAtMs: nowMs,
          liveNetPnlUsd: realized.realizedPnlUsd,
          closeTxHash: result.txHashes.at(-1) ?? null,
          notes: `closed economically (${action.reason}); burn failed; collected=${collectedNote}; empty NFT ${trade.tokenId} remains for a manual burn`,
        });
        if (!wrote.ok) {
          return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
        }
        deps.adverseStreak.delete(trade.tradeId);
        return baseResult(
          nowMs,
          "close",
          `collected then burn failed (${action.reason})`,
          state.caps,
          {
            ...state,
            openCount: Math.max(0, state.openCount - 1),
            tradeId: trade.tradeId,
            poolAddress: trade.poolAddress,
            txHashes: result.txHashes,
            gasUsd: totalGasUsd,
            realizedPnlUsd: realized.realizedPnlUsd,
          },
        );
      }
      const wrote = yield* updateTrade(deps, trade.tradeId, {
        liveGasUsd: totalGasUsd,
        closeGasUsd,
        lastCloseAttemptAtMs: nowMs,
        notes:
          `${trade.notes ?? ""} | close (${action.reason}) failed at ${result.stage}: ${result.reason}; collected=${collectedNote}`.trim(),
      });
      if (!wrote.ok) {
        return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
      }
      return baseResult(nowMs, "error", `close failed: ${result.reason}`, state.caps, {
        ...state,
        tradeId: trade.tradeId,
        poolAddress: trade.poolAddress,
        txHashes: result.txHashes,
        gasUsd: totalGasUsd,
      });
    }
    const closeGasUsd = result.gasPaidUsd;
    const totalGasUsd = lifetimeGas(trade, closeGasUsd);
    const realized =
      market === null || result.collected === null
        ? { realizedPnlUsd: null }
        : closeRealizedValue(deps, trade, market, result.collected, totalGasUsd);
    const closeTxHash = result.actions.at(-1)?.txHash ?? null;
    const wrote = yield* updateTrade(deps, trade.tradeId, {
      status: "closed",
      closedAtMs: nowMs,
      liveGasUsd: totalGasUsd,
      closeGasUsd,
      lastCloseAttemptAtMs: nowMs,
      liveNetPnlUsd: realized.realizedPnlUsd,
      closeTxHash,
      notes: `closed (${action.reason}); collected=${result.collected === null ? "unmeasured" : `token0=${result.collected.amount0},token1=${result.collected.amount1}`}`,
    });
    if (!wrote.ok) {
      return writeFailed(nowMs, wrote.error, state, trade.tradeId, trade.poolAddress);
    }
    deps.adverseStreak.delete(trade.tradeId);
    return baseResult(nowMs, "close", `closed (${action.reason})`, state.caps, {
      ...state,
      openCount: Math.max(0, state.openCount - 1),
      tradeId: trade.tradeId,
      poolAddress: trade.poolAddress,
      txHashes: result.actions.map((entry) => entry.txHash),
      gasUsd: totalGasUsd,
      realizedPnlUsd: realized.realizedPnlUsd,
    });
  });
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

function collectPoolActivity(
  deps: EvmCanaryTickDeps,
): Effect.Effect<ReadResult<ReadonlyArray<EvmCanaryPoolActivity>>, never> {
  return readLedger(() =>
    deps.ledger.getLatestEvmCanaryTradesForPools(deps.policy.chain, deps.policy.pools),
  ).pipe(
    Effect.map((latest) => {
      if (!latest.ok) return latest;
      const activity: EvmCanaryPoolActivity[] = [];
      for (const pool of deps.policy.pools) {
        const trade = latest.value.get(pool.toLowerCase());
        if (trade === undefined) continue;
        activity.push({
          poolAddress: pool,
          atMs: Math.max(trade.openedAtMs, trade.closedAtMs ?? 0),
        });
      }
      return { ok: true as const, value: activity };
    }),
  );
}

/** One lane tick. Never throws: every failure becomes an audited `error` result. */
export function runEvmCanaryTick(
  deps: EvmCanaryTickDeps,
  nowMs: number,
): Effect.Effect<EvmCanaryTickResult, never> {
  // oxlint-disable-next-line complexity -- one tick: ledger reads, reconciliation, decision dispatch.
  return Effect.gen(function* () {
    const policy = deps.policy;
    const open = yield* readLedger(() => deps.ledger.listOpenEvmCanaryTrades(policy.chain));
    if (!open.ok) {
      return finish(
        baseResult(nowMs, "error", `ledger unavailable: ${open.error}`, EMPTY_CAPS, {
          code: "ledger-unavailable",
        }),
      );
    }
    const pending = yield* readLedger(() => deps.ledger.listPendingEvmCanaryTrades(policy.chain));
    if (!pending.ok) {
      return finish(
        baseResult(nowMs, "error", `ledger unavailable: ${pending.error}`, EMPTY_CAPS, {
          code: "ledger-unavailable",
          openCount: open.value.length,
        }),
      );
    }
    const day = yield* readLedger(() =>
      deps.ledger.listEvmCanaryTradesSince(policy.chain, utcDayStartMs(nowMs)),
    );
    if (!day.ok) {
      return finish(
        baseResult(nowMs, "error", `ledger unavailable: ${day.error}`, EMPTY_CAPS, {
          code: "ledger-unavailable",
          openCount: open.value.length,
          pendingCount: pending.value.length,
        }),
      );
    }
    const caps = summarizeEvmCanaryDay(day.value, utcDayStartMs(nowMs));
    const active = open.value.length + pending.value.length > 0;
    // Paper mode / a disabled lane may not ENTER, but an open position still
    // exits: the observation + close path below runs before this idle return.
    if (!active && (policy.paperTrading || !policy.enabled)) {
      return finish(
        baseResult(
          nowMs,
          "idle",
          policy.paperTrading
            ? "PAPER_TRADING=true; EVM live lane idle"
            : "EVM_LIVE_ENABLED=false; nothing open to exit",
          caps,
          { code: policy.paperTrading ? "paper-mode" : "lane-disabled" },
        ),
      );
    }
    const activity = yield* collectPoolActivity(deps);
    if (!activity.ok) {
      return finish(
        baseResult(nowMs, "error", `ledger unavailable: ${activity.error}`, caps, {
          code: "ledger-unavailable",
          openCount: open.value.length,
          pendingCount: pending.value.length,
        }),
      );
    }
    const observations: EvmCanaryOpenPositionState[] = [];
    for (const trade of open.value) {
      const observation = yield* observePosition(deps, trade);
      observations.push({
        trade,
        observation,
        adverseStreak: deps.adverseStreak.get(trade.tradeId) ?? 0,
      });
    }
    const pendingStates: EvmCanaryPendingTradeState[] = pending.value.map((trade) => ({
      trade,
      recoveryHash: trade.openTxHash,
    }));
    const decisionState: EvmCanaryDecisionState = {
      openPositions: observations,
      pendingTrades: pendingStates,
      caps,
      poolActivity: activity.value,
    };
    const action = decideEvmCanaryAction(decisionState, policy, nowMs);
    const counts = {
      caps,
      openCount: open.value.length,
      pendingCount: pending.value.length,
    };
    if (action.kind === "idle") {
      return finish(
        baseResult(nowMs, "idle", action.detail, caps, { ...counts, code: action.code }),
      );
    }
    if (action.kind === "hold") {
      return finish(
        baseResult(nowMs, "hold", action.reason, caps, {
          ...counts,
          tradeId: action.tradeId,
          poolAddress: action.poolAddress,
        }),
      );
    }
    if (action.kind === "open") {
      return finish(yield* executeOpen(deps, action, counts, nowMs));
    }
    if (action.kind === "recover") {
      const trade = pending.value.find((row) => row.tradeId === action.tradeId);
      if (trade === undefined) {
        return finish(
          baseResult(nowMs, "error", `pending trade ${action.tradeId} disappeared`, caps, counts),
        );
      }
      return finish(yield* executeRecover(deps, action, trade, counts, nowMs));
    }
    const trade = open.value.find((row) => row.tradeId === action.tradeId);
    if (trade === undefined) {
      return finish(
        baseResult(nowMs, "error", `open trade ${action.tradeId} disappeared`, caps, counts),
      );
    }
    // A close needs the native price to price its gas ceiling. Surface the
    // block loudly instead of idling silently; the row stays open and retries
    // as soon as the operator configures a price.
    if (action.reason !== "external-vanish" && !(policy.nativePriceUsd > 0)) {
      return finish(
        baseResult(
          nowMs,
          "idle",
          `close blocked: EVM_LIVE_NATIVE_PRICE_USD is unset for ${trade.tradeId} (${action.reason})`,
          caps,
          {
            ...counts,
            code: "close-blocked-no-price",
            tradeId: trade.tradeId,
            poolAddress: trade.poolAddress,
          },
        ),
      );
    }
    return finish(yield* executeClose(deps, action, trade, counts, nowMs));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.succeed(
        finish(
          baseResult(nowMs, "error", `lane tick defect: ${String(cause)}`, EMPTY_CAPS, {
            code: "ledger-unavailable",
          }),
        ),
      ),
    ),
  );
}
