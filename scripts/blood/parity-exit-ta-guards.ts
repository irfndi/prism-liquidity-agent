// Parity family: exit-precedence and TA-exhaustion integer kernels (W9).
//
// The TS oracle helpers are imported from the live modules; fixtures come from
// `scripts/blood/gen-exit-ta-guard-fixtures.ts`. Extracted from parity.ts to
// keep that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import { replayIsPositionLossCapBreached as isPositionLossCapBreached } from "../../engine/position-loss-cap-replay.js";
import { oracleIsDustExit as isDustExit } from "./oracle-exit-ta-guards.js";
import {
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../../ops/backtest/replay/risk.js";
import type { RiskContext } from "../../engine/services.js";
import type { ActionType, AgentDecision } from "../../engine/types.js";
import {
  TA_EXHAUSTION_DEFAULT_POLICY,
  taExhaustionReasoning,
  taExhaustionSignals,
} from "../../engine/ta-exhaustion.js";
import {
  replayIsTaExhausted as isTaExhausted,
  replayTaExhaustionLabel,
  replayTaExhaustionNetPnlUsd as taExhaustionNetPnlUsd,
  replayTaExhaustionVote as taExhaustionVote,
} from "../../engine/ta-exhaustion-replay.js";
import {
  frozenMaybeTaExhaustionExit,
  frozenTaExhaustionPnlGateSatisfied,
} from "./oracle-ta-profit-floor.js";
import {
  resolveExitMaturityMs,
  resolveTaMaturityFloorMs,
} from "../../engine/hold-policy-replay.js";
import {
  cashflowIncomeCents,
  cashflowNetCents,
  cashflowOutgoCents,
  type Cashflow,
} from "./exit-ta-guard-projection.js";
import {
  buildTaAthBidask,
  buildTaEntryDip,
  buildTaExhaustionPolicy,
  buildTaFibSupport,
  buildTaProfitLock,
} from "./exit-ta-indicator-fixtures.js";

const H = 3_600_000;
const POOL = "ExitTaGuardPool1111111111111111111111111111";
const TA_TRIGGER_CLOSES: readonly number[] = [...Array<number>(39).fill(90), 90.9];
const TA_FLAT_CLOSES: readonly number[] = [...Array<number>(40).fill(90)];

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const u = z.number().int().nonnegative();

const exitOrderCase = z.object({
  name: z.string(),
  tp_hit: z.boolean(),
  ta_hit: z.boolean(),
  loss_hit: z.boolean(),
  expected_code: u,
});
const capitalExitCase = z.object({
  name: z.string(),
  danger: z.boolean(),
  confidence_pct: u,
  expected_exit: z.boolean(),
});
const lossMagnitudeCase = z.object({
  name: z.string(),
  deposited_cents: u,
  current_cents: u,
  fees_cents: u,
  rewards_cents: u,
  max_loss_bps: u,
  pnl_neg: z.boolean(),
  pnl_mag_cents: u,
  floor_mag_cents: u,
  expected_fires: z.boolean(),
});
const dustExitCase = z.object({
  name: z.string(),
  dust_cents: u,
  mark_cents: u,
  expected_fires: z.boolean(),
});
const taExhaustedCase = z.object({
  name: z.string(),
  rsi_overbought: z.boolean(),
  above_bb_upper: z.boolean(),
  macd_first_green: z.boolean(),
  expected_fires: z.boolean(),
});
const taEnterBlockedCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  known: z.boolean(),
  extended_top: z.boolean(),
  broken_support: z.boolean(),
  expected_blocks: z.boolean(),
});
const taIncomeCase = z.object({
  name: z.string(),
  mark_c: u,
  fees_c: u,
  rewards_c: u,
  pending_fees_c: u,
  pending_rewards_c: u,
  expected_income_c: u,
});
const taOutgoCase = z.object({
  name: z.string(),
  deposit_c: u,
  rebalance_c: u,
  close_c: u,
  expected_outgo_c: u,
});
const taPnlCase = z.object({
  name: z.string(),
  mark_c: u,
  fees_c: u,
  rewards_c: u,
  pending_fees_c: u,
  pending_rewards_c: u,
  deposit_c: u,
  rebalance_c: u,
  close_c: u,
  expected_gain_c: u,
  expected_loss_c: u,
});
const taKnownCase = z.object({
  name: z.string(),
  mark_known: z.boolean(),
  pending_known: z.boolean(),
  overhead_known: z.boolean(),
  net_known: z.boolean(),
  expected_known: z.boolean(),
});
const taLabelCase = z.object({
  name: z.string(),
  loss_c: u,
  known: z.boolean(),
  expected_label: u,
});
const taNonnegativeCase = z.object({
  name: z.string(),
  known: z.boolean(),
  loss_c: u,
  expected_nonnegative: z.boolean(),
});
const taPnlGateCase = z.object({
  name: z.string(),
  known: z.boolean(),
  loss_c: u,
  expected_pass: z.boolean(),
});
const taHoldOkCase = z.object({
  name: z.string(),
  age_ms: u,
  min_hold_ms: u,
  expected_ok: z.boolean(),
});
const taRsiTripsCase = z.object({
  name: z.string(),
  closes: z.array(z.number()),
  rsi: u,
  threshold: u,
  expected_trips: z.boolean(),
});
const taVoteCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  hold_ok: z.boolean(),
  confluent: z.boolean(),
  pnl_ok: z.boolean(),
  expected_vote: z.boolean(),
});
const maturityCase = z.object({
  name: z.string(),
  accrued_c: u,
  roundtrip_c: u,
  age_h: u,
  fallback_h: u,
  expected_h: u,
});
const taMaturityGeCase = z.object({
  name: z.string(),
  covered: z.boolean(),
  accrued_c: u,
  roundtrip_c: u,
  age_h: u,
  fallback_h: u,
  static_h: u,
  expected_h: u,
});
const taMaturityHCase = z.object({
  name: z.string(),
  floor_on: z.boolean(),
  accrued_c: u,
  roundtrip_c: u,
  age_h: u,
  fallback_h: u,
  static_h: u,
  expected_h: u,
});
const taSignedLossCase = z.object({
  name: z.string(),
  net_neg: z.boolean(),
  net_mag_c: u,
  expected_loss_c: u,
});
const taPnlGateMinCase = z.object({
  name: z.string(),
  known: z.boolean(),
  net_neg: z.boolean(),
  net_mag_c: u,
  min_buffer_c: u,
  expected_pass: z.boolean(),
});

const taFibSupportCase = z.object({
  name: z.string(),
  swing_high_micro: u,
  swing_low_micro: u,
  current_micro: u,
  percent_b_nonpositive: z.boolean(),
  expected_support_r_bps: u,
  expected_broken: z.boolean(),
  expected_at_fib: z.boolean(),
  expected_at_support: z.boolean(),
});
const taAthBidaskCase = z.object({
  name: z.string(),
  current_micro: u,
  ath_micro: u,
  ath_known: z.boolean(),
  expected_proximity: z.boolean(),
});
const taExhaustionPolicyCase = z.object({
  name: z.string(),
  has_enabled: z.boolean(),
  enabled: z.boolean(),
  has_rsi_threshold: z.boolean(),
  rsi_threshold: z.number().int(),
  has_min_hold_ms: z.boolean(),
  min_hold_ms: z.number().int(),
  has_min_net_cents: z.boolean(),
  min_net_cents: z.number().int(),
  has_min_net_bps: z.boolean(),
  min_net_bps: z.number().int(),
  expected_enabled: z.boolean(),
  expected_rsi_threshold: z.number().int(),
  expected_min_hold_ms: u,
  expected_min_net_cents: u,
  expected_min_net_bps: u,
});
const taEntryDipCase = z.object({
  name: z.string(),
  at_support: z.boolean(),
  has_support_price: z.boolean(),
  current_positive: z.boolean(),
  bin_step_positive: z.boolean(),
  half_width_valid: z.boolean(),
  half_width_bins: u,
  limit_enabled: z.boolean(),
  turnover_known: z.boolean(),
  turnover_ppm: u,
  max_turnover_ppm: u,
  limit_dip_valid: z.boolean(),
  limit_bins_projected: z.number().int(),
  support_drop_valid: z.boolean(),
  support_half_bins_abs: u,
  expected_kind_code: u,
  expected_dip_offset_bins: z.number().int(),
  expected_single_sided_y: z.boolean(),
});
const taProfitLockCase = z.object({
  name: z.string(),
  signal_present: z.boolean(),
  extended_top: z.boolean(),
  net_pnl_known: z.boolean(),
  net_pnl_positive: z.boolean(),
  expected_lock: z.boolean(),
});

const exitTaGuardFixture = z.object({
  exit_order: z.array(exitOrderCase).min(1),
  capital_exit: z.array(capitalExitCase).min(1),
  loss_magnitude: z.array(lossMagnitudeCase).min(1),
  dust_exit: z.array(dustExitCase).min(1),
  ta_exhausted: z.array(taExhaustedCase).min(1),
  ta_enter_blocked: z.array(taEnterBlockedCase).min(1),
  ta_income: z.array(taIncomeCase).min(1),
  ta_outgo: z.array(taOutgoCase).min(1),
  ta_pnl: z.array(taPnlCase).min(1),
  ta_known: z.array(taKnownCase).min(1),
  ta_label: z.array(taLabelCase).min(1),
  ta_nonnegative: z.array(taNonnegativeCase).min(1),
  ta_pnl_gate: z.array(taPnlGateCase).min(1),
  ta_hold_ok: z.array(taHoldOkCase).min(1),
  ta_rsi_trips: z.array(taRsiTripsCase).min(1),
  ta_vote: z.array(taVoteCase).min(1),
  ta_maturity_rt: z.array(maturityCase).min(1),
  ta_maturity_dynamic: z.array(maturityCase).min(1),
  ta_maturity_ge: z.array(taMaturityGeCase).min(1),
  ta_maturity_h: z.array(taMaturityHCase).min(1),
  ta_signed_loss: z.array(taSignedLossCase).min(1),
  ta_pnl_gate_min: z.array(taPnlGateMinCase).min(1),
  ta_fib_support: z.array(taFibSupportCase).min(1),
  ta_ath_bidask: z.array(taAthBidaskCase).min(1),
  ta_exhaustion_policy: z.array(taExhaustionPolicyCase).min(1),
  ta_entry_dip: z.array(taEntryDipCase).min(1),
  ta_profit_lock: z.array(taProfitLockCase).min(1),
});

// ─── Blood output row schema ─────────────────────────────────────────────────

const exitOrderRow = z
  .object({ family: z.literal("exit_order"), name: z.string(), code: u })
  .strict();
const capitalExitRow = z
  .object({ family: z.literal("capital_exit"), name: z.string(), fires: z.boolean() })
  .strict();
const lossMagnitudeRow = z
  .object({ family: z.literal("loss_magnitude"), name: z.string(), fires: z.boolean() })
  .strict();
const dustExitRow = z
  .object({ family: z.literal("dust_exit"), name: z.string(), fires: z.boolean() })
  .strict();
const taExhaustedRow = z
  .object({ family: z.literal("ta_exhausted"), name: z.string(), fires: z.boolean() })
  .strict();
const taEnterBlockedRow = z
  .object({ family: z.literal("ta_enter_blocked"), name: z.string(), blocks: z.boolean() })
  .strict();
const taIncomeRow = z
  .object({ family: z.literal("ta_income"), name: z.string(), income_c: u })
  .strict();
const taOutgoRow = z
  .object({ family: z.literal("ta_outgo"), name: z.string(), outgo_c: u })
  .strict();
const taPnlRow = z
  .object({
    family: z.literal("ta_pnl"),
    name: z.string(),
    gain_c: u,
    loss_c: u,
  })
  .strict();
const taKnownRow = z
  .object({ family: z.literal("ta_known"), name: z.string(), known: z.boolean() })
  .strict();
const taLabelRow = z.object({ family: z.literal("ta_label"), name: z.string(), label: u }).strict();
const taNonnegativeRow = z
  .object({ family: z.literal("ta_nonnegative"), name: z.string(), nonnegative: z.boolean() })
  .strict();
const taPnlGateRow = z
  .object({ family: z.literal("ta_pnl_gate"), name: z.string(), passes: z.boolean() })
  .strict();
const taHoldOkRow = z
  .object({ family: z.literal("ta_hold_ok"), name: z.string(), ok: z.boolean() })
  .strict();
const taRsiTripsRow = z
  .object({ family: z.literal("ta_rsi_trips"), name: z.string(), trips: z.boolean() })
  .strict();
const taVoteRow = z
  .object({ family: z.literal("ta_vote"), name: z.string(), votes: z.boolean() })
  .strict();
const taMaturityRtRow = z
  .object({ family: z.literal("ta_maturity_rt"), name: z.string(), hours: u })
  .strict();
const taMaturityDynamicRow = z
  .object({ family: z.literal("ta_maturity_dynamic"), name: z.string(), hours: u })
  .strict();
const taMaturityGeRow = z
  .object({ family: z.literal("ta_maturity_ge"), name: z.string(), hours: u })
  .strict();
const taMaturityHRow = z
  .object({ family: z.literal("ta_maturity_h"), name: z.string(), hours: u })
  .strict();
const taSignedLossRow = z
  .object({ family: z.literal("ta_signed_loss"), name: z.string(), loss_c: u })
  .strict();
const taPnlGateMinRow = z
  .object({ family: z.literal("ta_pnl_gate_min"), name: z.string(), passes: z.boolean() })
  .strict();
const taFibSupportRow = z
  .object({
    family: z.literal("ta_fib_support"),
    name: z.string(),
    support_r_bps: u,
    broken: z.boolean(),
    at_fib: z.boolean(),
    at_support: z.boolean(),
  })
  .strict();
const taAthBidaskRow = z
  .object({ family: z.literal("ta_ath_bidask"), name: z.string(), proximity: z.boolean() })
  .strict();
const taExhaustionPolicyRow = z
  .object({
    family: z.literal("ta_exhaustion_policy"),
    name: z.string(),
    enabled: z.boolean(),
    rsi_threshold: z.number().int(),
    min_hold_ms: u,
    min_net_cents: u,
    min_net_bps: u,
  })
  .strict();
const taEntryDipRow = z
  .object({
    family: z.literal("ta_entry_dip"),
    name: z.string(),
    kind_code: u,
    dip_offset_bins: z.number().int(),
    single_sided_y: z.boolean(),
  })
  .strict();
const taProfitLockRow = z
  .object({ family: z.literal("ta_profit_lock"), name: z.string(), lock: z.boolean() })
  .strict();

const exitTaGuardRow = z.discriminatedUnion("family", [
  exitOrderRow,
  capitalExitRow,
  lossMagnitudeRow,
  dustExitRow,
  taExhaustedRow,
  taEnterBlockedRow,
  taIncomeRow,
  taOutgoRow,
  taPnlRow,
  taKnownRow,
  taLabelRow,
  taNonnegativeRow,
  taPnlGateRow,
  taHoldOkRow,
  taRsiTripsRow,
  taVoteRow,
  taMaturityRtRow,
  taMaturityDynamicRow,
  taMaturityGeRow,
  taMaturityHRow,
  taSignedLossRow,
  taPnlGateMinRow,
  taFibSupportRow,
  taAthBidaskRow,
  taExhaustionPolicyRow,
  taEntryDipRow,
  taProfitLockRow,
]);

type ExitTaGuardFixture = z.infer<typeof exitTaGuardFixture>;
type ExitTaGuardRow = z.infer<typeof exitTaGuardRow>;
type ExitOrderCase = z.infer<typeof exitOrderCase>;
type CapitalExitCase = z.infer<typeof capitalExitCase>;
type LossMagnitudeCase = z.infer<typeof lossMagnitudeCase>;
type DustExitCase = z.infer<typeof dustExitCase>;
type TaExhaustedCase = z.infer<typeof taExhaustedCase>;
type TaEnterBlockedCase = z.infer<typeof taEnterBlockedCase>;
type TaIncomeCase = z.infer<typeof taIncomeCase>;
type TaOutgoCase = z.infer<typeof taOutgoCase>;
type TaPnlCase = z.infer<typeof taPnlCase>;
type TaKnownCase = z.infer<typeof taKnownCase>;
type TaLabelCase = z.infer<typeof taLabelCase>;
type TaNonnegativeCase = z.infer<typeof taNonnegativeCase>;
type TaPnlGateCase = z.infer<typeof taPnlGateCase>;
type TaHoldOkCase = z.infer<typeof taHoldOkCase>;
type TaRsiTripsCase = z.infer<typeof taRsiTripsCase>;
type TaVoteCase = z.infer<typeof taVoteCase>;
type MaturityCase = z.infer<typeof maturityCase>;
type TaMaturityGeCase = z.infer<typeof taMaturityGeCase>;
type TaMaturityHCase = z.infer<typeof taMaturityHCase>;
type TaSignedLossCase = z.infer<typeof taSignedLossCase>;
type TaPnlGateMinCase = z.infer<typeof taPnlGateMinCase>;
type TaFibSupportCase = z.infer<typeof taFibSupportCase>;
type TaAstBidaskCase = z.infer<typeof taAthBidaskCase>;
type TaExhaustionPolicyCase = z.infer<typeof taExhaustionPolicyCase>;
type TaEntryDipCase = z.infer<typeof taEntryDipCase>;
type TaProfitLockCase = z.infer<typeof taProfitLockCase>;

// ─── TS oracle projections ───────────────────────────────────────────────────

const RISK_CONFIG: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

function riskContext(): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: POOL,
  };
}

function exitOrderExpect(c: ExitOrderCase): number {
  // Pure precedence spec mirror (bench/lean-parity tsExitOrder): TP > TA > loss.
  if (c.tp_hit) return 1;
  if (c.ta_hit) return 2;
  if (c.loss_hit) return 3;
  return 0;
}

function capitalExitExpect(c: CapitalExitCase): boolean {
  const action: ActionType = c.danger ? "EXIT" : "ENTER";
  const decision: AgentDecision = {
    action,
    poolAddress: POOL,
    confidence: c.confidence_pct / 100,
    reasoning: "exit-ta-guard capital precedence",
    positionSizeUsd: 100,
  };
  const result = evaluateRisk(RISK_CONFIG, decision, riskContext());
  return result.approved && result.reason.includes("capital protection");
}

interface LossProjection {
  readonly pnlNeg: boolean;
  readonly pnlMagCents: number;
  readonly floorMagCents: number;
  readonly fires: boolean;
}

function lossProjection(c: LossMagnitudeCase): LossProjection {
  const pnlCents = c.current_cents + c.fees_cents + c.rewards_cents - c.deposited_cents;
  const pnlNeg = pnlCents < 0;
  const pnlMagCents = Math.abs(pnlCents);
  const floorMagCents = Math.floor((c.deposited_cents * Math.min(c.max_loss_bps, 10_000)) / 10_000);
  const fires = isPositionLossCapBreached({
    depositedUsd: c.deposited_cents / 100,
    currentValueUsd: c.current_cents / 100,
    cumulativeFeesClaimedUsd: c.fees_cents / 100,
    cumulativeRewardsClaimedUsd: c.rewards_cents / 100,
    maxLossPct: c.max_loss_bps / 10_000,
  });
  return { pnlNeg, pnlMagCents, floorMagCents, fires };
}

function dustExpect(c: DustExitCase): boolean {
  return isDustExit(c.dust_cents > 0 ? c.dust_cents / 100 : undefined, c.mark_cents / 100);
}

function taExhaustedExpect(c: TaExhaustedCase): boolean {
  return isTaExhausted(c.rsi_overbought, c.above_bb_upper, c.macd_first_green);
}

function cashflowOf(c: TaPnlCase): Cashflow {
  return {
    mark_c: c.mark_c,
    fees_c: c.fees_c,
    rewards_c: c.rewards_c,
    pending_fees_c: c.pending_fees_c,
    pending_rewards_c: c.pending_rewards_c,
    deposit_c: c.deposit_c,
    rebalance_c: c.rebalance_c,
    close_c: c.close_c,
  };
}

function taIncomeExpect(c: TaIncomeCase): number {
  return cashflowIncomeCents({
    mark_c: c.mark_c,
    fees_c: c.fees_c,
    rewards_c: c.rewards_c,
    pending_fees_c: c.pending_fees_c,
    pending_rewards_c: c.pending_rewards_c,
    deposit_c: 0,
    rebalance_c: 0,
    close_c: 0,
  });
}

function taOutgoExpect(c: TaOutgoCase): number {
  return cashflowOutgoCents({
    mark_c: 0,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: c.deposit_c,
    rebalance_c: c.rebalance_c,
    close_c: c.close_c,
  });
}

function taPnlExpect(c: TaPnlCase) {
  const cents = cashflowNetCents(cashflowOf(c));
  return { gain: Math.max(0, cents), loss: Math.max(0, -cents) };
}

function taKnownExpect(c: TaKnownCase): boolean {
  const net = taExhaustionNetPnlUsd({
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    pendingFeesUsd: c.pending_known ? 0 : Number.NaN,
    pendingRewardsUsd: 0,
    markKnown: c.mark_known,
    entryOverheadKnown: c.overhead_known,
    transferFeeKnown: c.net_known,
    ageMs: 0,
    paperTrading: true,
    closeCostsUsd: 0,
  });
  return Number.isFinite(net);
}

function taLabelExpect(c: TaLabelCase): number {
  const signals = taExhaustionSignals(TA_TRIGGER_CLOSES);
  if (signals === null) throw new Error("TA trigger fixture must produce signals");
  const netUsd = c.known ? (c.loss_c === 0 ? 0 : -(c.loss_c / 100)) : Number.NaN;
  const reasoning = taExhaustionReasoning(signals, netUsd, replayTaExhaustionLabel(netUsd));
  if (reasoning.includes("P&L unknown")) return 0;
  return reasoning.includes("profit-exhaustion") ? 2 : 1;
}

function taGateExpect(known: boolean, lossC: number): boolean {
  const netUsd = known ? (lossC === 0 ? 0 : -(lossC / 100)) : Number.NaN;
  return frozenTaExhaustionPnlGateSatisfied(netUsd);
}

function taHoldOkExpect(c: TaHoldOkCase): boolean {
  return (
    taExhaustionVote({
      closes: TA_TRIGGER_CLOSES,
      ageMs: c.age_ms,
      policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: c.min_hold_ms },
    }) !== null
  );
}

function taRsiTripExpect(c: TaRsiTripsCase): boolean {
  const signals = taExhaustionSignals(c.closes, c.threshold);
  if (signals === null) throw new Error(`ta_rsi_trips series produced no signals for ${c.name}`);
  return signals.rsiOverbought;
}

function taVoteExpect(c: TaVoteCase): boolean {
  return (
    frozenMaybeTaExhaustionExit({
      poolAddress: POOL,
      positionId: "exit-ta-pos",
      closes: c.confluent ? TA_TRIGGER_CLOSES : TA_FLAT_CLOSES,
      ageMs: c.hold_ok ? 1_000 : 500,
      netPnlUsd: c.pnl_ok ? 1 : -1,
      policy: {
        ...TA_EXHAUSTION_DEFAULT_POLICY,
        enabled: c.enabled,
        minHoldMs: 1_000,
        minNetUsd: 0,
      },
    }) !== null
  );
}

function tsMaturityDynamicHours(c: MaturityCase): number {
  const ms = resolveExitMaturityMs({
    ageMs: c.age_h * H,
    accruedFeesUsd: c.accrued_c / 100,
    roundTripCostUsd: c.roundtrip_c / 100,
    fallbackMs: c.fallback_h * H,
  });
  if (ms % H !== 0) throw new Error(`maturity vector not hour-exact: ${c.name}`);
  return ms / H;
}

function tsMaturityFloorHours(
  enabled: boolean,
  c: {
    readonly name: string;
    readonly age_h: number;
    readonly accrued_c: number;
    readonly roundtrip_c: number;
    readonly fallback_h: number;
    readonly static_h: number;
  },
): number {
  const ms = resolveTaMaturityFloorMs({
    enabled,
    ageMs: c.age_h * H,
    accruedFeesUsd: c.accrued_c / 100,
    roundTripCostUsd: c.roundtrip_c / 100,
    fallbackMs: c.fallback_h * H,
    staticMinHoldMs: c.static_h * H,
  });
  if (ms % H !== 0) throw new Error(`maturity floor vector not hour-exact: ${c.name}`);
  return ms / H;
}

function taMaturityGeExpect(c: TaMaturityGeCase): number {
  return tsMaturityFloorHours(true, c);
}

function taMaturityHExpect(c: TaMaturityHCase): number {
  return tsMaturityFloorHours(c.floor_on, c);
}

function taSignedLossExpect(c: TaSignedLossCase): number {
  const netUsd = c.net_neg ? -(c.net_mag_c / 100) : c.net_mag_c / 100;
  return Math.max(0, -Math.round(netUsd * 100));
}

function taPnlGateMinExpect(c: TaPnlGateMinCase): boolean {
  const netUsd = c.known
    ? c.net_neg && c.net_mag_c > 0
      ? -(c.net_mag_c / 100)
      : c.net_mag_c / 100
    : Number.NaN;
  return frozenTaExhaustionPnlGateSatisfied(netUsd, c.min_buffer_c / 100);
}

// ─── Fixture staleness checks ────────────────────────────────────────────────

function pushNumberField(stale: Diff[], label: string, want: number, stored: number): void {
  if (want !== stored) stale.push(`${label}: TS now ${want}, fixture ${stored}`);
}

function pushBoolField(stale: Diff[], label: string, want: boolean, stored: boolean): void {
  if (want !== stored) stale.push(`${label}: TS now ${String(want)}, fixture ${String(stored)}`);
}

function checkExitSections(f: ExitTaGuardFixture, stale: Diff[]): void {
  for (const c of f.exit_order) {
    pushNumberField(stale, `${c.name}.expected_code`, exitOrderExpect(c), c.expected_code);
  }
  for (const c of f.capital_exit) {
    pushBoolField(stale, `${c.name}.expected_exit`, capitalExitExpect(c), c.expected_exit);
  }
  for (const c of f.loss_magnitude) {
    const p = lossProjection(c);
    pushBoolField(stale, `${c.name}.pnl_neg`, p.pnlNeg, c.pnl_neg);
    pushNumberField(stale, `${c.name}.pnl_mag_cents`, p.pnlMagCents, c.pnl_mag_cents);
    pushNumberField(stale, `${c.name}.floor_mag_cents`, p.floorMagCents, c.floor_mag_cents);
    pushBoolField(stale, `${c.name}.expected_fires`, p.fires, c.expected_fires);
  }
  for (const c of f.dust_exit) {
    pushBoolField(stale, `${c.name}.expected_fires`, dustExpect(c), c.expected_fires);
  }
  for (const c of f.ta_exhausted) {
    pushBoolField(stale, `${c.name}.expected_fires`, taExhaustedExpect(c), c.expected_fires);
  }
}

function checkTaAccountingSections(f: ExitTaGuardFixture, stale: Diff[]): void {
  for (const c of f.ta_income) {
    pushNumberField(stale, `${c.name}.expected_income_c`, taIncomeExpect(c), c.expected_income_c);
  }
  for (const c of f.ta_outgo) {
    pushNumberField(stale, `${c.name}.expected_outgo_c`, taOutgoExpect(c), c.expected_outgo_c);
  }
  for (const c of f.ta_pnl) {
    const e = taPnlExpect(c);
    pushNumberField(stale, `${c.name}.expected_gain_c`, e.gain, c.expected_gain_c);
    pushNumberField(stale, `${c.name}.expected_loss_c`, e.loss, c.expected_loss_c);
  }
  for (const c of f.ta_known) {
    pushBoolField(stale, `${c.name}.expected_known`, taKnownExpect(c), c.expected_known);
  }
  for (const c of f.ta_label) {
    pushNumberField(stale, `${c.name}.expected_label`, taLabelExpect(c), c.expected_label);
  }
  for (const c of f.ta_nonnegative) {
    pushBoolField(
      stale,
      `${c.name}.expected_nonnegative`,
      taGateExpect(c.known, c.loss_c),
      c.expected_nonnegative,
    );
  }
  for (const c of f.ta_pnl_gate) {
    pushBoolField(
      stale,
      `${c.name}.expected_pass`,
      taGateExpect(c.known, c.loss_c),
      c.expected_pass,
    );
  }
}

function checkTaGateSections(f: ExitTaGuardFixture, stale: Diff[]): void {
  for (const c of f.ta_hold_ok) {
    pushBoolField(stale, `${c.name}.expected_ok`, taHoldOkExpect(c), c.expected_ok);
  }
  for (const c of f.ta_rsi_trips) {
    const signals = taExhaustionSignals(c.closes, c.threshold);
    if (signals === null) {
      stale.push(`${c.name}: TS series produced no signals`);
      continue;
    }
    pushNumberField(stale, `${c.name}.rsi`, signals.rsi2, c.rsi);
    pushBoolField(stale, `${c.name}.expected_trips`, signals.rsiOverbought, c.expected_trips);
  }
  for (const c of f.ta_vote) {
    pushBoolField(stale, `${c.name}.expected_vote`, taVoteExpect(c), c.expected_vote);
  }
}

function checkTaMaturitySections(f: ExitTaGuardFixture, stale: Diff[]): void {
  for (const c of f.ta_maturity_rt) {
    pushNumberField(stale, `${c.name}.expected_h`, tsMaturityDynamicHours(c), c.expected_h);
  }
  for (const c of f.ta_maturity_dynamic) {
    pushNumberField(stale, `${c.name}.expected_h`, tsMaturityDynamicHours(c), c.expected_h);
  }
  for (const c of f.ta_maturity_ge) {
    pushNumberField(stale, `${c.name}.expected_h`, taMaturityGeExpect(c), c.expected_h);
  }
  for (const c of f.ta_maturity_h) {
    pushNumberField(stale, `${c.name}.expected_h`, taMaturityHExpect(c), c.expected_h);
  }
}

function checkTaTailSections(f: ExitTaGuardFixture, stale: Diff[]): void {
  for (const c of f.ta_signed_loss) {
    pushNumberField(stale, `${c.name}.expected_loss_c`, taSignedLossExpect(c), c.expected_loss_c);
  }
  for (const c of f.ta_pnl_gate_min) {
    pushBoolField(stale, `${c.name}.expected_pass`, taPnlGateMinExpect(c), c.expected_pass);
  }
}

// oxlint-disable-next-line complexity -- fixture staleness across five indicator sections.
function checkTaIndicatorSections(f: ExitTaGuardFixture, stale: Diff[]): void {
  const fib = new Map(buildTaFibSupport().map((r) => [r.name, r]));
  for (const c of f.ta_fib_support) {
    const want = fib.get(c.name);
    if (want === undefined) {
      stale.push(`${c.name}: not produced by TS builder`);
      continue;
    }
    pushNumberField(
      stale,
      `${c.name}.expected_support_r_bps`,
      want.expected_support_r_bps,
      c.expected_support_r_bps,
    );
    pushBoolField(stale, `${c.name}.expected_broken`, want.expected_broken, c.expected_broken);
    pushBoolField(stale, `${c.name}.expected_at_fib`, want.expected_at_fib, c.expected_at_fib);
    pushBoolField(
      stale,
      `${c.name}.expected_at_support`,
      want.expected_at_support,
      c.expected_at_support,
    );
  }
  const ath = new Map(buildTaAthBidask().map((r) => [r.name, r]));
  for (const c of f.ta_ath_bidask) {
    const want = ath.get(c.name);
    if (want === undefined) {
      stale.push(`${c.name}: not produced by TS builder`);
      continue;
    }
    pushBoolField(
      stale,
      `${c.name}.expected_proximity`,
      want.expected_proximity,
      c.expected_proximity,
    );
  }
  const policy = new Map(buildTaExhaustionPolicy().map((r) => [r.name, r]));
  for (const c of f.ta_exhaustion_policy) {
    const want = policy.get(c.name);
    if (want === undefined) {
      stale.push(`${c.name}: not produced by TS builder`);
      continue;
    }
    pushBoolField(stale, `${c.name}.expected_enabled`, want.expected_enabled, c.expected_enabled);
    pushNumberField(
      stale,
      `${c.name}.expected_rsi_threshold`,
      want.expected_rsi_threshold,
      c.expected_rsi_threshold,
    );
    pushNumberField(
      stale,
      `${c.name}.expected_min_hold_ms`,
      want.expected_min_hold_ms,
      c.expected_min_hold_ms,
    );
    pushNumberField(
      stale,
      `${c.name}.expected_min_net_cents`,
      want.expected_min_net_cents,
      c.expected_min_net_cents,
    );
    pushNumberField(
      stale,
      `${c.name}.expected_min_net_bps`,
      want.expected_min_net_bps,
      c.expected_min_net_bps,
    );
  }
  const dip = new Map(buildTaEntryDip().map((r) => [r.name, r]));
  for (const c of f.ta_entry_dip) {
    const want = dip.get(c.name);
    if (want === undefined) {
      stale.push(`${c.name}: not produced by TS builder`);
      continue;
    }
    pushNumberField(
      stale,
      `${c.name}.expected_kind_code`,
      want.expected_kind_code,
      c.expected_kind_code,
    );
    pushNumberField(
      stale,
      `${c.name}.expected_dip_offset_bins`,
      want.expected_dip_offset_bins,
      c.expected_dip_offset_bins,
    );
    pushBoolField(
      stale,
      `${c.name}.expected_single_sided_y`,
      want.expected_single_sided_y,
      c.expected_single_sided_y,
    );
  }
  const lock = new Map(buildTaProfitLock().map((r) => [r.name, r]));
  for (const c of f.ta_profit_lock) {
    const want = lock.get(c.name);
    if (want === undefined) {
      stale.push(`${c.name}: not produced by TS builder`);
      continue;
    }
    pushBoolField(stale, `${c.name}.expected_lock`, want.expected_lock, c.expected_lock);
  }
}

// ─── Comparison checks ───────────────────────────────────────────────────────

function rowMismatchLabel(name: string, got: ExitTaGuardRow | undefined, index: number): Diff {
  if (got === undefined) return `${name}: row ${index} missing`;
  return `${name}: row ${index} is ${got.family}:${got.name}`;
}

function compareExitOrder(
  cases: ReadonlyArray<ExitOrderCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "exit_order" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = exitOrderExpect(c);
    if (got.code !== want) diffs.push(`${c.name}.code: blood ${got.code} ts ${want}`);
  }
  return index;
}

function compareCapitalExit(
  cases: ReadonlyArray<CapitalExitCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "capital_exit" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = capitalExitExpect(c);
    if (got.fires !== want) {
      diffs.push(`${c.name}.fires: blood ${String(got.fires)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareLossMagnitude(
  cases: ReadonlyArray<LossMagnitudeCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "loss_magnitude" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = lossProjection(c).fires;
    if (got.fires !== want) {
      diffs.push(`${c.name}.fires: blood ${String(got.fires)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareDustExit(
  cases: ReadonlyArray<DustExitCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "dust_exit" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = dustExpect(c);
    if (got.fires !== want) {
      diffs.push(`${c.name}.fires: blood ${String(got.fires)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaExhausted(
  cases: ReadonlyArray<TaExhaustedCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_exhausted" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taExhaustedExpect(c);
    if (got.fires !== want) {
      diffs.push(`${c.name}.fires: blood ${String(got.fires)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaEnterBlocked(
  cases: ReadonlyArray<TaEnterBlockedCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_enter_blocked" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = c.expected_blocks;
    if (got.blocks !== want) {
      diffs.push(`${c.name}.blocks: blood ${String(got.blocks)} expected ${String(want)}`);
    }
  }
  return index;
}

function compareTaIncome(
  cases: ReadonlyArray<TaIncomeCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_income" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taIncomeExpect(c);
    if (got.income_c !== want) {
      diffs.push(`${c.name}.income_c: blood ${got.income_c} ts ${want}`);
    }
  }
  return index;
}

function compareTaOutgo(
  cases: ReadonlyArray<TaOutgoCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_outgo" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taOutgoExpect(c);
    if (got.outgo_c !== want) diffs.push(`${c.name}.outgo_c: blood ${got.outgo_c} ts ${want}`);
  }
  return index;
}

function compareTaPnl(
  cases: ReadonlyArray<TaPnlCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_pnl" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taPnlExpect(c);
    if (got.gain_c !== want.gain) {
      diffs.push(`${c.name}.gain_c: blood ${got.gain_c} ts ${want.gain}`);
    }
    if (got.loss_c !== want.loss) {
      diffs.push(`${c.name}.loss_c: blood ${got.loss_c} ts ${want.loss}`);
    }
  }
  return index;
}

function compareTaKnown(
  cases: ReadonlyArray<TaKnownCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_known" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taKnownExpect(c);
    if (got.known !== want) {
      diffs.push(`${c.name}.known: blood ${String(got.known)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaLabel(
  cases: ReadonlyArray<TaLabelCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_label" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taLabelExpect(c);
    if (got.label !== want) diffs.push(`${c.name}.label: blood ${got.label} ts ${want}`);
  }
  return index;
}

function compareTaNonnegative(
  cases: ReadonlyArray<TaNonnegativeCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_nonnegative" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taGateExpect(c.known, c.loss_c);
    if (got.nonnegative !== want) {
      diffs.push(`${c.name}.nonnegative: blood ${String(got.nonnegative)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaPnlGate(
  cases: ReadonlyArray<TaPnlGateCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_pnl_gate" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taGateExpect(c.known, c.loss_c);
    if (got.passes !== want) {
      diffs.push(`${c.name}.passes: blood ${String(got.passes)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaHoldOk(
  cases: ReadonlyArray<TaHoldOkCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_hold_ok" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taHoldOkExpect(c);
    if (got.ok !== want) diffs.push(`${c.name}.ok: blood ${String(got.ok)} ts ${String(want)}`);
  }
  return index;
}

function compareTaRsiTrips(
  cases: ReadonlyArray<TaRsiTripsCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_rsi_trips" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taRsiTripExpect(c);
    if (got.trips !== want) {
      diffs.push(`${c.name}.trips: blood ${String(got.trips)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaVote(
  cases: ReadonlyArray<TaVoteCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_vote" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taVoteExpect(c);
    if (got.votes !== want) {
      diffs.push(`${c.name}.votes: blood ${String(got.votes)} ts ${String(want)}`);
    }
  }
  return index;
}

function compareTaMaturityRt(
  cases: ReadonlyArray<MaturityCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_maturity_rt" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = tsMaturityDynamicHours(c);
    if (got.hours !== want) diffs.push(`${c.name}.hours: blood ${got.hours} ts ${want}`);
  }
  return index;
}

function compareTaMaturityDynamic(
  cases: ReadonlyArray<MaturityCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_maturity_dynamic" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = tsMaturityDynamicHours(c);
    if (got.hours !== want) diffs.push(`${c.name}.hours: blood ${got.hours} ts ${want}`);
  }
  return index;
}

function compareTaMaturityGe(
  cases: ReadonlyArray<TaMaturityGeCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_maturity_ge" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taMaturityGeExpect(c);
    if (got.hours !== want) diffs.push(`${c.name}.hours: blood ${got.hours} ts ${want}`);
  }
  return index;
}

function compareTaMaturityH(
  cases: ReadonlyArray<TaMaturityHCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_maturity_h" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taMaturityHExpect(c);
    if (got.hours !== want) diffs.push(`${c.name}.hours: blood ${got.hours} ts ${want}`);
  }
  return index;
}

function compareTaSignedLoss(
  cases: ReadonlyArray<TaSignedLossCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_signed_loss" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taSignedLossExpect(c);
    if (got.loss_c !== want) diffs.push(`${c.name}.loss_c: blood ${got.loss_c} ts ${want}`);
  }
  return index;
}

function compareTaPnlGateMin(
  cases: ReadonlyArray<TaPnlGateMinCase>,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.family !== "ta_pnl_gate_min" || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    const want = taPnlGateMinExpect(c);
    if (got.passes !== want) {
      diffs.push(`${c.name}.passes: blood ${String(got.passes)} ts ${String(want)}`);
    }
  }
  return index;
}

// oxlint-disable-next-line complexity -- fixture-vs-blood comparison across five indicator row shapes.
function compareTaIndicator(
  cases: ReadonlyArray<
    TaFibSupportCase | TaAstBidaskCase | TaExhaustionPolicyCase | TaEntryDipCase | TaProfitLockCase
  >,
  rows: ReadonlyArray<ExitTaGuardRow>,
  start: number,
  diffs: Diff[],
): number {
  let index = start;
  for (const c of cases) {
    const got = rows[index];
    const current = index;
    index += 1;
    if (got === undefined || got.name !== c.name) {
      diffs.push(rowMismatchLabel(c.name, got, current));
      continue;
    }
    if (got.family === "ta_fib_support" && "expected_support_r_bps" in c) {
      if (
        got.support_r_bps !== c.expected_support_r_bps ||
        got.broken !== c.expected_broken ||
        got.at_fib !== c.expected_at_fib ||
        got.at_support !== c.expected_at_support
      ) {
        diffs.push(`${c.name}: ta_fib_support blood mismatch`);
      }
    } else if (got.family === "ta_ath_bidask" && "expected_proximity" in c) {
      if (got.proximity !== c.expected_proximity) {
        diffs.push(`${c.name}.proximity: blood ${got.proximity} ts ${c.expected_proximity}`);
      }
    } else if (got.family === "ta_exhaustion_policy" && "expected_min_net_bps" in c) {
      if (
        got.enabled !== c.expected_enabled ||
        got.rsi_threshold !== c.expected_rsi_threshold ||
        got.min_hold_ms !== c.expected_min_hold_ms ||
        got.min_net_cents !== c.expected_min_net_cents ||
        got.min_net_bps !== c.expected_min_net_bps
      ) {
        diffs.push(`${c.name}: ta_exhaustion_policy blood mismatch`);
      }
    } else if (got.family === "ta_entry_dip" && "expected_kind_code" in c) {
      if (
        got.kind_code !== c.expected_kind_code ||
        got.dip_offset_bins !== c.expected_dip_offset_bins ||
        got.single_sided_y !== c.expected_single_sided_y
      ) {
        diffs.push(`${c.name}: ta_entry_dip blood mismatch`);
      }
    } else if (got.family === "ta_profit_lock" && "expected_lock" in c) {
      if (got.lock !== c.expected_lock) {
        diffs.push(`${c.name}.lock: blood ${got.lock} ts ${c.expected_lock}`);
      }
    } else {
      diffs.push(rowMismatchLabel(c.name, got, current));
    }
  }
  return index;
}

function expectedRowCount(f: ExitTaGuardFixture): number {
  return (
    f.exit_order.length +
    f.capital_exit.length +
    f.loss_magnitude.length +
    f.dust_exit.length +
    f.ta_exhausted.length +
    f.ta_enter_blocked.length +
    f.ta_income.length +
    f.ta_outgo.length +
    f.ta_pnl.length +
    f.ta_known.length +
    f.ta_label.length +
    f.ta_nonnegative.length +
    f.ta_pnl_gate.length +
    f.ta_hold_ok.length +
    f.ta_rsi_trips.length +
    f.ta_vote.length +
    f.ta_maturity_rt.length +
    f.ta_maturity_dynamic.length +
    f.ta_maturity_ge.length +
    f.ta_maturity_h.length +
    f.ta_signed_loss.length +
    f.ta_pnl_gate_min.length +
    f.ta_fib_support.length +
    f.ta_ath_bidask.length +
    f.ta_exhaustion_policy.length +
    f.ta_entry_dip.length +
    f.ta_profit_lock.length
  );
}

function compareFixtureText(f: ExitTaGuardFixture, rows: ReadonlyArray<ExitTaGuardRow>): Diff[] {
  const expectedCount = expectedRowCount(f);
  if (rows.length !== expectedCount) {
    return [`row count blood=${rows.length} fixture=${expectedCount}`];
  }
  const diffs: Diff[] = [];
  let index = 0;
  index = compareExitOrder(f.exit_order, rows, index, diffs);
  index = compareCapitalExit(f.capital_exit, rows, index, diffs);
  index = compareLossMagnitude(f.loss_magnitude, rows, index, diffs);
  index = compareDustExit(f.dust_exit, rows, index, diffs);
  index = compareTaExhausted(f.ta_exhausted, rows, index, diffs);
  index = compareTaEnterBlocked(f.ta_enter_blocked, rows, index, diffs);
  index = compareTaIncome(f.ta_income, rows, index, diffs);
  index = compareTaOutgo(f.ta_outgo, rows, index, diffs);
  index = compareTaPnl(f.ta_pnl, rows, index, diffs);
  index = compareTaKnown(f.ta_known, rows, index, diffs);
  index = compareTaLabel(f.ta_label, rows, index, diffs);
  index = compareTaNonnegative(f.ta_nonnegative, rows, index, diffs);
  index = compareTaPnlGate(f.ta_pnl_gate, rows, index, diffs);
  index = compareTaHoldOk(f.ta_hold_ok, rows, index, diffs);
  index = compareTaRsiTrips(f.ta_rsi_trips, rows, index, diffs);
  index = compareTaVote(f.ta_vote, rows, index, diffs);
  index = compareTaMaturityRt(f.ta_maturity_rt, rows, index, diffs);
  index = compareTaMaturityDynamic(f.ta_maturity_dynamic, rows, index, diffs);
  index = compareTaMaturityGe(f.ta_maturity_ge, rows, index, diffs);
  index = compareTaMaturityH(f.ta_maturity_h, rows, index, diffs);
  index = compareTaSignedLoss(f.ta_signed_loss, rows, index, diffs);
  index = compareTaPnlGateMin(f.ta_pnl_gate_min, rows, index, diffs);
  index = compareTaIndicator(f.ta_fib_support, rows, index, diffs);
  index = compareTaIndicator(f.ta_ath_bidask, rows, index, diffs);
  index = compareTaIndicator(f.ta_exhaustion_policy, rows, index, diffs);
  index = compareTaIndicator(f.ta_entry_dip, rows, index, diffs);
  compareTaIndicator(f.ta_profit_lock, rows, index, diffs);
  return diffs;
}

function checkFixtureText(f: ExitTaGuardFixture): Diff[] {
  const stale: Diff[] = [];
  checkExitSections(f, stale);
  checkTaAccountingSections(f, stale);
  checkTaGateSections(f, stale);
  checkTaMaturitySections(f, stale);
  checkTaTailSections(f, stale);
  checkTaIndicatorSections(f, stale);
  return stale;
}

const exitTaGuards = {
  id: "exit-ta-guards",
  fixture: "fixtures/exit-ta-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = exitTaGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`exit-ta-guards fixture malformed: ${parsed.error.message}`];
    return checkFixtureText(parsed.data);
  },
  compare(text: string, output: string): Diff[] {
    const parsed = exitTaGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`exit-ta-guards fixture malformed: ${parsed.error.message}`];
    const rowsParsed = z.array(exitTaGuardRow).safeParse(JSON.parse(output));
    if (!rowsParsed.success) {
      return [`exit-ta-guards blood output malformed: ${rowsParsed.error.message}`];
    }
    return compareFixtureText(parsed.data, rowsParsed.data);
  },
};

export { exitTaGuards };
