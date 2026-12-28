// Shared host projection for the exit-precedence / TA-exhaustion Blood parity
// fixture (`scripts/blood/gen-exit-ta-guard-fixtures.ts` and
// `scripts/blood/parity-exit-ta-guards.ts`).
//
// The TA projected P&L accounting feeds `taExhaustionNetPnlUsd` the same
// cash-flow argument shape on both sides of the gate, so the generator's
// expected values and the parity checker's stale-fixture oracle cannot drift
// apart.
import { replayTaExhaustionNetPnlUsd as taExhaustionNetPnlUsd } from "../../engine/ta-exhaustion-replay.js";

export interface Cashflow {
  readonly mark_c: number;
  readonly fees_c: number;
  readonly rewards_c: number;
  readonly pending_fees_c: number;
  readonly pending_rewards_c: number;
  readonly deposit_c: number;
  readonly rebalance_c: number;
  readonly close_c: number;
}

export function cashflowNetCents(c: Cashflow): number {
  const net = taExhaustionNetPnlUsd({
    depositedUsd: c.deposit_c / 100,
    currentValueUsd: c.mark_c / 100,
    cumulativeFeesClaimedUsd: c.fees_c / 100,
    cumulativeRewardsClaimedUsd: c.rewards_c / 100,
    pendingFeesUsd: c.pending_fees_c / 100,
    pendingRewardsUsd: c.pending_rewards_c / 100,
    rebalanceCostsUsd: c.rebalance_c / 100,
    markKnown: true,
    entryOverheadKnown: true,
    transferFeeKnown: true,
    ageMs: 0,
    paperTrading: true,
    closeCostsUsd: c.close_c / 100,
  });
  return Math.round(net * 100);
}

export function cashflowIncomeCents(c: Cashflow): number {
  const net = taExhaustionNetPnlUsd({
    depositedUsd: 0,
    currentValueUsd: c.mark_c / 100,
    cumulativeFeesClaimedUsd: c.fees_c / 100,
    cumulativeRewardsClaimedUsd: c.rewards_c / 100,
    pendingFeesUsd: c.pending_fees_c / 100,
    pendingRewardsUsd: c.pending_rewards_c / 100,
    rebalanceCostsUsd: 0,
    markKnown: true,
    entryOverheadKnown: true,
    transferFeeKnown: true,
    ageMs: 0,
    paperTrading: true,
    closeCostsUsd: 0,
  });
  return Math.round(net * 100);
}

export function cashflowOutgoCents(c: Cashflow): number {
  const net = taExhaustionNetPnlUsd({
    depositedUsd: c.deposit_c / 100,
    currentValueUsd: 0,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    pendingFeesUsd: 0,
    pendingRewardsUsd: 0,
    rebalanceCostsUsd: c.rebalance_c / 100,
    markKnown: true,
    entryOverheadKnown: true,
    transferFeeKnown: true,
    ageMs: 0,
    paperTrading: true,
    closeCostsUsd: c.close_c / 100,
  });
  return Math.round(0 - net * 100);
}
