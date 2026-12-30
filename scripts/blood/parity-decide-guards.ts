// Parity family: quantized decision-core guards (`decide-guards`).
//
// Frozen oracle: `ops/backtest/replay/decide-guards.ts` and the committed
// fixture table `native/blood/fixtures/decide-guard-cases.json`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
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
} from "../../ops/backtest/replay/decide-guards.js";

const i = z.number().int();
const u = z.number().int().nonnegative();

const holdBiasCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  out_of_range: z.boolean(),
  known: z.boolean(),
  current_micro: i,
  deposited_micro: i,
  expected_suppressed: z.boolean(),
});

const yieldRegressionCase = z.object({
  name: z.string(),
  mature: z.boolean(),
  is_launch: z.boolean(),
  datapi: z.boolean(),
  current_apr_bps: i,
  entry_apr_bps: i,
  regression_ppm: i,
  hold_bias_enabled: z.boolean(),
  out_of_range: z.boolean(),
  hold_bias_known: z.boolean(),
  current_micro: i,
  deposited_micro: i,
  expected_fires: z.boolean(),
  expected_suppressed: z.boolean(),
});

const trailingBreachNextCase = z.object({
  name: z.string(),
  is_launch: z.boolean(),
  breached: z.boolean(),
  previous: u,
  expected_next: u,
});

const trailingConfirmFiresCase = z.object({
  name: z.string(),
  is_launch: z.boolean(),
  breached: z.boolean(),
  breach_count: u,
  required_cycles: u,
  expected_fires: z.boolean(),
});

const hotWindowCase = z.object({
  name: z.string(),
  mode_hot: z.boolean(),
  halted: z.boolean(),
  out_of_range: z.boolean(),
  age_known: z.boolean(),
  age_ms: u,
  hold_max_known: z.boolean(),
  hold_max_ms: u,
  expected_code: u,
});

const lossCapCase = z.object({
  name: z.string(),
  valid: z.boolean(),
  deposited_micro: u,
  current_micro: i,
  fees_micro: u,
  rewards_micro: u,
  floor_bps: u,
  expected_breached: z.boolean(),
});

const ilDominanceCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  out_of_range: z.boolean(),
  known: z.boolean(),
  hodl_micro: i,
  current_micro: i,
  fees_micro: i,
  factor_ppm: u,
  min_micro: u,
  expected_fires: z.boolean(),
});

const exitLadderCase = z.object({
  name: z.string(),
  loss_cap: z.boolean(),
  ta: z.boolean(),
  il_dominance: z.boolean(),
  yield_regression: z.boolean(),
  fee_decay: z.boolean(),
  fee_il: z.boolean(),
  volume_auth: z.boolean(),
  trailing: z.boolean(),
  expected_code: u,
  expected_confidence_ppm: u,
});

const preCandidateRejectCase = z.object({
  name: z.string(),
  ta_blocked: z.boolean(),
  drift_rejected: z.boolean(),
  fee_il_floor_rejected: z.boolean(),
  expected_code: u,
});

const decideGuardFixture = z.object({
  hold_bias: z.array(holdBiasCase).min(1),
  yield_regression: z.array(yieldRegressionCase).min(1),
  trailing_breach_next: z.array(trailingBreachNextCase).min(1),
  trailing_confirm_fires: z.array(trailingConfirmFiresCase).min(1),
  hot_window: z.array(hotWindowCase).min(1),
  loss_cap: z.array(lossCapCase).min(1),
  il_dominance: z.array(ilDominanceCase).min(1),
  exit_ladder: z.array(exitLadderCase).min(1),
  pre_candidate_reject: z.array(preCandidateRejectCase).min(1),
});

const outputRow = z.object({
  family: z.enum([
    "hold_bias",
    "yield_regression",
    "trailing_breach_next",
    "trailing_confirm_fires",
    "hot_window",
    "loss_cap",
    "il_dominance",
    "exit_ladder",
    "pre_candidate_reject",
  ]),
  name: z.string(),
  suppressed: z.boolean().optional(),
  fires: z.boolean().optional(),
  next: u.optional(),
  code: u.optional(),
  confidence_ppm: u.optional(),
  breached: z.boolean().optional(),
});

type Fixture = z.infer<typeof decideGuardFixture>;
type OutputRow = z.infer<typeof outputRow>;
type Scalar = boolean | number;

function expectedHoldBias(c: z.infer<typeof holdBiasCase>): boolean {
  return holdBiasInRangeNonUnderwaterFrozen({
    enabled: c.enabled,
    outOfRange: c.out_of_range,
    known: c.known,
    currentMicro: BigInt(c.current_micro),
    depositedMicro: BigInt(c.deposited_micro),
  });
}

function expectedYieldRegression(c: z.infer<typeof yieldRegressionCase>) {
  return yieldRegressionDecisionFrozen({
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
}

function expectedHotWindow(c: z.infer<typeof hotWindowCase>): number {
  return hotWindowExitCodeFrozen({
    modeHot: c.mode_hot,
    halted: c.halted,
    outOfRange: c.out_of_range,
    ageKnown: c.age_known,
    ageMs: c.age_ms,
    holdMaxKnown: c.hold_max_known,
    holdMaxMs: c.hold_max_ms,
  });
}

function expectedLossCap(c: z.infer<typeof lossCapCase>): boolean {
  return lossCapBreachedFrozen({
    valid: c.valid,
    depositedMicro: BigInt(c.deposited_micro),
    currentMicro: BigInt(c.current_micro),
    feesMicro: BigInt(c.fees_micro),
    rewardsMicro: BigInt(c.rewards_micro),
    floorBps: c.floor_bps,
  });
}

function expectedIlDominance(c: z.infer<typeof ilDominanceCase>): boolean {
  return ilDominanceFiresFrozen({
    enabled: c.enabled,
    outOfRange: c.out_of_range,
    known: c.known,
    hodlMicro: BigInt(c.hodl_micro),
    currentMicro: BigInt(c.current_micro),
    feesMicro: BigInt(c.fees_micro),
    factorPpm: c.factor_ppm,
    minMicro: BigInt(c.min_micro),
  });
}

function expectedExitLadder(c: z.infer<typeof exitLadderCase>) {
  return exitLadderWinnerFrozen({
    lossCap: c.loss_cap,
    ta: c.ta,
    ilDominance: c.il_dominance,
    yieldRegression: c.yield_regression,
    feeDecay: c.fee_decay,
    feeIl: c.fee_il,
    volumeAuth: c.volume_auth,
    trailing: c.trailing,
  });
}

function pushScalar(diffs: Diff[], label: string, got: Scalar, want: Scalar): void {
  if (got !== want)
    diffs.push(`${label}: oracle ${JSON.stringify(got)} fixture ${JSON.stringify(want)}`);
}

// oxlint-disable-next-line complexity -- one stale-fixture check per kernel group.
function checkStaleFixture(f: Fixture): Diff[] {
  const stale: Diff[] = [];
  for (const c of f.hold_bias) {
    pushScalar(stale, `${c.name}.expected_suppressed`, expectedHoldBias(c), c.expected_suppressed);
  }
  for (const c of f.yield_regression) {
    const want = expectedYieldRegression(c);
    pushScalar(stale, `${c.name}.expected_fires`, want.fires, c.expected_fires);
    pushScalar(
      stale,
      `${c.name}.expected_suppressed`,
      want.suppressedByHoldBias,
      c.expected_suppressed,
    );
  }
  for (const c of f.trailing_breach_next) {
    pushScalar(
      stale,
      `${c.name}.expected_next`,
      nextTrailingBreachCountFrozen(c.is_launch, c.breached, c.previous),
      c.expected_next,
    );
  }
  for (const c of f.trailing_confirm_fires) {
    pushScalar(
      stale,
      `${c.name}.expected_fires`,
      trailingConfirmFiresFrozen(c.is_launch, c.breached, c.breach_count, c.required_cycles),
      c.expected_fires,
    );
  }
  for (const c of f.hot_window) {
    pushScalar(stale, `${c.name}.expected_code`, expectedHotWindow(c), c.expected_code);
  }
  for (const c of f.loss_cap) {
    pushScalar(stale, `${c.name}.expected_breached`, expectedLossCap(c), c.expected_breached);
  }
  for (const c of f.il_dominance) {
    pushScalar(stale, `${c.name}.expected_fires`, expectedIlDominance(c), c.expected_fires);
  }
  for (const c of f.exit_ladder) {
    const want = expectedExitLadder(c);
    pushScalar(stale, `${c.name}.expected_code`, want.code, c.expected_code);
    pushScalar(
      stale,
      `${c.name}.expected_confidence_ppm`,
      want.confidencePpm,
      c.expected_confidence_ppm,
    );
  }
  for (const c of f.pre_candidate_reject) {
    pushScalar(
      stale,
      `${c.name}.expected_code`,
      preCandidateRejectCodeFrozen(c.ta_blocked, c.drift_rejected, c.fee_il_floor_rejected),
      c.expected_code,
    );
  }
  return stale;
}

// oxlint-disable-next-line complexity -- one comparison loop per kernel group.
function compare(text: string, output: string): Diff[] {
  const fixture = decideGuardFixture.safeParse(JSON.parse(text));
  if (!fixture.success) return [`decide-guards fixture malformed: ${fixture.error.message}`];
  const rows = z.array(outputRow).safeParse(JSON.parse(output));
  if (!rows.success) return [`decide-guards blood output malformed: ${rows.error.message}`];
  const f = fixture.data;
  const diffs: Diff[] = [];
  const expectedKeys = [
    ...f.hold_bias.map((c) => `hold_bias|${c.name}`),
    ...f.yield_regression.map((c) => `yield_regression|${c.name}`),
    ...f.trailing_breach_next.map((c) => `trailing_breach_next|${c.name}`),
    ...f.trailing_confirm_fires.map((c) => `trailing_confirm_fires|${c.name}`),
    ...f.hot_window.map((c) => `hot_window|${c.name}`),
    ...f.loss_cap.map((c) => `loss_cap|${c.name}`),
    ...f.il_dominance.map((c) => `il_dominance|${c.name}`),
    ...f.exit_ladder.map((c) => `exit_ladder|${c.name}`),
    ...f.pre_candidate_reject.map((c) => `pre_candidate_reject|${c.name}`),
  ];
  const actualKeys = rows.data.map((row) => `${row.family}|${row.name}`);
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key, index) => key !== expectedKeys[index])
  ) {
    diffs.push(
      `decide-guards blood output rows differ from fixture order ` +
        `(expected ${expectedKeys.length}, got ${actualKeys.length})`,
    );
  }
  const byKey = new Map<string, OutputRow>();
  for (const row of rows.data) byKey.set(`${row.family}|${row.name}`, row);
  const check = (
    family: string,
    name: string,
    fields: ReadonlyArray<readonly [keyof OutputRow, Scalar]>,
  ): void => {
    const got = byKey.get(`${family}|${name}`);
    if (got === undefined) {
      diffs.push(`${family}:${name} missing from blood output`);
      return;
    }
    for (const [field, want] of fields) {
      const actual = got[field];
      if (actual !== want) {
        diffs.push(
          `${family}:${name}.${String(field)}: blood ${JSON.stringify(actual)} fixture ${JSON.stringify(want)}`,
        );
      }
    }
  };
  for (const c of f.hold_bias) check("hold_bias", c.name, [["suppressed", expectedHoldBias(c)]]);
  for (const c of f.yield_regression) {
    const want = expectedYieldRegression(c);
    check("yield_regression", c.name, [
      ["fires", want.fires],
      ["suppressed", want.suppressedByHoldBias],
    ]);
  }
  for (const c of f.trailing_breach_next) {
    check("trailing_breach_next", c.name, [
      ["next", nextTrailingBreachCountFrozen(c.is_launch, c.breached, c.previous)],
    ]);
  }
  for (const c of f.trailing_confirm_fires) {
    check("trailing_confirm_fires", c.name, [
      [
        "fires",
        trailingConfirmFiresFrozen(c.is_launch, c.breached, c.breach_count, c.required_cycles),
      ],
    ]);
  }
  for (const c of f.hot_window) check("hot_window", c.name, [["code", expectedHotWindow(c)]]);
  for (const c of f.loss_cap) check("loss_cap", c.name, [["breached", expectedLossCap(c)]]);
  for (const c of f.il_dominance) {
    check("il_dominance", c.name, [["fires", expectedIlDominance(c)]]);
  }
  for (const c of f.exit_ladder) {
    const want = expectedExitLadder(c);
    check("exit_ladder", c.name, [
      ["code", want.code],
      ["confidence_ppm", want.confidencePpm],
    ]);
  }
  for (const c of f.pre_candidate_reject) {
    check("pre_candidate_reject", c.name, [
      [
        "code",
        preCandidateRejectCodeFrozen(c.ta_blocked, c.drift_rejected, c.fee_il_floor_rejected),
      ],
    ]);
  }
  return diffs;
}

const decideGuards = {
  id: "decide-guards",
  fixture: "fixtures/decide-guard-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = decideGuardFixture.safeParse(JSON.parse(text));
    if (!parsed.success) return [`decide-guards fixture malformed: ${parsed.error.message}`];
    return checkStaleFixture(parsed.data);
  },
  compare,
};

export { decideGuards };
