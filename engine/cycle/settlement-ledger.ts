/**
 * Settlement ledger accounting: the both-legs-or-NULL realized-PnL identity,
 * close-cost provenance, swept fee/reward crediting and the pricing-unresolved
 * guards. Pure over the EXIT result data so the live exit path and the
 * settlement finalizer share one definition.
 */

import { PositionRecord } from "../db-service.js";
import {
  liveCloseCostsUsd,
  liveCloseSwapComponentUsd,
  type LiveCloseCostsParams,
} from "../fee-capture.js";
import {
  computeRealizedPnlSol,
  computeRealizedPnlUsd,
  hasMeasuredEntryOverhead,
  solPriceOrNull,
} from "../pnl.js";
import { accumulateSolFlow, solFlowValue } from "../sol-flows.js";
import { AgentDecision } from "../types.js";
import { logger } from "./cycle-support.js";
import {
  liveCycleSolPriceUsd,
  LiveExecDeps,
  LiveExecPool,
  LiveExitResultData,
} from "./execution-context.js";
import { randomUUID } from "crypto";
import { Effect } from "effect";

/** Which leg priced the exit swap at close: a receipt actual or the model. */
export interface CloseCostProvenance {
  readonly closeCostSource: "actual" | "modeled";
  /** Receipt swap cost when `closeCostSource` is "actual", else null. */
  readonly actualSwapCostUsd: number | null;
  /** Model swap cost (`swapCostPct × size`) for drift comparison. */
  readonly modeledSwapCostUsd: number;
}

/** Locked realized-PnL inputs for the non-attributed EXIT ledger path. */
/** Realized-PnL inputs computed for the non-attributed EXIT ledger path. */
interface LedgerExitRealized extends CloseCostProvenance {
  readonly realizedPnlUsd: number | null;
  /** SOL-denominated twin; null under exactly the conditions that null the USD figure, plus unknown SOL prices. */
  readonly realizedPnlSol: number | null;
  readonly pricedSweptRewardUsd: number;
  readonly withdrawnUsd: number | null;
  readonly pricingUnresolved: boolean;
  /** Live close with no measured entry overhead: realized is unknown, not gross. */
  readonly overheadUnknown: boolean;
  readonly isEmptyReap: boolean;
  /** Live close costs debited from realized PnL (0 on an empty reap). */
  readonly modeledCostsUsd: number;
}

/** Sum swept rewards only when every reported amount and the total are finite. */
function sumPricedRewards(
  swept: ReadonlyArray<{ readonly amountUsd: number | null }> | null | undefined,
): number | null {
  let total = 0;
  for (const reward of swept ?? []) {
    if (reward.amountUsd == null || !Number.isFinite(reward.amountUsd)) return null;
    const nextTotal = total + reward.amountUsd;
    if (!Number.isFinite(nextTotal)) return null;
    total = nextTotal;
  }
  return total;
}

/** Realized PnL for the ledger path; null when the basis or value is unknown. */
function ledgerRealizedUsd(input: {
  readonly withdrawnUsd: number | null;
  readonly isEmptyReap: boolean;
  readonly pricingUnresolved: boolean;
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly sweptRewardUsd: number;
  readonly depositedUsd: number;
  readonly modeledCostsUsd: number;
}): number | null {
  if (input.isEmptyReap || input.pricingUnresolved || input.withdrawnUsd === null) return null;
  const gross = computeRealizedPnlUsd(
    input.withdrawnUsd,
    input.priorFeesUsd,
    input.depositedUsd,
    input.priorRewardsUsd + input.sweptRewardUsd,
  );
  return gross - input.modeledCostsUsd;
}

/**
 * A LIVE close whose entry overhead was never measured has a gross withdrawal:
 * refunded rent is inside it with no basis to remove it, so realized is
 * unknown (n/a) — never gross, and never 0.
 */
export function exitOverheadUnknown(pos: PositionRecord, isEmptyReap: boolean): boolean {
  if (isEmptyReap) return false;
  if (pos.positionPubKey === null) return false;
  // A stored 0 is a legacy unmeasured overhead, not a measured free entry
  // (see hasMeasuredEntryOverhead) — `=== null` alone booked rent as profit.
  return !hasMeasuredEntryOverhead(pos.entryOverheadUsd);
}

/**
 * True when the close swept at least one reward with no USD price. Such a
 * reward is unknown value inside the withdrawal: booking realized without
 * it fabricates precision (the reward may be material), so realized stays
 * n/a — the same convention as an unpriced withdrawal leg. The sweep-credit
 * path still records the reward event with null USD.
 */
function hasUnpricedReward(exitResultData: LiveExitResultData | null): boolean {
  return sumPricedRewards(exitResultData?.sweptRewards) === null;
}

/** Any unresolved pricing input (value, overhead, reward, or net-negativity) → NULL realized. */
export function ledgerPricingUnresolved(
  withdrawnUsd: number | null,
  overheadUnknown: boolean,
  exitResultData: LiveExitResultData | null,
): boolean {
  if (withdrawnUsd === null || !Number.isFinite(withdrawnUsd)) return true;
  if (overheadUnknown) return true;
  if (hasUnpricedReward(exitResultData)) return true;
  return withdrawnBelowOverhead(exitResultData);
}

/**
 * True when the adapter's priced GROSS withdrawal is below the entry overhead
 * it subtracts: `netWithdrawnUsd` floors that difference at 0, and booking the
 * 0 realizes a full-deposit loss from a measurement inconsistency (field:
 * DB −100% of deposit on flat round trips). A negative net withdrawal is
 * unpriceable — both-legs-or-NULL — never a $0 leg. Only fires when the exit
 * result actually carries both figures (the real adapter always does).
 */
function withdrawnBelowOverhead(exitResultData: LiveExitResultData | null): boolean {
  const gross = exitResultData?.grossWithdrawnUsd;
  const overhead = exitResultData?.entryOverheadUsd;
  if (gross == null || overhead == null) return false;
  if (!Number.isFinite(gross) || !Number.isFinite(overhead)) return false;
  return gross < overhead;
}

/**
 * SOL twin of the ledger realized identity. `withdrawnUsd` is the adapter's
 * NET figure (already minus entry overhead via netWithdrawnUsd), so the SOL
 * basis is `depositedUsd` ONLY — subtracting overhead again would
 * double-count it. Null whenever the USD figure is null (unpriced /
 * overhead-unknown / empty reap) or either SOL price is unknown.
 */
function ledgerRealizedPnlSol(input: {
  readonly pos: PositionRecord;
  readonly withdrawnUsd: number | null;
  readonly pricedSweptRewardUsd: number;
  readonly modeledCostsUsd: number;
  readonly realizedPnlUsd: number | null;
  readonly solPrices?:
    | {
        readonly entrySolPriceUsd: number | null | undefined;
        readonly exitSolPriceUsd: number | null | undefined;
      }
    | undefined;
}): number | null {
  if (input.realizedPnlUsd === null || input.withdrawnUsd === null) return null;
  return computeRealizedPnlSol({
    proceedsUsd:
      input.withdrawnUsd +
      input.pos.cumulativeFeesClaimedUsd +
      input.pos.cumulativeRewardsClaimedUsd +
      input.pricedSweptRewardUsd -
      input.modeledCostsUsd,
    basisUsd: input.pos.depositedUsd,
    entrySolPriceUsd: input.solPrices?.entrySolPriceUsd ?? input.pos.entrySolPriceUsd,
    exitSolPriceUsd: input.solPrices?.exitSolPriceUsd,
    priorFeesUsd: input.pos.cumulativeFeesClaimedUsd,
    priorRewardsUsd: input.pos.cumulativeRewardsClaimedUsd,
    priorFeesSol: input.pos.cumulativeFeesClaimedSol,
    priorRewardsSol: input.pos.cumulativeRewardsClaimedSol,
  });
}

export function computeLedgerExitRealized(
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
  costs: LiveCloseCostsParams,
  solPrices?: {
    readonly entrySolPriceUsd: number | null | undefined;
    readonly exitSolPriceUsd: number | null | undefined;
  },
): LedgerExitRealized {
  // ── Locked realized-PnL ordering (Oracle-locked) ──────────────────
  // 1. finalValue = the adapter's mint-priced withdrawn USD (incl. the
  //    unswept fees the close batch claims). When pricing is unresolved
  //    (null / amounts absent) there is NO trusted value → NULL path:
  //    realized recorded n/a, never the mark, never 0.
  const withdrawnUsd = exitResultData?.withdrawnUsd ?? null;
  const pricedSweptRewardUsd = sumPricedRewards(exitResultData?.sweptRewards) ?? 0;
  const isEmptyReap = exitResultData?.isEmptyReap ?? false;
  // A live position whose ENTRY overhead was never measured (legacy row, failed
  // snapshot, pre-v26 close) has a gross withdrawal: refunded rent is inside
  // it and no basis exists to remove it. Booking that as realized is exactly
  // the defect this fixes, so the value is UNKNOWN (n/a), not gross — the same
  // convention as an unpriced exit. An empty reap has no basis at all and is
  // handled separately below.
  const overheadUnknown = exitOverheadUnknown(pos, isEmptyReap);
  const pricingUnresolved = ledgerPricingUnresolved(withdrawnUsd, overheadUnknown, exitResultData);
  // 2. Compute on the PRIOR cumulatives only — the exit sweep is credited
  //    AFTER this (step 4) so it is never double-counted. Live close costs
  //    (exit swap, entry/exit gas, claim txs) debit the gross figure: they
  //    are spent on-chain but appear in no measured USD amount above.
  const modeledCostsUsd = isEmptyReap ? 0 : liveCloseCostsUsd(costs);
  const realizedPnlUsd = ledgerRealizedUsd({
    withdrawnUsd,
    isEmptyReap,
    pricingUnresolved,
    priorFeesUsd: pos.cumulativeFeesClaimedUsd,
    priorRewardsUsd: pos.cumulativeRewardsClaimedUsd,
    sweptRewardUsd: pricedSweptRewardUsd,
    depositedUsd: pos.depositedUsd,
    modeledCostsUsd,
  });
  const realizedPnlSol = ledgerRealizedPnlSol({
    pos,
    withdrawnUsd,
    pricedSweptRewardUsd,
    modeledCostsUsd,
    realizedPnlUsd,
    solPrices,
  });
  // Close-cost provenance: the non-autonomous live close withdraws tokens
  // WITHOUT swapping them back, so no exit-swap receipt exists at booking
  // time and the modeled leg prices it (the autonomous settlement path
  // records its own post-swap actuals). When a caller supplies a receipt
  // actual via `costs.actualSwapCostUsd`, it debits instead of the model
  // and the EXIT event records both figures for drift audit.
  const swapComponent = liveCloseSwapComponentUsd(costs);
  const modeledSwapCostUsd = liveCloseSwapComponentUsd({
    ...costs,
    actualSwapCostUsd: undefined,
  }).swapCostUsd;
  return {
    realizedPnlUsd,
    realizedPnlSol,
    pricedSweptRewardUsd,
    withdrawnUsd,
    pricingUnresolved,
    overheadUnknown,
    isEmptyReap,
    modeledCostsUsd,
    closeCostSource: swapComponent.source,
    actualSwapCostUsd: swapComponent.source === "actual" ? swapComponent.swapCostUsd : null,
    modeledSwapCostUsd,
  };
}

/** Swept-reward credit rollup: USD accrual plus an unpriced flag for the warn path. */
interface SweptRewardCredit {
  readonly sweptRewardUsd: number;
  readonly unpricedReward: boolean;
  /** Exact SOL value of the swept rewards at the exit price; null = unknown. */
  readonly sweptRewardSol: number | null;
}

interface SweptRewardInput {
  readonly mint: string;
  readonly amountAtomic: number;
  readonly amountUsd: number | null;
}

/** Credit one priced swept reward to the USD cumulative; false = unpriced/non-finite. */
function creditSweptRewardUsd(
  pos: PositionRecord,
  reward: SweptRewardInput,
  sweptRewardUsd: number,
): number | null {
  const amountUsd = reward.amountUsd;
  if (amountUsd == null || !Number.isFinite(amountUsd)) return null;
  const nextPositionTotal = pos.cumulativeRewardsClaimedUsd + amountUsd;
  const nextSweepTotal = sweptRewardUsd + amountUsd;
  if (!Number.isFinite(nextPositionTotal) || !Number.isFinite(nextSweepTotal)) return null;
  pos.cumulativeRewardsClaimedUsd = nextPositionTotal;
  return nextSweepTotal;
}

export function creditSweptRewards(
  pos: PositionRecord,
  sweptRewards: ReadonlyArray<SweptRewardInput> | null | undefined,
  solPriceUsd?: number | null,
): SweptRewardCredit {
  const rewards = sweptRewards ?? [];
  let sweptRewardUsd = 0;
  let unpricedReward = false;
  let sweptRewardSol = 0;
  let solKnown = true;
  const price = solPriceOrNull(solPriceUsd);
  for (const reward of rewards) {
    const nextSweepTotal = creditSweptRewardUsd(pos, reward, sweptRewardUsd);
    if (nextSweepTotal === null) {
      unpricedReward = true;
      solKnown = false;
      continue;
    }
    sweptRewardUsd = nextSweepTotal;
    const rewardSol = solFlowValue(reward.amountUsd, price).sol;
    if (rewardSol === null) solKnown = false;
    else sweptRewardSol += rewardSol;
  }
  if (rewards.length > 0) {
    pos.cumulativeRewardsClaimedSol = solKnown
      ? accumulateSolFlow(pos.cumulativeRewardsClaimedSol, sweptRewardSol)
      : null;
  }
  return {
    sweptRewardUsd,
    unpricedReward,
    sweptRewardSol: solKnown ? sweptRewardSol : null,
  };
}

/**
 * Exit-sweep fee booking: fee_claims row plus the mirrored CLAIM event,
 * gated on a positive sweep with a known position pubkey.
 */
export function recordExitSweepFeeClaim(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  pendingFeeUsd: number,
  pendingFeeX: number,
  pendingFeeY: number,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if ((pendingFeeX > 0 || pendingFeeY > 0) && pos.positionPubKey != null) {
      const sweepTxSignature = `exit-sweep:${pos.positionId}`;
      const sweepSol = solFlowValue(pendingFeeUsd, liveCycleSolPriceUsd(deps));
      yield* deps.db
        .saveFeeClaim({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubkey: pos.positionPubKey,
          feeX: pendingFeeX,
          feeY: pendingFeeY,
          platformFeeX: 0,
          platformFeeY: 0,
          netFeeX: pendingFeeX,
          netFeeY: pendingFeeY,
          operatorFeeX: 0,
          operatorFeeY: 0,
          netFeesUsd: pendingFeeUsd,
          solPriceUsd: sweepSol.solPriceUsd,
          netFeesSol: sweepSol.sol,
          txSignature: sweepTxSignature,
          feeTransferTxSignature: null,
          reportedToApi: false,
          createdAt: Date.now(),
        })
        .pipe(Effect.catch(() => Effect.void));
      // CLAIM event mirrors every other fee booking (a CLAIM row beside
      // the fee_claims record), tagged kind exit_sweep so the swept-fee
      // leg is distinguishable from periodic claims in the event log.
      yield* deps.db
        .savePositionEvent({
          id: randomUUID(),
          poolAddress: decision.poolAddress,
          positionPubKey: pos.positionPubKey,
          positionId: pos.positionId,
          event: "CLAIM",
          valueUsd: null,
          feesUsd: pendingFeeUsd,
          valueSol: null,
          feesSol: sweepSol.sol,
          solPriceUsd: sweepSol.solPriceUsd,
          price: pool.currentPrice,
          metadata: {
            kind: "exit_sweep",
            txSignature: sweepTxSignature,
            solPriceUsd: sweepSol.solPriceUsd,
            feesSol: sweepSol.sol,
          },
          createdAt: Date.now(),
        })
        .pipe(Effect.catch(() => Effect.void));
    }
  });
}

/** Swept-reward CLAIM rollup event (best-effort row, delivery failure swallowed). */
function recordSweptRewardEvent(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  sweptRewards: ReadonlyArray<{
    readonly mint: string;
    readonly amountAtomic: number;
    readonly amountUsd: number | null;
  }>,
  sweptRewardUsd: number,
  sweptRewardSol: number | null,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    if (sweptRewards.length === 0) return;
    const solPriceUsd = liveCycleSolPriceUsd(deps);
    yield* deps.db
      .savePositionEvent({
        id: randomUUID(),
        poolAddress: decision.poolAddress,
        positionPubKey: pos.positionPubKey,
        positionId: pos.positionId,
        event: "CLAIM",
        valueUsd: sweptRewardUsd > 0 ? sweptRewardUsd : null,
        feesUsd: null,
        valueSol: sweptRewardSol,
        feesSol: null,
        solPriceUsd,
        price: pool.currentPrice,
        metadata: {
          kind: "exit_sweep_reward",
          solPriceUsd,
          totalSol: sweptRewardSol,
          rewards: sweptRewards.map((r) => ({
            mint: r.mint,
            amountAtomic: r.amountAtomic,
            amountUsd: r.amountUsd,
            amountSol: solFlowValue(r.amountUsd, solPriceUsd).sol,
          })),
        },
        createdAt: Date.now(),
      })
      .pipe(Effect.catch(() => Effect.void));
  });
}

/** Pending-fee sweep reads (null USD = no sweep, zero atomics = nothing to book). */
interface ExitSweepFees {
  readonly feeUsd: number | null;
  readonly feeX: number;
  readonly feeY: number;
}

function readExitSweepFees(exitResultData: LiveExitResultData | null): ExitSweepFees {
  const feeUsd = exitResultData?.pendingFeeUsd;
  return {
    feeUsd: feeUsd != null && Number.isFinite(feeUsd) ? feeUsd : null,
    feeX: Number(exitResultData?.pendingFeeXAtomic ?? "0"),
    feeY: Number(exitResultData?.pendingFeeYAtomic ?? "0"),
  };
}

/** Credit the exit sweep post-compute (fee-APR/display/event continuity only). */
export function creditExitSweep(
  deps: LiveExecDeps,
  decision: AgentDecision,
  pool: LiveExecPool,
  pos: PositionRecord,
  exitResultData: LiveExitResultData | null,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const sweep = readExitSweepFees(exitResultData);
    const solPriceUsd = liveCycleSolPriceUsd(deps);
    if (sweep.feeUsd != null && Number.isFinite(sweep.feeUsd)) {
      const nextFees = pos.cumulativeFeesClaimedUsd + sweep.feeUsd;
      if (Number.isFinite(nextFees)) pos.cumulativeFeesClaimedUsd = nextFees;
      const sweepSol = solFlowValue(sweep.feeUsd, solPriceUsd).sol;
      pos.cumulativeFeesClaimedSol = accumulateSolFlow(pos.cumulativeFeesClaimedSol, sweepSol);
      yield* recordExitSweepFeeClaim(
        deps,
        decision,
        pool,
        pos,
        sweep.feeUsd,
        sweep.feeX,
        sweep.feeY,
      );
    }
    const credit = creditSweptRewards(pos, exitResultData?.sweptRewards, solPriceUsd);
    if (credit.unpricedReward) {
      logger.warn("Exit sweep included an unpriceable LM reward — recorded with null USD", {
        pool: decision.poolAddress,
        position: pos.positionId,
      });
    }
    yield* recordSweptRewardEvent(
      deps,
      decision,
      pool,
      pos,
      exitResultData?.sweptRewards ?? [],
      credit.sweptRewardUsd,
      credit.sweptRewardSol,
    );
  });
}

/** Pricing provenance for an unpriced exit (rent unknown vs value unknown). */
export function unpricedPricing(overheadUnknown: boolean, isEmptyReap: boolean) {
  return {
    pricing: overheadUnknown ? ("rentUnresolved" as const) : ("unresolved" as const),
    ...(isEmptyReap ? { emptyReap: true as const } : undefined),
  };
}

/** Direct-leg provenance field for EXIT metadata, present only when the adapter reported it. */
export function directLegMetadataField(exitResultData: LiveExitResultData | null) {
  if (exitResultData?.directLegProceedsUsd !== undefined) {
    return { directLegProceedsUsd: exitResultData.directLegProceedsUsd };
  }
  return {};
}

/** EXIT event metadata: full forensics when pricing is unresolved, PnL alone otherwise. */
