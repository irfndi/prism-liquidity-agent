// Generates the Blood parity fixture table for the quantized decision guards
// (`native/blood/decide_guard_kernels.blood`).
//
// Oracle: the frozen synchronous replay guards in
// `ops/backtest/replay/decide-guards.ts` (extracted verbatim from the shared
// quantized gates in `engine/cycle/decide-pool.ts` and the offline replay core).
// Regenerate with: bun run scripts/blood/gen-decide-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  exitLadderWinnerFrozen,
  holdBiasInRangeNonUnderwaterFrozen,
  hotWindowExitCodeFrozen,
  ilDominanceFiresFrozen,
  lossCapBreachedFrozen,
  nextTrailingBreachCountFrozen,
  preCandidateRejectCodeFrozen,
  trailingConfirmFiresFrozen,
  yieldRegressionDecisionFrozen,
  type HotWindowExitInput,
} from "../../ops/backtest/replay/decide-guards.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/decide-guard-cases.json",
);

interface HoldBiasCase {
  name: string;
  enabled: boolean;
  out_of_range: boolean;
  known: boolean;
  current_micro: number;
  deposited_micro: number;
  expected_suppressed: boolean;
}

function holdBiasCases(): HoldBiasCase[] {
  const base = {
    name: "",
    enabled: true,
    out_of_range: false,
    known: true,
    current_micro: 1_000_000_000,
    deposited_micro: 1_000_000_000,
  };
  const rows: Array<Omit<HoldBiasCase, "expected_suppressed">> = [
    { ...base, name: "in-range-at-deposit" },
    { ...base, name: "exact-90pct", current_micro: 900_000_000 },
    { ...base, name: "below-90pct-by-1micro", current_micro: 899_999_999 },
    { ...base, name: "above-deposit", current_micro: 1_100_000_000 },
    { ...base, name: "out-of-range", out_of_range: true },
    { ...base, name: "disabled", enabled: false },
    { ...base, name: "unknown-values", known: false },
    { ...base, name: "zero-deposit", deposited_micro: 0 },
    { ...base, name: "negative-current", current_micro: -1, deposited_micro: 100 },
    { ...base, name: "both-negative", current_micro: -90, deposited_micro: -100 },
  ];
  return rows.map((c) => ({
    ...c,
    expected_suppressed: holdBiasInRangeNonUnderwaterFrozen({
      enabled: c.enabled,
      outOfRange: c.out_of_range,
      known: c.known,
      currentMicro: BigInt(c.current_micro),
      depositedMicro: BigInt(c.deposited_micro),
    }),
  }));
}

interface YieldRegressionCase {
  name: string;
  mature: boolean;
  is_launch: boolean;
  datapi: boolean;
  current_apr_bps: number;
  entry_apr_bps: number;
  regression_ppm: number;
  hold_bias_enabled: boolean;
  out_of_range: boolean;
  hold_bias_known: boolean;
  current_micro: number;
  deposited_micro: number;
  expected_fires: boolean;
  expected_suppressed: boolean;
}

function yieldRegressionCases(): YieldRegressionCase[] {
  const base = {
    name: "",
    mature: true,
    is_launch: false,
    datapi: true,
    current_apr_bps: 18_300,
    entry_apr_bps: 50_000,
    regression_ppm: 500_000,
    hold_bias_enabled: true,
    out_of_range: false,
    hold_bias_known: true,
    current_micro: 990_000_000,
    deposited_micro: 1_000_000_000,
  };
  const rows: Array<Omit<YieldRegressionCase, "expected_fires" | "expected_suppressed">> = [
    { ...base, name: "fires-in-range-underwater" },
    { ...base, name: "hold-bias-suppresses", current_micro: 1_000_000_000 },
    { ...base, name: "suppressed-exact-90pct", current_micro: 900_000_000 },
    { ...base, name: "under-90pct-fires", current_micro: 899_999_999 },
    { ...base, name: "out-of-range-fires", out_of_range: true, current_micro: 1_000_000_000 },
    {
      ...base,
      name: "hold-bias-disabled-fires",
      hold_bias_enabled: false,
      current_micro: 1_100_000_000,
    },
    { ...base, name: "at-threshold-holds", current_apr_bps: 25_000 },
    { ...base, name: "above-threshold-holds", current_apr_bps: 26_000 },
    {
      ...base,
      name: "just-below-threshold-fires",
      current_apr_bps: 24_999,
      hold_bias_enabled: false,
    },
    { ...base, name: "immature-holds", mature: false },
    { ...base, name: "launch-holds", is_launch: true },
    { ...base, name: "non-datapi-holds", datapi: false },
    { ...base, name: "zero-entry-apr-holds", entry_apr_bps: 0 },
    { ...base, name: "zero-current-apr-holds", current_apr_bps: 0 },
    { ...base, name: "negative-current-apr-holds", current_apr_bps: -1 },
    { ...base, name: "zero-regression-pct-holds", regression_ppm: 0 },
    {
      ...base,
      name: "hold-bias-unknown-fires",
      hold_bias_known: false,
      current_micro: 1_000_000_000,
    },
  ];
  return rows.map((c) => {
    const decision = yieldRegressionDecisionFrozen({
      mature: c.mature,
      isLaunch: c.is_launch,
      datapi: c.datapi,
      currentAprBps: c.current_apr_bps,
      entryAprBps: c.entry_apr_bps,
      regressionPpm: c.regression_ppm,
      holdBias: {
        enabled: c.hold_bias_enabled,
        outOfRange: c.out_of_range,
        known: c.hold_bias_known,
        currentMicro: BigInt(c.current_micro),
        depositedMicro: BigInt(c.deposited_micro),
      },
    });
    return {
      ...c,
      expected_fires: decision.fires,
      expected_suppressed: decision.suppressedByHoldBias,
    };
  });
}

interface TrailingBreachNextCase {
  name: string;
  is_launch: boolean;
  breached: boolean;
  previous: number;
  expected_next: number;
}

function trailingBreachNextCases(): TrailingBreachNextCase[] {
  const rows = [
    { name: "breach-from-zero", is_launch: false, breached: true, previous: 0 },
    { name: "breach-increments", is_launch: false, breached: true, previous: 1 },
    { name: "recovery-resets", is_launch: false, breached: false, previous: 3 },
    { name: "launch-passthrough", is_launch: true, breached: true, previous: 4 },
    { name: "launch-recovery-passthrough", is_launch: true, breached: false, previous: 2 },
  ];
  return rows.map((c) => ({
    ...c,
    expected_next: nextTrailingBreachCountFrozen(c.is_launch, c.breached, c.previous),
  }));
}

interface TrailingConfirmFiresCase {
  name: string;
  is_launch: boolean;
  breached: boolean;
  breach_count: number;
  required_cycles: number;
  expected_fires: boolean;
}

function trailingConfirmFiresCases(): TrailingConfirmFiresCase[] {
  const rows = [
    { name: "confirmed", is_launch: false, breached: true, breach_count: 2, required_cycles: 2 },
    {
      name: "short-of-required",
      is_launch: false,
      breached: true,
      breach_count: 1,
      required_cycles: 2,
    },
    { name: "no-breach", is_launch: false, breached: false, breach_count: 5, required_cycles: 2 },
    { name: "launch-exempt", is_launch: true, breached: true, breach_count: 9, required_cycles: 1 },
    { name: "required-one", is_launch: false, breached: true, breach_count: 1, required_cycles: 1 },
    {
      name: "over-required",
      is_launch: false,
      breached: true,
      breach_count: 4,
      required_cycles: 2,
    },
  ];
  return rows.map((c) => ({
    ...c,
    expected_fires: trailingConfirmFiresFrozen(
      c.is_launch,
      c.breached,
      c.breach_count,
      c.required_cycles,
    ),
  }));
}

interface HotWindowCase {
  name: string;
  mode_hot: boolean;
  halted: boolean;
  out_of_range: boolean;
  age_known: boolean;
  age_ms: number;
  hold_max_known: boolean;
  hold_max_ms: number;
  expected_code: number;
}

function hotWindowCases(): HotWindowCase[] {
  const base = {
    name: "",
    mode_hot: true,
    halted: false,
    out_of_range: false,
    age_known: true,
    age_ms: 1_000,
    hold_max_known: true,
    hold_max_ms: 60_000,
  };
  const rows: Array<Omit<HotWindowCase, "expected_code">> = [
    { ...base, name: "within-hold" },
    { ...base, name: "at-hold-max", age_ms: 60_000 },
    { ...base, name: "over-hold-max", age_ms: 60_001 },
    { ...base, name: "halted-wins", halted: true, out_of_range: true, age_ms: 90_000 },
    { ...base, name: "out-of-range-wins", out_of_range: true, age_ms: 90_000 },
    { ...base, name: "age-unknown-timebox", age_known: false, hold_max_known: false },
    { ...base, name: "hold-max-unknown-holds", hold_max_known: false, age_ms: 999_999 },
    { ...base, name: "not-hot-mode", mode_hot: false, halted: true },
  ];
  return rows.map((c) => {
    const input: HotWindowExitInput = {
      modeHot: c.mode_hot,
      halted: c.halted,
      outOfRange: c.out_of_range,
      ageKnown: c.age_known,
      ageMs: c.age_ms,
      holdMaxKnown: c.hold_max_known,
      holdMaxMs: c.hold_max_ms,
    };
    return { ...c, expected_code: hotWindowExitCodeFrozen(input) };
  });
}

interface LossCapCase {
  name: string;
  valid: boolean;
  deposited_micro: number;
  current_micro: number;
  fees_micro: number;
  rewards_micro: number;
  floor_bps: number;
  expected_breached: boolean;
}

function lossCapCases(): LossCapCase[] {
  const base = {
    name: "",
    valid: true,
    deposited_micro: 1_000_000_000,
    current_micro: 650_000_000,
    fees_micro: 0,
    rewards_micro: 0,
    floor_bps: 3_500,
  };
  const rows: Array<Omit<LossCapCase, "expected_breached">> = [
    { ...base, name: "exact-floor-breaches" },
    { ...base, name: "one-micro-better-holds", current_micro: 650_000_001 },
    { ...base, name: "worse-breaches", current_micro: 649_999_999 },
    { ...base, name: "fees-reduce-loss-holds", fees_micro: 1_000_000 },
    { ...base, name: "rewards-reduce-loss-holds", rewards_micro: 1_000_000 },
    { ...base, name: "profit-holds", current_micro: 1_100_000_000 },
    { ...base, name: "zero-floor-disabled", floor_bps: 0, current_micro: 100_000_000 },
    { ...base, name: "floor-clamped-100pct", floor_bps: 20_000, current_micro: 0 },
    { ...base, name: "invalid-row-holds", valid: false, current_micro: 0 },
    { ...base, name: "negative-current-breaches", current_micro: -1 },
    { ...base, name: "low-floor-10pct-holds", floor_bps: 1_000, current_micro: 900_000_001 },
    { ...base, name: "low-floor-10pct-breaches", floor_bps: 1_000, current_micro: 900_000_000 },
  ];
  return rows.map((c) => ({
    ...c,
    expected_breached: lossCapBreachedFrozen({
      valid: c.valid,
      depositedMicro: BigInt(c.deposited_micro),
      currentMicro: BigInt(c.current_micro),
      feesMicro: BigInt(c.fees_micro),
      rewardsMicro: BigInt(c.rewards_micro),
      floorBps: c.floor_bps,
    }),
  }));
}

interface IlDominanceCase {
  name: string;
  enabled: boolean;
  out_of_range: boolean;
  known: boolean;
  hodl_micro: number;
  current_micro: number;
  fees_micro: number;
  factor_ppm: number;
  min_micro: number;
  expected_fires: boolean;
}

function ilDominanceCases(): IlDominanceCase[] {
  const base = {
    name: "",
    enabled: true,
    out_of_range: true,
    known: true,
    hodl_micro: 1_000_000_000,
    current_micro: 850_000_000,
    fees_micro: 50_000_000,
    factor_ppm: 2_000_000,
    min_micro: 5_000_000,
  };
  const rows: Array<Omit<IlDominanceCase, "expected_fires">> = [
    { ...base, name: "il-exceeds-factor" },
    { ...base, name: "il-equals-factor-holds", fees_micro: 75_000_000 },
    { ...base, name: "il-above-factor-by-1micro-fires", fees_micro: 74_999_999 },
    {
      ...base,
      name: "at-min-holds",
      hodl_micro: 5_000_001_000,
      current_micro: 4_995_000_000,
      fees_micro: 0,
      min_micro: 5_000_000,
    },
    {
      ...base,
      name: "above-min-fires",
      hodl_micro: 5_000_002_000,
      current_micro: 4_995_000_000,
      fees_micro: 0,
      min_micro: 5_000_000,
    },
    { ...base, name: "not-out-of-range", out_of_range: false },
    { ...base, name: "disabled", enabled: false },
    { ...base, name: "unknown", known: false },
    { ...base, name: "il-zero-holds", current_micro: 1_000_000_000, fees_micro: 0 },
    { ...base, name: "il-negative-holds", current_micro: 1_100_000_000, fees_micro: 0 },
    { ...base, name: "zero-fees-fires", fees_micro: 0 },
    { ...base, name: "negative-fees-fires", fees_micro: -1 },
  ];
  return rows.map((c) => ({
    ...c,
    expected_fires: ilDominanceFiresFrozen({
      enabled: c.enabled,
      outOfRange: c.out_of_range,
      known: c.known,
      hodlMicro: BigInt(c.hodl_micro),
      currentMicro: BigInt(c.current_micro),
      feesMicro: BigInt(c.fees_micro),
      factorPpm: c.factor_ppm,
      minMicro: BigInt(c.min_micro),
    }),
  }));
}

interface ExitLadderCase {
  name: string;
  loss_cap: boolean;
  ta: boolean;
  il_dominance: boolean;
  yield_regression: boolean;
  fee_decay: boolean;
  fee_il: boolean;
  volume_auth: boolean;
  trailing: boolean;
  expected_code: number;
  expected_confidence_ppm: number;
}

function exitLadderCases(): ExitLadderCase[] {
  const base = {
    name: "",
    loss_cap: false,
    ta: false,
    il_dominance: false,
    yield_regression: false,
    fee_decay: false,
    fee_il: false,
    volume_auth: false,
    trailing: false,
  };
  const rows: Array<Omit<ExitLadderCase, "expected_code" | "expected_confidence_ppm">> = [
    { ...base, name: "none" },
    { ...base, name: "loss-cap-wins", loss_cap: true, trailing: true },
    { ...base, name: "ta-wins-over-yield", ta: true, yield_regression: true },
    { ...base, name: "il-dominance", il_dominance: true, fee_decay: true },
    { ...base, name: "yield-regression", yield_regression: true, fee_il: true },
    { ...base, name: "fee-decay", fee_decay: true, fee_il: true },
    { ...base, name: "fee-il", fee_il: true, volume_auth: true },
    { ...base, name: "volume-auth", volume_auth: true, trailing: true },
    { ...base, name: "trailing", trailing: true },
  ];
  return rows.map((c) => {
    const winner = exitLadderWinnerFrozen({
      lossCap: c.loss_cap,
      ta: c.ta,
      ilDominance: c.il_dominance,
      yieldRegression: c.yield_regression,
      feeDecay: c.fee_decay,
      feeIl: c.fee_il,
      volumeAuth: c.volume_auth,
      trailing: c.trailing,
    });
    return { ...c, expected_code: winner.code, expected_confidence_ppm: winner.confidencePpm };
  });
}

interface PreCandidateRejectCase {
  name: string;
  ta_blocked: boolean;
  drift_rejected: boolean;
  fee_il_floor_rejected: boolean;
  expected_code: number;
}

function preCandidateRejectCases(): PreCandidateRejectCase[] {
  const rows = [
    { name: "none", ta_blocked: false, drift_rejected: false, fee_il_floor_rejected: false },
    { name: "ta", ta_blocked: true, drift_rejected: true, fee_il_floor_rejected: true },
    { name: "drift", ta_blocked: false, drift_rejected: true, fee_il_floor_rejected: true },
    { name: "fee-il", ta_blocked: false, drift_rejected: false, fee_il_floor_rejected: true },
  ];
  return rows.map((c) => ({
    ...c,
    expected_code: preCandidateRejectCodeFrozen(
      c.ta_blocked,
      c.drift_rejected,
      c.fee_il_floor_rejected,
    ),
  }));
}

const fixture = {
  hold_bias: holdBiasCases(),
  yield_regression: yieldRegressionCases(),
  trailing_breach_next: trailingBreachNextCases(),
  trailing_confirm_fires: trailingConfirmFiresCases(),
  hot_window: hotWindowCases(),
  loss_cap: lossCapCases(),
  il_dominance: ilDominanceCases(),
  exit_ladder: exitLadderCases(),
  pre_candidate_reject: preCandidateRejectCases(),
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
process.stdout.write(`wrote ${FIXTURE_PATH}\n`);
