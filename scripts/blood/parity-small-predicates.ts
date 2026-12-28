// Parity family: small decision predicates (`small-predicates`).
//
// Frozen contract: `scripts/blood/oracle-small-predicates.ts` and the
// committed fixture tables under `native/blood/fixtures/`.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  consecLossOracle,
  feeStarvedOracle,
  maxPositionAgeBreachedOracle,
  perTokenCapOracle,
  singleSidedOorExitOracle,
  singleSidedOorAboveOracle,
  utcSessionWindowContainsOracle,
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

const fixtureSchema = z.object({
  max_age: z.array(maxAgeCase).min(1),
  fee_starved: z.array(feeStarvedCase).min(1),
  single_sided_oor: z.array(singleSidedCase).min(1),
  per_token_cap: z.array(perTokenCase).min(1),
  session_window: z.array(sessionCase).min(1),
  consec_loss: z.array(consecLossCase).min(1),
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
  return diffs;
}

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
  return diffs;
}

const smallPredicates = {
  id: "small-predicates",
  fixture: "fixtures/small-predicates-cases.json",
  checkFixture: checkStaleFixture,
  compare,
};

export { smallPredicates };
