// Generates the Blood parity fixture table for the exit-precedence and
// TA-exhaustion integer kernels (`native/blood/exit_ta_guard_kernels.blood`).
//
// Oracles:
// - `isPositionLossCapBreached` in `engine/position-loss-cap.ts`
// - `isDustExit` in `engine/cycle/program-policy.ts`
// - `evaluateRisk` EXIT precedence in `engine/risk-service.ts`
// - `isTaExhausted` / `taExhaustionNetPnlUsd` / `taExhaustionReasoning` /
//   `taExhaustionPnlGateSatisfied` / `taExhaustionVote` /
//   `maybeTaExhaustionExit` / `taExhaustionSignals` in `engine/ta-exhaustion.ts`
// - `isTaEnterBlocked` in `engine/ta-signals.ts`
// - `resolveExitMaturityMs` / `resolveTaMaturityFloorMs` in
//   `engine/hold-policy.ts`
// - `exit_order` is a pure precedence spec (not wired into
//   `checkDeterministicExits`); its fixture oracle is the documented TS mirror
//   matching `bench/lean-parity.test.ts` `tsExitOrder`.
// Expected values are the TS oracles' verdicts, so the fixture cannot drift.
//
// Regenerate with: bun run scripts/blood/gen-exit-ta-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPositionLossCapBreached } from "../../engine/position-loss-cap.js";
import { isDustExit } from "../../engine/cycle/program-policy.js";
import { evaluateRisk, type RiskConfig } from "../../engine/risk-service.js";
import type { RiskContext } from "../../engine/services.js";
import type { ActionType, AgentDecision } from "../../engine/types.js";
import {
  TA_EXHAUSTION_DEFAULT_POLICY,
  isTaExhausted,
  maybeTaExhaustionExit,
  taExhaustionNetPnlUsd,
  taExhaustionPnlGateSatisfied,
  taExhaustionReasoning,
  taExhaustionSignals,
  taExhaustionVote,
} from "../../engine/ta-exhaustion.js";
import { isTaEnterBlocked, type TaSignal } from "../../engine/ta-signals.js";
import { resolveExitMaturityMs, resolveTaMaturityFloorMs } from "../../engine/hold-policy.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/exit-ta-guard-cases.json",
);

const H = 3_600_000;
const POOL = "ExitTaGuardPool1111111111111111111111111111";
const TA_TRIGGER_CLOSES: readonly number[] = [...Array<number>(39).fill(90), 90.9];
const TA_FLAT_CLOSES: readonly number[] = [...Array<number>(40).fill(90)];

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function safeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`exit-ta-guard fixture ${label} is not a safe integer: ${value}`);
  }
  return value;
}

// ─── Risk-oracle helpers (capital EXIT) ──────────────────────────────────────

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

function capitalExitExpect(danger: boolean, confidencePct: number): boolean {
  const action: ActionType = danger ? "EXIT" : "ENTER";
  const decision: AgentDecision = {
    action,
    poolAddress: POOL,
    confidence: confidencePct / 100,
    reasoning: "exit-ta-guard capital precedence",
    positionSizeUsd: 100,
  };
  const result = evaluateRisk(RISK_CONFIG, decision, riskContext());
  return result.approved && result.reason.includes("capital protection");
}

// Documented TS mirror of the exit-class precedence (bench/lean-parity tsExitOrder):
// TP-ladder (1) > TA-exhaustion (2) > loss-side (3) > none (0).
function tsExitOrder(tpHit: boolean, taHit: boolean, lossHit: boolean): number {
  if (tpHit) return 1;
  if (taHit) return 2;
  if (lossHit) return 3;
  return 0;
}

// ─── Row shapes ──────────────────────────────────────────────────────────────

interface ExitOrderRow {
  readonly name: string;
  readonly tp_hit: boolean;
  readonly ta_hit: boolean;
  readonly loss_hit: boolean;
  readonly expected_code: number;
}
interface CapitalExitRow {
  readonly name: string;
  readonly danger: boolean;
  readonly confidence_pct: number;
  readonly expected_exit: boolean;
}
interface LossMagnitudeRow {
  readonly name: string;
  readonly deposited_cents: number;
  readonly current_cents: number;
  readonly fees_cents: number;
  readonly rewards_cents: number;
  readonly max_loss_bps: number;
  readonly pnl_neg: boolean;
  readonly pnl_mag_cents: number;
  readonly floor_mag_cents: number;
  readonly expected_fires: boolean;
}
interface DustExitRow {
  readonly name: string;
  readonly dust_cents: number;
  readonly mark_cents: number;
  readonly expected_fires: boolean;
}
interface TaExhaustedRow {
  readonly name: string;
  readonly rsi_overbought: boolean;
  readonly above_bb_upper: boolean;
  readonly macd_first_green: boolean;
  readonly expected_fires: boolean;
}
interface TaEnterBlockedRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly known: boolean;
  readonly extended_top: boolean;
  readonly broken_support: boolean;
  readonly expected_blocks: boolean;
}
interface TaIncomeRow {
  readonly name: string;
  readonly mark_c: number;
  readonly fees_c: number;
  readonly rewards_c: number;
  readonly pending_fees_c: number;
  readonly pending_rewards_c: number;
  readonly expected_income_c: number;
}
interface TaOutgoRow {
  readonly name: string;
  readonly deposit_c: number;
  readonly rebalance_c: number;
  readonly close_c: number;
  readonly expected_outgo_c: number;
}
interface TaPnlRow {
  readonly name: string;
  readonly mark_c: number;
  readonly fees_c: number;
  readonly rewards_c: number;
  readonly pending_fees_c: number;
  readonly pending_rewards_c: number;
  readonly deposit_c: number;
  readonly rebalance_c: number;
  readonly close_c: number;
  readonly expected_gain_c: number;
  readonly expected_loss_c: number;
}
interface TaKnownRow {
  readonly name: string;
  readonly mark_known: boolean;
  readonly pending_known: boolean;
  readonly overhead_known: boolean;
  readonly net_known: boolean;
  readonly expected_known: boolean;
}
interface TaLabelRow {
  readonly name: string;
  readonly loss_c: number;
  readonly known: boolean;
  readonly expected_label: number;
}
interface TaNonnegativeRow {
  readonly name: string;
  readonly known: boolean;
  readonly loss_c: number;
  readonly expected_nonnegative: boolean;
}
interface TaPnlGateRow {
  readonly name: string;
  readonly known: boolean;
  readonly loss_c: number;
  readonly expected_pass: boolean;
}
interface TaHoldOkRow {
  readonly name: string;
  readonly age_ms: number;
  readonly min_hold_ms: number;
  readonly expected_ok: boolean;
}
interface TaRsiTripsRow {
  readonly name: string;
  readonly closes: readonly number[];
  readonly rsi: number;
  readonly threshold: number;
  readonly expected_trips: boolean;
}
interface TaVoteRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly hold_ok: boolean;
  readonly confluent: boolean;
  readonly pnl_ok: boolean;
  readonly expected_vote: boolean;
}
interface TaMaturityRtRow {
  readonly name: string;
  readonly accrued_c: number;
  readonly roundtrip_c: number;
  readonly age_h: number;
  readonly fallback_h: number;
  readonly expected_h: number;
}
interface TaMaturityDynamicRow {
  readonly name: string;
  readonly accrued_c: number;
  readonly roundtrip_c: number;
  readonly age_h: number;
  readonly fallback_h: number;
  readonly expected_h: number;
}
interface TaMaturityGeRow {
  readonly name: string;
  readonly covered: boolean;
  readonly accrued_c: number;
  readonly roundtrip_c: number;
  readonly age_h: number;
  readonly fallback_h: number;
  readonly static_h: number;
  readonly expected_h: number;
}
interface TaMaturityHRow {
  readonly name: string;
  readonly floor_on: boolean;
  readonly accrued_c: number;
  readonly roundtrip_c: number;
  readonly age_h: number;
  readonly fallback_h: number;
  readonly static_h: number;
  readonly expected_h: number;
}
interface TaSignedLossRow {
  readonly name: string;
  readonly net_neg: boolean;
  readonly net_mag_c: number;
  readonly expected_loss_c: number;
}
interface TaPnlGateMinRow {
  readonly name: string;
  readonly known: boolean;
  readonly net_neg: boolean;
  readonly net_mag_c: number;
  readonly min_buffer_c: number;
  readonly expected_pass: boolean;
}

const exitOrder: ExitOrderRow[] = [];
const capitalExit: CapitalExitRow[] = [];
const lossMagnitude: LossMagnitudeRow[] = [];
const dustExit: DustExitRow[] = [];
const taExhaustedRows: TaExhaustedRow[] = [];
const taEnterBlockedRows: TaEnterBlockedRow[] = [];
const taIncome: TaIncomeRow[] = [];
const taOutgo: TaOutgoRow[] = [];
const taPnl: TaPnlRow[] = [];
const taKnown: TaKnownRow[] = [];
const taLabel: TaLabelRow[] = [];
const taNonnegative: TaNonnegativeRow[] = [];
const taPnlGate: TaPnlGateRow[] = [];
const taHoldOk: TaHoldOkRow[] = [];
const taRsiTrips: TaRsiTripsRow[] = [];
const taVote: TaVoteRow[] = [];
const taMaturityRt: TaMaturityRtRow[] = [];
const taMaturityDynamic: TaMaturityDynamicRow[] = [];
const taMaturityGe: TaMaturityGeRow[] = [];
const taMaturityH: TaMaturityHRow[] = [];
const taSignedLoss: TaSignedLossRow[] = [];
const taPnlGateMin: TaPnlGateMinRow[] = [];

// ─── exit_order ──────────────────────────────────────────────────────────────

function addExitOrder(name: string, tp: boolean, ta: boolean, loss: boolean): void {
  const expected = tsExitOrder(tp, ta, loss);
  exitOrder.push({
    name,
    tp_hit: tp,
    ta_hit: ta,
    loss_hit: loss,
    expected_code: expected,
  });
}

function buildExitOrder(): void {
  // Lean law vectors (`exit_order_*`).
  addExitOrder("lean-tp-wins-over-all", true, true, true);
  addExitOrder("lean-ta-wins-without-tp", false, true, true);
  addExitOrder("lean-loss-only", false, false, true);
  addExitOrder("lean-hold-none", false, false, false);
  addExitOrder("lean-tp-only", true, false, false);
  addExitOrder("lean-tp-and-loss", true, false, true);
  addExitOrder("lean-ta-only", false, true, false);
  addExitOrder("lean-tp-and-ta", true, true, false);
}

// ─── capital_exit ────────────────────────────────────────────────────────────

function addCapitalExit(name: string, danger: boolean, confidencePct: number): void {
  const conf = safeInt(confidencePct, `${name}.confidence_pct`);
  const expected = capitalExitExpect(danger, conf);
  if (expected !== danger) {
    throw new Error(`capital_exit TS oracle drifted from the kernel rule for ${name}`);
  }
  capitalExit.push({
    name,
    danger,
    confidence_pct: conf,
    expected_exit: expected,
  });
}

function buildCapitalExit(): void {
  const confidences = [0, 1, 5, 50, 64, 65, 90, 95, 100];
  for (const danger of [true, false]) {
    for (const conf of confidences) {
      addCapitalExit(`danger-${String(danger)}-conf-${conf}`, danger, conf);
    }
  }
}

// ─── loss_magnitude_fires ────────────────────────────────────────────────────

function addLossMagnitude(
  name: string,
  depositedCents: number,
  currentCents: number,
  feesCents: number,
  rewardsCents: number,
  maxLossBps: number,
  strict = true,
): boolean {
  const dep = safeInt(depositedCents, `${name}.deposited_cents`);
  const cur = safeInt(currentCents, `${name}.current_cents`);
  const fees = safeInt(feesCents, `${name}.fees_cents`);
  const rewards = safeInt(rewardsCents, `${name}.rewards_cents`);
  const bps = safeInt(maxLossBps, `${name}.max_loss_bps`);
  if (dep <= 0 || bps <= 0) throw new Error(`loss_magnitude ${name} needs positive basis/pct`);
  const pnlCents = cur + fees + rewards - dep;
  const pnlNeg = pnlCents < 0;
  const pnlMag = Math.abs(pnlCents);
  const floorMag = Math.floor((dep * Math.min(bps, 10_000)) / 10_000);
  const rational = pnlNeg && floorMag <= pnlMag;
  const ts = isPositionLossCapBreached({
    depositedUsd: dep / 100,
    currentValueUsd: cur / 100,
    cumulativeFeesClaimedUsd: fees / 100,
    cumulativeRewardsClaimedUsd: rewards / 100,
    maxLossPct: bps / 10_000,
  });
  if (ts !== rational) {
    if (strict) {
      throw new Error(
        `loss_magnitude TS float verdict drifted from the exact-cent kernel rule for ${name}`,
      );
    }
    return false;
  }
  lossMagnitude.push({
    name,
    deposited_cents: dep,
    current_cents: cur,
    fees_cents: fees,
    rewards_cents: rewards,
    max_loss_bps: bps,
    pnl_neg: pnlNeg,
    pnl_mag_cents: pnlMag,
    floor_mag_cents: floorMag,
    expected_fires: ts,
  });
  return true;
}

function buildLossMagnitudeBoundaries(): void {
  // Exact-binary pct boundaries (25%/50%/75%/100%) plus non-boundary 5%/10%.
  addLossMagnitude("at-floor-5pct", 10_000, 9_503, 0, 0, 500);
  addLossMagnitude("above-floor-5pct", 10_000, 9_499, 0, 0, 500);
  addLossMagnitude("below-floor-5pct", 10_000, 9_501, 0, 0, 500);
  addLossMagnitude("profit-5pct", 10_000, 10_100, 0, 0, 500);
  addLossMagnitude("fees-credit-prevents-floor", 10_000, 9_400, 100, 0, 500);
  addLossMagnitude("rewards-credit-prevents-floor", 10_000, 9_400, 0, 100, 500);
  addLossMagnitude("fees-credit-still-breaches", 10_000, 9_490, 0, 0, 500);

  const pcts = [500, 1_000, 2_500, 5_000, 7_500, 10_000];
  const currentGrid = [9_000, 9_400, 9_499, 9_500, 9_501, 9_750, 10_000, 10_500];
  for (const bps of pcts) {
    for (const cur of currentGrid) {
      addLossMagnitude(`boundary-bps${bps}-cur${cur}`, 10_000, cur, 0, 0, bps);
    }
  }
  // Exact-binary floor boundary sweep.
  for (const bps of [2_500, 5_000, 7_500, 10_000]) {
    const floor = Math.floor((10_000 * bps) / 10_000);
    for (const delta of [-2, -1, 0, 1, 2]) {
      const cur = 10_000 - floor + delta;
      if (cur >= 0) addLossMagnitude(`floor-edge-bps${bps}-d${delta}`, 10_000, cur, 0, 0, bps);
    }
  }
  // Clamped pct > 100% behaves as 100%.
  addLossMagnitude("over-100pct-clamped-100-floor-hit", 10_000, 0, 0, 0, 15_000);
  addLossMagnitude("over-100pct-clamped-100-above", 10_000, 1, 0, 0, 15_000);
}

function buildLossMagnitudeSeeded(): void {
  const rand = seeded(0x10551);
  let seededRows = 0;
  let attempts = 0;
  while (seededRows < 80 && attempts < 500) {
    attempts += 1;
    // Exact-binary pcts only so the float oracle is deterministic at boundaries.
    const bps = [2_500, 5_000, 7_500, 10_000][Math.floor(rand() * 4)] ?? 5_000;
    const dep = Math.floor(rand() * 5_000_000) + 1;
    const floor = Math.floor((dep * bps) / 10_000);
    const jitter = Math.floor(rand() * 200) - 100;
    const cur = Math.max(0, dep - floor + jitter);
    if (addLossMagnitude(`seeded-${seededRows}`, dep, cur, 0, 0, bps, false)) seededRows += 1;
  }
  if (seededRows !== 80) throw new Error(`loss_magnitude seeded rows: ${seededRows}`);
}

function buildLossMagnitude(): void {
  buildLossMagnitudeBoundaries();
  buildLossMagnitudeSeeded();
}

// ─── dust_exit_fires ─────────────────────────────────────────────────────────

function addDustExit(name: string, dustCents: number, markCents: number): void {
  const dust = safeInt(dustCents, `${name}.dust_cents`);
  const mark = safeInt(markCents, `${name}.mark_cents`);
  const ts = isDustExit(dust > 0 ? dust / 100 : undefined, mark / 100);
  const rational = dust > 0 && mark < dust;
  if (ts !== rational) throw new Error(`dust_exit TS oracle drifted for ${name}`);
  dustExit.push({ name, dust_cents: dust, mark_cents: mark, expected_fires: ts });
}

function buildDustExit(): void {
  addDustExit("lean-at-floor-holds", 500, 500);
  addDustExit("lean-below-floor-fires", 500, 499);
  addDustExit("lean-above-floor-holds", 500, 501);
  addDustExit("floor-zero-disabled", 0, 0);
  addDustExit("floor-zero-nonzero-mark", 0, 1);
  addDustExit("floor-zero-huge-mark", 0, 1_000_000);
  const dustGrid = [0, 1, 10, 100, 500, 1_000, 5_000, 10_000];
  const markGrid = [0, 1, 10, 99, 100, 499, 500, 501, 1_000, 10_000];
  for (const dust of dustGrid) {
    for (const mark of markGrid) {
      addDustExit(`boundary-d${dust}-m${mark}`, dust, mark);
    }
  }
  const rand = seeded(0xd057);
  for (let i = 0; i < 80; i += 1) {
    const dust = i % 9 === 0 ? 0 : Math.floor(rand() * 20_000);
    addDustExit(`seeded-${i}`, dust, Math.floor(rand() * 20_000));
  }
}

// ─── ta_exhausted ────────────────────────────────────────────────────────────

function addTaExhausted(name: string, rsi: boolean, bb: boolean, macd: boolean): void {
  const expected = isTaExhausted(rsi, bb, macd);
  if (expected !== (rsi && (bb || macd))) {
    throw new Error(`isTaExhausted drifted for ${name}`);
  }
  taExhaustedRows.push({
    name,
    rsi_overbought: rsi,
    above_bb_upper: bb,
    macd_first_green: macd,
    expected_fires: expected,
  });
}

function buildTaExhausted(): void {
  for (const rsi of [false, true]) {
    for (const bb of [false, true]) {
      for (const macd of [false, true]) {
        addTaExhausted(`rsi${String(rsi)}-bb${String(bb)}-macd${String(macd)}`, rsi, bb, macd);
      }
    }
  }
}

// ─── ta_enter_blocked ────────────────────────────────────────────────────────

function taSignal(known: boolean, top: boolean, broken: boolean): TaSignal | null {
  if (!known) return null;
  return {
    percentB: 0.5,
    supertrendDirection: "up",
    supportPrice: 100,
    brokenSupport: broken,
    atSupport: false,
    athProximity: 0.8,
    extendedTop: top,
  };
}

function addTaEnterBlocked(
  name: string,
  enabled: boolean,
  known: boolean,
  top: boolean,
  broken: boolean,
): void {
  const expected = isTaEnterBlocked(enabled, taSignal(known, top, broken));
  if (expected !== (enabled && known && (top || broken))) {
    throw new Error(`isTaEnterBlocked drifted for ${name}`);
  }
  taEnterBlockedRows.push({
    name,
    enabled,
    known,
    extended_top: top,
    broken_support: broken,
    expected_blocks: expected,
  });
}

function buildTaEnterBlocked(): void {
  for (const enabled of [false, true]) {
    for (const known of [false, true]) {
      for (const top of [false, true]) {
        for (const broken of [false, true]) {
          addTaEnterBlocked(
            `en${String(enabled)}-known${String(known)}-top${String(top)}-broken${String(broken)}`,
            enabled,
            known,
            top,
            broken,
          );
        }
      }
    }
  }
}

// ─── TA projected P&L accounting (income/outgo/gain/loss) ────────────────────

interface TaCashflow {
  readonly mark_c: number;
  readonly fees_c: number;
  readonly rewards_c: number;
  readonly pending_fees_c: number;
  readonly pending_rewards_c: number;
  readonly deposit_c: number;
  readonly rebalance_c: number;
  readonly close_c: number;
}

function tsTaNetCents(c: TaCashflow): number {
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

function tsTaIncomeCents(c: TaCashflow): number {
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

function tsTaOutgoCents(c: TaCashflow): number {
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

function addTaIncome(
  name: string,
  markC: number,
  feesC: number,
  rewardsC: number,
  pendingFeesC: number,
  pendingRewardsC: number,
): void {
  const c: TaCashflow = {
    mark_c: safeInt(markC, `${name}.mark_c`),
    fees_c: safeInt(feesC, `${name}.fees_c`),
    rewards_c: safeInt(rewardsC, `${name}.rewards_c`),
    pending_fees_c: safeInt(pendingFeesC, `${name}.pending_fees_c`),
    pending_rewards_c: safeInt(pendingRewardsC, `${name}.pending_rewards_c`),
    deposit_c: 0,
    rebalance_c: 0,
    close_c: 0,
  };
  const sum = c.mark_c + c.fees_c + c.rewards_c + c.pending_fees_c + c.pending_rewards_c;
  const ts = tsTaIncomeCents(c);
  if (ts !== sum) throw new Error(`ta_income TS projection drifted for ${name}: ${ts} vs ${sum}`);
  taIncome.push({
    name,
    mark_c: c.mark_c,
    fees_c: c.fees_c,
    rewards_c: c.rewards_c,
    pending_fees_c: c.pending_fees_c,
    pending_rewards_c: c.pending_rewards_c,
    expected_income_c: ts,
  });
}

function addTaOutgo(name: string, depositC: number, rebalanceC: number, closeC: number): void {
  const c: TaCashflow = {
    mark_c: 0,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: safeInt(depositC, `${name}.deposit_c`),
    rebalance_c: safeInt(rebalanceC, `${name}.rebalance_c`),
    close_c: safeInt(closeC, `${name}.close_c`),
  };
  const sum = c.deposit_c + c.rebalance_c + c.close_c;
  const ts = tsTaOutgoCents(c);
  if (ts !== sum) throw new Error(`ta_outgo TS projection drifted for ${name}: ${ts} vs ${sum}`);
  taOutgo.push({
    name,
    deposit_c: c.deposit_c,
    rebalance_c: c.rebalance_c,
    close_c: c.close_c,
    expected_outgo_c: ts,
  });
}

function addTaPnl(name: string, c: TaCashflow): void {
  const cents = tsTaNetCents(c);
  const gain = Math.max(0, cents);
  const loss = Math.max(0, -cents);
  const income = c.mark_c + c.fees_c + c.rewards_c + c.pending_fees_c + c.pending_rewards_c;
  const outgo = c.deposit_c + c.rebalance_c + c.close_c;
  if (gain !== Math.max(0, income - outgo) || loss !== Math.max(0, outgo - income)) {
    throw new Error(`ta_pnl TS projection drifted for ${name}`);
  }
  taPnl.push({
    name,
    mark_c: c.mark_c,
    fees_c: c.fees_c,
    rewards_c: c.rewards_c,
    pending_fees_c: c.pending_fees_c,
    pending_rewards_c: c.pending_rewards_c,
    deposit_c: c.deposit_c,
    rebalance_c: c.rebalance_c,
    close_c: c.close_c,
    expected_gain_c: gain,
    expected_loss_c: loss,
  });
}

function buildTaAccounting(): void {
  // Lean `ta_*_c` law vectors (cents).
  addTaPnl("lean-rebalance-absent-is-gain", {
    mark_c: 1_011,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 10,
  });
  addTaPnl("lean-rebalance-cost-flips-to-loss", {
    mark_c: 1_011,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 2,
    close_c: 10,
  });
  addTaPnl("lean-pending-fees-flip-to-gain", {
    mark_c: 980,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 30,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 5,
  });
  addTaPnl("lean-pending-rewards-flip-to-gain", {
    mark_c: 980,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 30,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 5,
  });
  addTaPnl("lean-without-pending-is-loss", {
    mark_c: 980,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 5,
  });
  addTaPnl("lean-claimed-fees-and-rewards-credit", {
    mark_c: 1_000,
    fees_c: 10,
    rewards_c: 2,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 0,
  });
  addTaPnl("lean-flat-net-is-no-loss", {
    mark_c: 1_000,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 0,
  });

  addTaIncome("lean-income-mark-only", 1_000, 0, 0, 0, 0);
  addTaIncome("lean-income-all-legs", 1_000, 10, 2, 30, 7);
  addTaIncome("lean-income-zero", 0, 0, 0, 0, 0);
  addTaOutgo("lean-outgo-deposit-only", 1_000, 0, 0);
  addTaOutgo("lean-outgo-all-legs", 1_000, 2, 10);
  addTaOutgo("lean-outgo-zero", 0, 0, 0);

  // Bench-style vectors (dollar -> cent grid) plus boundaries.
  addTaPnl("bench-gain-small", {
    mark_c: 506,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 500,
    rebalance_c: 0,
    close_c: 0,
  });
  addTaPnl("bench-rebalance-flips", {
    mark_c: 506,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 500,
    rebalance_c: 2,
    close_c: 0,
  });
  addTaPnl("bench-pending-fees-flip", {
    mark_c: 490,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 30,
    pending_rewards_c: 0,
    deposit_c: 500,
    rebalance_c: 0,
    close_c: 0,
  });
  addTaPnl("bench-pending-rewards-flip", {
    mark_c: 490,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 30,
    deposit_c: 500,
    rebalance_c: 0,
    close_c: 0,
  });
  addTaPnl("bench-loss-no-pending", {
    mark_c: 490,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 500,
    rebalance_c: 0,
    close_c: 0,
  });
  addTaPnl("bench-claimed-fees-rewards", {
    mark_c: 500,
    fees_c: 10,
    rewards_c: 2,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 500,
    rebalance_c: 0,
    close_c: 0,
  });
  addTaPnl("close-cost-flips-to-loss", {
    mark_c: 1_000,
    fees_c: 0,
    rewards_c: 0,
    pending_fees_c: 0,
    pending_rewards_c: 0,
    deposit_c: 1_000,
    rebalance_c: 0,
    close_c: 1,
  });

  const rand = seeded(0x7ac0);
  for (let i = 0; i < 60; i += 1) {
    const cash: TaCashflow = {
      mark_c: Math.floor(rand() * 2_000_000),
      fees_c: Math.floor(rand() * 50_000),
      rewards_c: Math.floor(rand() * 20_000),
      pending_fees_c: Math.floor(rand() * 30_000),
      pending_rewards_c: Math.floor(rand() * 10_000),
      deposit_c: Math.floor(rand() * 2_000_000),
      rebalance_c: Math.floor(rand() * 50_000),
      close_c: Math.floor(rand() * 20_000),
    };
    addTaPnl(`seeded-${i}`, cash);
    addTaIncome(
      `seeded-${i}`,
      cash.mark_c,
      cash.fees_c,
      cash.rewards_c,
      cash.pending_fees_c,
      cash.pending_rewards_c,
    );
    addTaOutgo(`seeded-${i}`, cash.deposit_c, cash.rebalance_c, cash.close_c);
  }
}

// ─── ta_known / ta_label / gates / hold / rsi / vote ─────────────────────────

function taKnownExpect(
  markKnown: boolean,
  pendingKnown: boolean,
  overheadKnown: boolean,
  netKnown: boolean,
): boolean {
  const net = taExhaustionNetPnlUsd({
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    pendingFeesUsd: pendingKnown ? 0 : Number.NaN,
    pendingRewardsUsd: 0,
    markKnown,
    entryOverheadKnown: overheadKnown,
    transferFeeKnown: netKnown,
    ageMs: 0,
    paperTrading: true,
    closeCostsUsd: 0,
  });
  return Number.isFinite(net);
}

function buildTaKnown(): void {
  for (const mark of [false, true]) {
    for (const pending of [false, true]) {
      for (const overhead of [false, true]) {
        for (const net of [false, true]) {
          const expected = taKnownExpect(mark, pending, overhead, net);
          if (expected !== (mark && pending && overhead && net)) {
            throw new Error("ta_known TS projection drifted from the kernel conjunction");
          }
          taKnown.push({
            name: `mark${String(mark)}-pending${String(pending)}-overhead${String(overhead)}-net${String(net)}`,
            mark_known: mark,
            pending_known: pending,
            overhead_known: overhead,
            net_known: net,
            expected_known: expected,
          });
        }
      }
    }
  }
}

function taLabelExpect(lossC: number, known: boolean): number {
  const signals = taExhaustionSignals(TA_TRIGGER_CLOSES);
  if (signals === null) throw new Error("TA trigger fixture must produce signals");
  const netUsd = known ? (lossC === 0 ? 0 : -(lossC / 100)) : Number.NaN;
  const reasoning = taExhaustionReasoning(signals, netUsd);
  if (reasoning.includes("P&L unknown")) return 0;
  return reasoning.includes("profit-exhaustion") ? 2 : 1;
}

function buildTaLabel(): void {
  const lossGrid = [0, 1, 25, 100, 12_345];
  for (const known of [false, true]) {
    for (const lossC of lossGrid) {
      const expected = taLabelExpect(lossC, known);
      const rational = known ? (lossC === 0 ? 2 : 1) : 0;
      if (expected !== rational) throw new Error(`ta_label TS projection drifted for ${lossC}`);
      taLabel.push({
        name: `loss${lossC}-known${String(known)}`,
        loss_c: lossC,
        known,
        expected_label: expected,
      });
    }
  }
}

function buildTaGates(): void {
  const lossGrid = [0, 1, 2, 25, 100, 999, 10_000];
  for (const known of [false, true]) {
    for (const lossC of lossGrid) {
      const netUsd = known ? (lossC === 0 ? 0 : -(lossC / 100)) : Number.NaN;
      const pass = taExhaustionPnlGateSatisfied(netUsd);
      if (pass !== (known && lossC === 0)) {
        throw new Error(`ta_pnl_gate TS projection drifted for loss=${lossC}`);
      }
      taNonnegative.push({
        name: `loss${lossC}-known${String(known)}`,
        known,
        loss_c: lossC,
        expected_nonnegative: pass,
      });
      taPnlGate.push({
        name: `loss${lossC}-known${String(known)}`,
        known,
        loss_c: lossC,
        expected_pass: pass,
      });
    }
  }
}

function buildTaHoldOk(): void {
  const ages = [0, 1, 999, 1_000, 1_001, 3_499, 3_500, 3_501, 43_200_000];
  const floors = [0, 1, 1_000, 3_500, 43_200_000];
  for (const age of ages) {
    for (const floor of floors) {
      const vote = taExhaustionVote({
        closes: TA_TRIGGER_CLOSES,
        ageMs: age,
        policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: floor },
      });
      const expected = vote !== null;
      if (expected !== floor <= age) {
        throw new Error(`ta_hold_ok TS vote drifted at age=${age} floor=${floor}`);
      }
      taHoldOk.push({
        name: `age${age}-floor${floor}`,
        age_ms: age,
        min_hold_ms: floor,
        expected_ok: expected,
      });
    }
  }
  const rand = seeded(0x401d);
  for (let i = 0; i < 60; i += 1) {
    const age = Math.floor(rand() * 50_000_000);
    const floor = Math.floor(rand() * 50_000_000);
    const vote = taExhaustionVote({
      closes: TA_TRIGGER_CLOSES,
      ageMs: age,
      policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: floor },
    });
    const expected = vote !== null;
    if (expected !== floor <= age) {
      throw new Error(`ta_hold_ok TS vote drifted for seeded-${i}`);
    }
    taHoldOk.push({
      name: `seeded-${i}`,
      age_ms: age,
      min_hold_ms: floor,
      expected_ok: expected,
    });
  }
}

function rsiSeries(diffs: ReadonlyArray<number>): number[] {
  const closes = [90];
  let price = 90;
  for (let i = 0; i < 34; i += 1) {
    price += diffs[i] ?? 0;
    closes.push(price);
  }
  return closes;
}

function patternDiffs(kind: string, up: number, down: number, n: number): number[] {
  const diffs: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (kind === "alt") diffs.push(i % 2 === 0 ? up : -down);
    else if (kind === "uudd") diffs.push(i % 4 < 2 ? up : -down);
    else if (kind === "udd") diffs.push(i % 3 === 0 ? up : -down);
    else diffs.push(i % 3 < 2 ? up : -down);
  }
  return diffs;
}

function buildTaRsiTrips(): void {
  const series: ReadonlyArray<readonly [number, number[]]> = [
    [0, rsiSeries(Array<number>(34).fill(-1))],
    [10, rsiSeries(patternDiffs("alt", 1, 9, 2))],
    [25, rsiSeries(patternDiffs("alt", 1, 3, 2))],
    [50, rsiSeries([])],
    [60, rsiSeries(patternDiffs("alt", 1, 2, 3))],
    [75, rsiSeries(patternDiffs("alt", 3, 1, 2))],
    [80, rsiSeries(patternDiffs("alt", 4, 1, 2))],
    [90, rsiSeries(patternDiffs("alt", 9, 1, 2))],
    [100, rsiSeries([1])],
  ];
  for (const [rsi, closes] of series) {
    for (const threshold of [0, Math.max(0, rsi - 1), rsi, Math.min(100, rsi + 1), 100]) {
      const signals = taExhaustionSignals(closes, threshold);
      if (signals === null) throw new Error(`ta_rsi_trips series rsi=${rsi} produced no signals`);
      if (!Number.isInteger(signals.rsi2) || signals.rsi2 !== rsi) {
        throw new Error(
          `ta_rsi_trips series drifted: expected integer ${rsi}, got ${signals.rsi2}`,
        );
      }
      const expected = signals.rsiOverbought;
      if (expected !== threshold < rsi) {
        throw new Error(`ta_rsi_trips TS drift at rsi=${rsi} threshold=${threshold}`);
      }
      taRsiTrips.push({
        name: `rsi${rsi}-threshold${threshold}`,
        closes,
        rsi,
        threshold,
        expected_trips: expected,
      });
    }
  }
}

function voteExpect(
  enabled: boolean,
  holdOk: boolean,
  confluent: boolean,
  pnlOk: boolean,
): boolean {
  const decision = maybeTaExhaustionExit({
    poolAddress: POOL,
    positionId: "exit-ta-pos",
    closes: confluent ? TA_TRIGGER_CLOSES : TA_FLAT_CLOSES,
    ageMs: holdOk ? 1_000 : 500,
    netPnlUsd: pnlOk ? 1 : -1,
    policy: {
      ...TA_EXHAUSTION_DEFAULT_POLICY,
      enabled,
      minHoldMs: 1_000,
      minNetUsd: 0,
    },
  });
  return decision !== null;
}

function buildTaVote(): void {
  for (const enabled of [false, true]) {
    for (const holdOk of [false, true]) {
      for (const confluent of [false, true]) {
        for (const pnlOk of [false, true]) {
          const expected = voteExpect(enabled, holdOk, confluent, pnlOk);
          const rational = enabled && holdOk && confluent && pnlOk;
          if (expected !== rational) {
            throw new Error(
              `maybeTaExhaustionExit drifted for vote flags ${JSON.stringify({ enabled, holdOk, confluent, pnlOk })}`,
            );
          }
          taVote.push({
            name: `en${String(enabled)}-hold${String(holdOk)}-confluent${String(confluent)}-pnl${String(pnlOk)}`,
            enabled,
            hold_ok: holdOk,
            confluent,
            pnl_ok: pnlOk,
            expected_vote: expected,
          });
        }
      }
    }
  }
}

// ─── ta_maturity_* ───────────────────────────────────────────────────────────

function tsMaturityDynamicHours(
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
): number {
  const ms = resolveExitMaturityMs({
    ageMs: ageH * H,
    accruedFeesUsd: accruedC / 100,
    roundTripCostUsd: roundtripC / 100,
    fallbackMs: fallbackH * H,
  });
  if (ms % H !== 0) {
    throw new Error(`maturity vector not hour-exact: ${ms}ms`);
  }
  return ms / H;
}

function tsMaturityFloorHours(
  enabled: boolean,
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
  staticH: number,
): number {
  const ms = resolveTaMaturityFloorMs({
    enabled,
    ageMs: ageH * H,
    accruedFeesUsd: accruedC / 100,
    roundTripCostUsd: roundtripC / 100,
    fallbackMs: fallbackH * H,
    staticMinHoldMs: staticH * H,
  });
  if (ms % H !== 0) {
    throw new Error(`maturity floor vector not hour-exact: ${ms}ms`);
  }
  return ms / H;
}

function leanRoundDiv(num: number, den: number): number {
  if (den === 0) return 0;
  return Math.floor((num + Math.floor(den / 2)) / den);
}

function addMaturityRt(
  name: string,
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
): void {
  const acc = safeInt(accruedC, `${name}.accrued_c`);
  const rt = safeInt(roundtripC, `${name}.roundtrip_c`);
  const age = safeInt(ageH, `${name}.age_h`);
  const fb = safeInt(fallbackH, `${name}.fallback_h`);
  if (acc <= 0 || age <= 0) throw new Error(`maturity_rt ${name} requires accrued>0 and age>0`);
  const expected = tsMaturityDynamicHours(acc, rt, age, fb);
  const kernel = rt === 0 ? fb : leanRoundDiv(rt * age, acc);
  if (expected !== kernel) {
    throw new Error(`maturity_rt TS drift for ${name}: ${expected} vs ${kernel}`);
  }
  taMaturityRt.push({
    name,
    accrued_c: acc,
    roundtrip_c: rt,
    age_h: age,
    fallback_h: fb,
    expected_h: expected,
  });
}

function addMaturityDynamic(
  name: string,
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
): void {
  const acc = safeInt(accruedC, `${name}.accrued_c`);
  const rt = safeInt(roundtripC, `${name}.roundtrip_c`);
  const age = safeInt(ageH, `${name}.age_h`);
  const fb = safeInt(fallbackH, `${name}.fallback_h`);
  if (acc <= 0) throw new Error(`maturity_dynamic ${name} requires accrued>0`);
  const expected = tsMaturityDynamicHours(acc, rt, age, fb);
  const kernel = age === 0 ? fb : rt === 0 ? fb : leanRoundDiv(rt * age, acc);
  if (expected !== kernel) {
    throw new Error(`maturity_dynamic TS drift for ${name}: ${expected} vs ${kernel}`);
  }
  taMaturityDynamic.push({
    name,
    accrued_c: acc,
    roundtrip_c: rt,
    age_h: age,
    fallback_h: fb,
    expected_h: expected,
  });
}

function addMaturityGe(
  name: string,
  covered: boolean,
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
  staticH: number,
): void {
  const acc = safeInt(accruedC, `${name}.accrued_c`);
  const rt = safeInt(roundtripC, `${name}.roundtrip_c`);
  const age = safeInt(ageH, `${name}.age_h`);
  const fb = safeInt(fallbackH, `${name}.fallback_h`);
  const st = safeInt(staticH, `${name}.static_h`);
  if (covered !== rt <= acc) {
    throw new Error(`maturity_ge ${name} covered flag must match roundtrip<=accrued`);
  }
  const expected = tsMaturityFloorHours(true, acc, rt, age, fb, st);
  const dynamicH = age === 0 ? fb : rt === 0 ? fb : leanRoundDiv(rt * age, acc);
  const kernel = covered ? Math.max(st, dynamicH) : Math.max(st, fb);
  if (expected !== kernel) {
    throw new Error(`maturity_ge TS drift for ${name}: ${expected} vs ${kernel}`);
  }
  taMaturityGe.push({
    name,
    covered,
    accrued_c: acc,
    roundtrip_c: rt,
    age_h: age,
    fallback_h: fb,
    static_h: st,
    expected_h: expected,
  });
}

function addMaturityH(
  name: string,
  floorOn: boolean,
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
  staticH: number,
): void {
  const acc = safeInt(accruedC, `${name}.accrued_c`);
  const rt = safeInt(roundtripC, `${name}.roundtrip_c`);
  const age = safeInt(ageH, `${name}.age_h`);
  const fb = safeInt(fallbackH, `${name}.fallback_h`);
  const st = safeInt(staticH, `${name}.static_h`);
  const expected = tsMaturityFloorHours(floorOn, acc, rt, age, fb, st);
  const covered = rt <= acc;
  const dynamicH = age === 0 ? fb : rt === 0 ? fb : leanRoundDiv(rt * age, acc);
  const kernel = !floorOn ? st : covered ? Math.max(st, dynamicH) : Math.max(st, fb);
  if (expected !== kernel) {
    throw new Error(`maturity_h TS drift for ${name}: ${expected} vs ${kernel}`);
  }
  taMaturityH.push({
    name,
    floor_on: floorOn,
    accrued_c: acc,
    roundtrip_c: rt,
    age_h: age,
    fallback_h: fb,
    static_h: st,
    expected_h: expected,
  });
}

function buildTaMaturityLaws(): void {
  // Lean `ta_maturity_*` concrete law vectors (hour-exact grid; the sub-hour
  // rounding-to-zero law is pinned in kernel_tests because TS returns ms).
  addMaturityH("lean-floor-off-static", false, 9_999, 10, 100, 12, 2);
  addMaturityH("lean-cliff-guard", true, 1, 500, 1, 12, 0);
  addMaturityH("lean-breakeven-at-cover", true, 100, 100, 6, 12, 0);
  addMaturityH("lean-breakeven-halves", true, 200, 100, 6, 12, 0);
  addMaturityH("lean-zero-age-fallback", true, 100, 100, 0, 12, 0);
  addMaturityH("lean-zero-roundtrip-fallback", true, 100, 0, 6, 12, 0);
  addMaturityH("lean-static-dominates", true, 200, 100, 6, 12, 24);
  addMaturityH("lean-uncovered-static-wins", true, 1, 500, 1, 12, 24);
  addMaturityH("lean-subcent-rounds-to-fallback", true, 0, 0, 6, 12, 0);

  const dynVectors: ReadonlyArray<readonly [number, number, number, number]> = [
    [200, 100, 6, 12],
    [100, 100, 6, 12],
    [100, 100, 0, 12],
    [100, 0, 6, 12],
    [1, 500, 1, 12],
    [50, 25, 4, 24],
    [300, 100, 9, 12],
  ];
  for (const [acc, rt, age, fb] of dynVectors) {
    addMaturityDynamic(`lean-acc${acc}-rt${rt}-age${age}-fb${fb}`, acc, rt, age, fb);
    if (age > 0) addMaturityRt(`lean-acc${acc}-rt${rt}-age${age}-fb${fb}`, acc, rt, age, fb);
  }
}

function buildTaMaturitySweeps(): void {
  // Exact-hour sweeps: accrued divides roundtrip*age, including zero/fallback.
  const accs = [1, 2, 4, 5, 10, 20, 25, 50, 100, 200];
  const rts = [0, 1, 2, 5, 10, 25, 50, 100, 200];
  const ages = [0, 1, 2, 3, 4, 6, 12, 24];
  const fallbacks = [0, 6, 12, 24];
  for (const acc of accs) {
    for (const rt of rts) {
      for (const age of ages) {
        const fallback = fallbacks[(acc + rt + age) % fallbacks.length] ?? 12;
        const exact = age === 0 || rt === 0 || (rt * age) % acc === 0;
        if (!exact) continue;
        const staticH = Math.floor(fallback / 2);
        addMaturityH(
          `boundary-acc${acc}-rt${rt}-age${age}-fb${fallback}`,
          true,
          acc,
          rt,
          age,
          fallback,
          staticH,
        );
        addMaturityGe(
          `boundary-${rt <= acc ? "covered" : "uncovered"}-acc${acc}-rt${rt}-age${age}`,
          rt <= acc,
          acc,
          rt,
          age,
          fallback,
          fallback,
        );
      }
    }
  }
}

function buildTaMaturitySeeded(): void {
  const rand = seeded(0x7a7a);
  for (let i = 0; i < 60; i += 1) {
    const acc = Math.floor(rand() * 2_000) + 1;
    const rt = Math.floor(rand() * 2_000);
    const age = Math.floor(rand() * 48);
    const fallback = Math.floor(rand() * 48);
    const staticH = Math.floor(rand() * 24);
    // Only include hour-exact products for the dynamic/covered paths; the
    // uncovered cliff path accepts any grid values.
    const exact = age === 0 || rt === 0 || (rt * age) % acc === 0;
    if (!exact) {
      addMaturityH(`seeded-uncovered-${i}`, true, acc, 5_000 + rt, age + 1, fallback, staticH);
    } else {
      addMaturityDynamic(`seeded-${i}`, acc, rt, age, fallback);
      addMaturityH(`seeded-${i}`, rand() < 0.5, acc, rt, age, fallback, staticH);
    }
  }
}

function buildTaMaturity(): void {
  buildTaMaturityLaws();
  buildTaMaturitySweeps();
  buildTaMaturitySeeded();
}

// ─── ta_signed_loss_c / ta_pnl_gate_min ──────────────────────────────────────

function addTaSignedLoss(name: string, netNeg: boolean, netMagC: number): void {
  const mag = safeInt(netMagC, `${name}.net_mag_c`);
  const netUsd = netNeg ? -(mag / 100) : mag / 100;
  const tsLoss = Math.max(0, -Math.round(netUsd * 100));
  const rational = netNeg && 0 < mag ? mag : 0;
  if (tsLoss !== rational) throw new Error(`ta_signed_loss TS projection drifted for ${name}`);
  taSignedLoss.push({
    name,
    net_neg: netNeg,
    net_mag_c: mag,
    expected_loss_c: tsLoss,
  });
}

function addTaPnlGateMin(
  name: string,
  known: boolean,
  netNeg: boolean,
  netMagC: number,
  minBufferC: number,
): void {
  const mag = safeInt(netMagC, `${name}.net_mag_c`);
  const buf = safeInt(minBufferC, `${name}.min_buffer_c`);
  const netUsd = known ? (netNeg && mag > 0 ? -(mag / 100) : mag / 100) : Number.NaN;
  const ts = taExhaustionPnlGateSatisfied(netUsd, buf / 100);
  const rational = known && !(netNeg && mag > 0) && buf <= mag;
  if (ts !== rational) {
    throw new Error(`ta_pnl_gate_min TS projection drifted for ${name}: ${ts} vs ${rational}`);
  }
  taPnlGateMin.push({
    name,
    known,
    net_neg: netNeg,
    net_mag_c: mag,
    min_buffer_c: buf,
    expected_pass: ts,
  });
}

function buildTaSignedLossAndGateMin(): void {
  for (const neg of [false, true]) {
    for (const mag of [0, 1, 50, 100, 12_345]) {
      addTaSignedLoss(`neg${String(neg)}-mag${mag}`, neg, mag);
    }
  }
  const nets: ReadonlyArray<readonly [boolean, boolean, number]> = [
    [false, false, 0],
    [true, false, 0],
    [true, true, 0],
    [true, true, 1],
    [true, true, 100],
    [true, true, 500],
    [true, false, 49],
    [true, false, 50],
    [true, false, 125],
    [true, false, 500],
  ];
  for (const [known, neg, mag] of nets) {
    for (const bufferC of [0, 25, 50, 100, 250, 500, 1_000]) {
      addTaPnlGateMin(
        `known${String(known)}-neg${String(neg)}-mag${mag}-buf${bufferC}`,
        known,
        neg,
        mag,
        bufferC,
      );
    }
  }
}

buildExitOrder();
buildCapitalExit();
buildLossMagnitude();
buildDustExit();
buildTaExhausted();
buildTaEnterBlocked();
buildTaAccounting();
buildTaKnown();
buildTaLabel();
buildTaGates();
buildTaHoldOk();
buildTaRsiTrips();
buildTaVote();
buildTaMaturity();
buildTaSignedLossAndGateMin();

/** Drops rows whose behavior signature (or exact row, minus name) repeats. */
function dedupeRows<T extends { readonly name: string }>(
  rows: readonly T[],
  signature: (row: T) => string = (row) => {
    const { name: _name, ...rest } = row;
    return JSON.stringify(rest);
  },
): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const exit_orderRows = dedupeRows(exitOrder);
const capital_exitRows = dedupeRows(capitalExit, (r) =>
  JSON.stringify([r.danger, r.expected_exit]),
);
const loss_magnitudeRows = dedupeRows(lossMagnitude);
const dust_exitRows = dedupeRows(dustExit);
const ta_exhaustedRows = dedupeRows(taExhaustedRows);
const ta_enter_blockedRows = dedupeRows(taEnterBlockedRows);
const ta_incomeRows = dedupeRows(taIncome);
const ta_outgoRows = dedupeRows(taOutgo);
const ta_pnlRows = dedupeRows(taPnl);
const ta_knownRows = dedupeRows(taKnown);
const ta_labelRows = dedupeRows(taLabel);
const ta_nonnegativeRows = dedupeRows(taNonnegative);
const ta_pnl_gateRows = dedupeRows(taPnlGate);
const ta_hold_okRows = dedupeRows(taHoldOk);
const ta_rsi_tripsRows = dedupeRows(taRsiTrips);
const ta_voteRows = dedupeRows(taVote);
const ta_maturity_rtRows = dedupeRows(taMaturityRt);
const ta_maturity_dynamicRows = dedupeRows(taMaturityDynamic);
const ta_maturity_geRows = dedupeRows(taMaturityGe, (r) =>
  r.covered
    ? JSON.stringify([
        true,
        r.accrued_c,
        r.roundtrip_c,
        r.age_h,
        r.fallback_h,
        r.static_h,
        r.expected_h,
      ])
    : JSON.stringify([false, r.static_h, r.fallback_h, r.expected_h]),
);
const ta_maturity_hRows = dedupeRows(taMaturityH, (r) => {
  const covered = r.roundtrip_c <= r.accrued_c;
  if (!r.floor_on) return JSON.stringify([false, r.static_h, r.expected_h]);
  if (!covered) return JSON.stringify([true, "uncovered", r.static_h, r.fallback_h, r.expected_h]);
  return JSON.stringify([
    true,
    "covered",
    r.accrued_c,
    r.roundtrip_c,
    r.age_h,
    r.fallback_h,
    r.static_h,
    r.expected_h,
  ]);
});
const ta_signed_lossRows = dedupeRows(taSignedLoss);
const ta_pnl_gate_minRows = dedupeRows(taPnlGateMin);

const fixture = {
  exit_order: exit_orderRows,
  capital_exit: capital_exitRows,
  loss_magnitude: loss_magnitudeRows,
  dust_exit: dust_exitRows,
  ta_exhausted: ta_exhaustedRows,
  ta_enter_blocked: ta_enter_blockedRows,
  ta_income: ta_incomeRows,
  ta_outgo: ta_outgoRows,
  ta_pnl: ta_pnlRows,
  ta_known: ta_knownRows,
  ta_label: ta_labelRows,
  ta_nonnegative: ta_nonnegativeRows,
  ta_pnl_gate: ta_pnl_gateRows,
  ta_hold_ok: ta_hold_okRows,
  ta_rsi_trips: ta_rsi_tripsRows,
  ta_vote: ta_voteRows,
  ta_maturity_rt: ta_maturity_rtRows,
  ta_maturity_dynamic: ta_maturity_dynamicRows,
  ta_maturity_ge: ta_maturity_geRows,
  ta_maturity_h: ta_maturity_hRows,
  ta_signed_loss: ta_signed_lossRows,
  ta_pnl_gate_min: ta_pnl_gate_minRows,
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
const total =
  exit_orderRows.length +
  capital_exitRows.length +
  loss_magnitudeRows.length +
  dust_exitRows.length +
  ta_exhaustedRows.length +
  ta_enter_blockedRows.length +
  ta_incomeRows.length +
  ta_outgoRows.length +
  ta_pnlRows.length +
  ta_knownRows.length +
  ta_labelRows.length +
  ta_nonnegativeRows.length +
  ta_pnl_gateRows.length +
  ta_hold_okRows.length +
  ta_rsi_tripsRows.length +
  ta_voteRows.length +
  ta_maturity_rtRows.length +
  ta_maturity_dynamicRows.length +
  ta_maturity_geRows.length +
  ta_maturity_hRows.length +
  ta_signed_lossRows.length +
  ta_pnl_gate_minRows.length;
process.stdout.write(
  `exit-ta-guards fixture: ${total} rows (exit-order=${exit_orderRows.length}, capital=${capital_exitRows.length}, loss-mag=${loss_magnitudeRows.length}, dust=${dust_exitRows.length}, ta-exhausted=${ta_exhaustedRows.length}, ta-enter=${ta_enter_blockedRows.length}, ta-income=${ta_incomeRows.length}, ta-outgo=${ta_outgoRows.length}, ta-pnl=${ta_pnlRows.length}, ta-known=${ta_knownRows.length}, ta-label=${ta_labelRows.length}, ta-nonneg=${ta_nonnegativeRows.length}, ta-pnl-gate=${ta_pnl_gateRows.length}, ta-hold=${ta_hold_okRows.length}, ta-rsi=${ta_rsi_tripsRows.length}, ta-vote=${ta_voteRows.length}, ta-mat-rt=${ta_maturity_rtRows.length}, ta-mat-dyn=${ta_maturity_dynamicRows.length}, ta-mat-ge=${ta_maturity_geRows.length}, ta-mat-h=${ta_maturity_hRows.length}, ta-signed-loss=${ta_signed_lossRows.length}, ta-pnl-gate-min=${ta_pnl_gate_minRows.length})\n`,
);
