// Parity family: small decision predicates (`small-predicates`).
//
// Frozen contract: `scripts/blood/oracle-small-predicates.ts` and the
// committed fixture tables under `native/blood/fixtures/`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  consecLossOracle,
  confirmLossCapOracle,
  feeStarvedOracle,
  maxPositionAgeBreachedOracle,
  perTokenCapOracle,
  quoteImpactOracle,
  riskRewardOracle,
  severeLossCapOracle,
  singleSidedOorExitOracle,
  singleSidedOorAboveOracle,
  utcSessionWindowContainsOracle,
  watchdogCacheOracle,
} from "./oracle-small-predicates.js";

const maxAgeCase = z.object({
  name: z.string(),
  is_launch: z.boolean(),
  age_ms: z.number().int().nonnegative(),
  max_age_ms: z.number().int().nonnegative(),
  expected_breached: z.boolean(),
});

const feeStarvedCase = z.object({
  name: z.string(),
  age_ms: z.number().int().nonnegative(),
  fees_micro: z.number().int().nonnegative(),
  rewards_micro: z.number().int().nonnegative(),
  starve_age_ms: z.number().int().nonnegative(),
  starve_fees_micro: z.number().int().nonnegative(),
  expected_starved: z.boolean(),
});

const singleSidedCase = z.object({
  name: z.string(),
  enabled: z.boolean(),
  is_single_sided_y: z.boolean(),
  oor_since_known: z.boolean(),
  active_bin: z.number().int(),
  upper_bin: z.number().int(),
  oor_since_ms: z.number().int().nonnegative(),
  now_ms: z.number().int().nonnegative(),
  configured_grace_ms: z.number().int().nonnegative(),
  expected_above: z.boolean(),
  expected_exit: z.boolean(),
});

const perTokenCase = z.object({
  name: z.string(),
  cap: z.number().int().nonnegative(),
  candidate_ids: z.array(z.number().int().nonnegative()),
  open_x: z.array(z.number().int().nonnegative()),
  open_y: z.array(z.number().int().nonnegative()),
  expected_allowed: z.boolean(),
  expected_blocked_id: z.number().int().nonnegative(),
  expected_open_count: z.number().int().nonnegative(),
});

const sessionCase = z.object({
  name: z.string(),
  now_ms: z.number().int().nonnegative(),
  start_hour: z.number().int().nonnegative(),
  end_hour: z.number().int().nonnegative(),
  expected_in_window: z.boolean(),
});

const observationCase = z.object({
  known: z.boolean(),
  is_loss: z.boolean(),
  loss_micro: z.number().int().nonnegative(),
  deposited_micro: z.number().int().nonnegative(),
  closed_at_ms: z.number().int().nonnegative(),
});

const consecLossCase = z.object({
  name: z.string(),
  max_consec_losses: z.number().int().nonnegative(),
  min_loss_micro: z.number().int().nonnegative(),
  min_loss_pct_ppm: z.number().int().nonnegative(),
  observations: z.array(observationCase),
  expected_streak: z.number().int().nonnegative(),
  expected_trip: z.boolean(),
  expected_sum_loss_micro: z.number().int().nonnegative(),
  expected_latest_loss_closed_at_ms: z.number().int().nonnegative(),
  expected_counted_indices: z.array(z.number().int().nonnegative()),
});

const riskRewardCase = z.object({
  name: z.string(),
  expected_net_micro: z.number().int(),
  position_size_micro: z.number().int().nonnegative(),
  loss_cap_ppm: z.number().int().nonnegative(),
  min_ratio_ppm: z.number().int().nonnegative(),
  expected_blocked: z.boolean(),
  expected_stop_risk_micro: z.number().int().nonnegative(),
  expected_required_net_micro: z.number().int().nonnegative(),
});

const severeLossCapCase = z.object({
  name: z.string(),
  loss_ppb: z.number().int(),
  max_loss_ppb: z.number().int().nonnegative(),
  expected_severe: z.boolean(),
});

const confirmLossCapCase = z.object({
  name: z.string(),
  breached: z.boolean(),
  severe_breach: z.boolean(),
  required_polls: z.number().int().nonnegative(),
  prior_known: z.boolean(),
  prior_streak: z.number().int().nonnegative(),
  prior_last_counted_ms: z.number().int(),
  now_ms: z.number().int(),
  min_interval_ms: z.number().int(),
  expected_fire: z.boolean(),
  expected_streak: z.number().int().nonnegative(),
  expected_pending: z.boolean(),
  expected_next_known: z.boolean(),
  expected_next_last_counted_ms: z.number().int(),
});

const watchdogCacheCase = z.object({
  name: z.string(),
  pending_streak: z.number().int().nonnegative(),
  oor: z.boolean(),
  loss_known: z.boolean(),
  loss_ppb: z.number().int(),
  cap_ppb: z.number().int().nonnegative(),
  expected_bypass: z.boolean(),
});

const quoteImpactCase = z.object({
  name: z.string(),
  configured_bps: z.number().int().nonnegative(),
  hard_max_bps: z.number().int().nonnegative(),
  exit_settlement_max_bps: z.number().int().nonnegative(),
  exit_hard_max_bps: z.number().int().nonnegative(),
  price_impact_bps: z.number().int().nonnegative(),
  expected_base_cap_bps: z.number().int().nonnegative(),
  expected_exit_cap_bps: z.number().int().nonnegative(),
  expected_rejects: z.boolean(),
  expected_exit_rejects: z.boolean(),
});

const fixtureSchema = z.object({
  max_age: z.array(maxAgeCase).min(1),
  fee_starved: z.array(feeStarvedCase).min(1),
  single_sided_oor: z.array(singleSidedCase).min(1),
  per_token_cap: z.array(perTokenCase).min(1),
  session_window: z.array(sessionCase).min(1),
  consec_loss: z.array(consecLossCase).min(1),
  risk_reward: z.array(riskRewardCase).min(1),
  severe_loss_cap: z.array(severeLossCapCase).min(1),
  confirm_loss_cap: z.array(confirmLossCapCase).min(1),
  watchdog_cache: z.array(watchdogCacheCase).min(1),
  quote_impact: z.array(quoteImpactCase).min(1),
});

const outputRow = z.object({
  family: z.string(),
  name: z.string(),
  breached: z.boolean().optional(),
  starved: z.boolean().optional(),
  above: z.boolean().optional(),
  exit: z.boolean().optional(),
  allowed: z.boolean().optional(),
  blocked_id: z.number().int().nonnegative().optional(),
  open_count: z.number().int().nonnegative().optional(),
  in_window: z.boolean().optional(),
  streak: z.number().int().nonnegative().optional(),
  trip: z.boolean().optional(),
  sum_loss_micro: z.number().int().nonnegative().optional(),
  latest_loss_closed_at_ms: z.number().int().nonnegative().optional(),
  counted_indices: z.array(z.number().int().nonnegative()).optional(),
  blocked: z.boolean().optional(),
  stop_risk_micro: z.number().int().nonnegative().optional(),
  required_net_micro: z.number().int().nonnegative().optional(),
  severe: z.boolean().optional(),
  fire: z.boolean().optional(),
  pending: z.boolean().optional(),
  next_known: z.boolean().optional(),
  next_last_counted_ms: z.number().int().optional(),
  bypass: z.boolean().optional(),
  base_cap_bps: z.number().int().nonnegative().optional(),
  exit_cap_bps: z.number().int().nonnegative().optional(),
  rejects: z.boolean().optional(),
  exit_rejects: z.boolean().optional(),
});

type Fixture = z.infer<typeof fixtureSchema>;
type OutputRow = z.infer<typeof outputRow>;

function byKey(rows: ReadonlyArray<OutputRow>): Map<string, OutputRow> {
  const map = new Map<string, OutputRow>();
  for (const row of rows) map.set(`${row.family}|${row.name}`, row);
  return map;
}

// oxlint-disable-next-line complexity -- one stale-fixture check per kernel group.
function checkStaleFixture(text: string): Diff[] {
  const parsed = fixtureSchema.safeParse(JSON.parse(text));
  if (!parsed.success) return [`small-predicates fixture malformed: ${parsed.error.message}`];
  const f = parsed.data;
  const diffs: Diff[] = [];
  for (const c of f.max_age) {
    if (maxPositionAgeBreachedOracle(c) !== c.expected_breached) {
      diffs.push(`${c.name}.expected_breached is stale`);
    }
  }
  for (const c of f.fee_starved) {
    if (feeStarvedOracle(c) !== c.expected_starved) {
      diffs.push(`${c.name}.expected_starved is stale`);
    }
  }
  for (const c of f.single_sided_oor) {
    if (singleSidedOorAboveOracle(c) !== c.expected_above) {
      diffs.push(`${c.name}.expected_above is stale`);
    }
    if (singleSidedOorExitOracle(c) !== c.expected_exit) {
      diffs.push(`${c.name}.expected_exit is stale`);
    }
  }
  for (const c of f.per_token_cap) {
    const want = perTokenCapOracle(c);
    if (
      want.allowed !== c.expected_allowed ||
      want.blockedId !== c.expected_blocked_id ||
      want.openCount !== c.expected_open_count
    ) {
      diffs.push(`${c.name}.per_token_cap is stale`);
    }
  }
  for (const c of f.session_window) {
    if (utcSessionWindowContainsOracle(c) !== c.expected_in_window) {
      diffs.push(`${c.name}.expected_in_window is stale`);
    }
  }
  for (const c of f.consec_loss) {
    const want = consecLossOracle(c);
    if (
      want.streak !== c.expected_streak ||
      want.trip !== c.expected_trip ||
      want.sumLossMicro !== c.expected_sum_loss_micro ||
      want.latestLossClosedAtMs !== c.expected_latest_loss_closed_at_ms ||
      want.countedIndices.join(",") !== c.expected_counted_indices.join(",")
    ) {
      diffs.push(`${c.name}.consec_loss is stale`);
    }
  }
  for (const c of f.risk_reward) {
    const want = riskRewardOracle(c);
    if (
      want.blocked !== c.expected_blocked ||
      want.stopRiskMicro !== c.expected_stop_risk_micro ||
      want.requiredNetMicro !== c.expected_required_net_micro
    ) {
      diffs.push(`${c.name}.risk_reward is stale`);
    }
  }
  for (const c of f.severe_loss_cap) {
    if (severeLossCapOracle(c) !== c.expected_severe) {
      diffs.push(`${c.name}.expected_severe is stale`);
    }
  }
  for (const c of f.confirm_loss_cap) {
    const want = confirmLossCapOracle(c);
    if (
      want.fire !== c.expected_fire ||
      want.streak !== c.expected_streak ||
      want.pending !== c.expected_pending ||
      want.nextKnown !== c.expected_next_known ||
      want.nextLastCountedMs !== c.expected_next_last_counted_ms
    ) {
      diffs.push(`${c.name}.confirm_loss_cap is stale`);
    }
  }
  for (const c of f.watchdog_cache) {
    if (watchdogCacheOracle(c) !== c.expected_bypass) {
      diffs.push(`${c.name}.expected_bypass is stale`);
    }
  }
  for (const c of f.quote_impact) {
    const want = quoteImpactOracle(c);
    if (
      want.baseCapBps !== c.expected_base_cap_bps ||
      want.exitCapBps !== c.expected_exit_cap_bps ||
      want.rejects !== c.expected_rejects ||
      want.exitRejects !== c.expected_exit_rejects
    ) {
      diffs.push(`${c.name}.quote_impact is stale`);
    }
  }
  return diffs;
}

// oxlint-disable-next-line complexity -- one ordered row comparison per kernel group.
function compare(text: string, output: string): Diff[] {
  const f: Fixture = fixtureSchema.parse(JSON.parse(text));
  const rows = z.array(outputRow).safeParse(JSON.parse(output));
  if (!rows.success) return [`small-predicates blood output malformed: ${rows.error.message}`];
  const diffs: Diff[] = [];
  const expectedKeys = [
    ...f.max_age.map((c) => `max_age|${c.name}`),
    ...f.fee_starved.map((c) => `fee_starved|${c.name}`),
    ...f.single_sided_oor.map((c) => `single_sided_oor|${c.name}`),
    ...f.per_token_cap.map((c) => `per_token_cap|${c.name}`),
    ...f.session_window.map((c) => `session_window|${c.name}`),
    ...f.consec_loss.map((c) => `consec_loss|${c.name}`),
    ...f.risk_reward.map((c) => `risk_reward|${c.name}`),
    ...f.severe_loss_cap.map((c) => `severe_loss_cap|${c.name}`),
    ...f.confirm_loss_cap.map((c) => `confirm_loss_cap|${c.name}`),
    ...f.watchdog_cache.map((c) => `watchdog_cache|${c.name}`),
    ...f.quote_impact.map((c) => `quote_impact|${c.name}`),
  ];
  const actualKeys = rows.data.map((row) => `${row.family}|${row.name}`);
  if (
    actualKeys.length !== expectedKeys.length ||
    actualKeys.some((key, index) => key !== expectedKeys[index])
  ) {
    diffs.push(
      `small-predicates blood output rows differ from fixture order ` +
        `(expected ${expectedKeys.length}, got ${actualKeys.length})`,
    );
  }
  const map = byKey(rows.data);
  const check = (
    family: string,
    name: string,
    fields: ReadonlyArray<readonly [keyof OutputRow, unknown]>,
  ) => {
    const got = map.get(`${family}|${name}`);
    if (got === undefined) {
      diffs.push(`${name}: missing ${family} row`);
      return;
    }
    for (const [field, want] of fields) {
      const actual = got[field];
      if (JSON.stringify(actual) !== JSON.stringify(want)) {
        diffs.push(
          `${name}.${String(field)}: blood ${JSON.stringify(actual)} fixture ${JSON.stringify(want)}`,
        );
      }
    }
  };
  for (const c of f.max_age) check("max_age", c.name, [["breached", c.expected_breached]]);
  for (const c of f.fee_starved) {
    check("fee_starved", c.name, [["starved", c.expected_starved]]);
  }
  for (const c of f.single_sided_oor) {
    check("single_sided_oor", c.name, [
      ["above", c.expected_above],
      ["exit", c.expected_exit],
    ]);
  }
  for (const c of f.per_token_cap) {
    check("per_token_cap", c.name, [
      ["allowed", c.expected_allowed],
      ["blocked_id", c.expected_blocked_id],
      ["open_count", c.expected_open_count],
    ]);
  }
  for (const c of f.session_window) {
    check("session_window", c.name, [["in_window", c.expected_in_window]]);
  }
  for (const c of f.consec_loss) {
    check("consec_loss", c.name, [
      ["streak", c.expected_streak],
      ["trip", c.expected_trip],
      ["sum_loss_micro", c.expected_sum_loss_micro],
      ["latest_loss_closed_at_ms", c.expected_latest_loss_closed_at_ms],
      ["counted_indices", c.expected_counted_indices],
    ]);
  }
  for (const c of f.risk_reward) {
    check("risk_reward", c.name, [
      ["blocked", c.expected_blocked],
      ["stop_risk_micro", c.expected_stop_risk_micro],
      ["required_net_micro", c.expected_required_net_micro],
    ]);
  }
  for (const c of f.severe_loss_cap) {
    check("severe_loss_cap", c.name, [["severe", c.expected_severe]]);
  }
  for (const c of f.confirm_loss_cap) {
    check("confirm_loss_cap", c.name, [
      ["fire", c.expected_fire],
      ["streak", c.expected_streak],
      ["pending", c.expected_pending],
      ["next_known", c.expected_next_known],
      ["next_last_counted_ms", c.expected_next_last_counted_ms],
    ]);
  }
  for (const c of f.watchdog_cache) {
    check("watchdog_cache", c.name, [["bypass", c.expected_bypass]]);
  }
  for (const c of f.quote_impact) {
    check("quote_impact", c.name, [
      ["base_cap_bps", c.expected_base_cap_bps],
      ["exit_cap_bps", c.expected_exit_cap_bps],
      ["rejects", c.expected_rejects],
      ["exit_rejects", c.expected_exit_rejects],
    ]);
  }
  return diffs;
}

const smallPredicates = {
  id: "small-predicates",
  fixture: "fixtures/small-predicates-cases.json",
  checkFixture: checkStaleFixture,
  compare,
};

export { smallPredicates };
