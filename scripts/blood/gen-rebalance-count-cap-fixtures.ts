// Generates the Blood parity fixture table for the lifetime per-position
// rebalance-count cap (`native/blood/rebalance_count_cap_kernels.blood`,
// family `rebalance-count-cap`).
//
// Oracle: `scripts/blood/oracle-rebalance-count-cap.ts`, the integer twin of
// `engine/rebalance-count-cap.ts`. Expected values are recomputed on each
// parity run. Deterministic: the seeded rows come from a fixed PRNG, so
// regeneration is byte-for-byte.
//
// Regenerate with: bun run scripts/blood/gen-rebalance-count-cap-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expectedOfRow,
  REBALANCE_ACTION_CODE,
  type RebalanceCountCapFixtureRow,
} from "./oracle-rebalance-count-cap.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/rebalance-count-cap-cases.json",
);

const ACTION_EXIT = 0;
const ACTION_ENTER = 2;
const ACTION_HOLD = 3;
const ACTION_UNKNOWN = 255;

function row(spec: {
  readonly name: string;
  readonly action_code: number;
  readonly rebalance_count: number;
  readonly max_rebalances: number;
}): RebalanceCountCapFixtureRow {
  const expected = expectedOfRow(spec);
  return {
    name: spec.name,
    action_code: spec.action_code,
    rebalance_count: spec.rebalance_count,
    max_rebalances: spec.max_rebalances,
    expected_blocked: expected.blocked,
  };
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function namedRows(): RebalanceCountCapFixtureRow[] {
  return [
    // Default off: cap 0 is inert for every action and count.
    row({
      name: "cap-zero-rebalance-count-zero",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 0,
      max_rebalances: 0,
    }),
    row({
      name: "cap-zero-rebalance-count-five",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 5,
      max_rebalances: 0,
    }),
    row({
      name: "cap-zero-rebalance-count-999",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 999,
      max_rebalances: 0,
    }),
    row({ name: "cap-zero-exit", action_code: ACTION_EXIT, rebalance_count: 9, max_rebalances: 0 }),
    row({
      name: "cap-zero-enter",
      action_code: ACTION_ENTER,
      rebalance_count: 9,
      max_rebalances: 0,
    }),
    row({ name: "cap-zero-hold", action_code: ACTION_HOLD, rebalance_count: 9, max_rebalances: 0 }),
    // Below the armed cap: allowed.
    row({
      name: "below-cap-zero-of-one",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 0,
      max_rebalances: 1,
    }),
    row({
      name: "below-cap-four-of-five",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 4,
      max_rebalances: 5,
    }),
    row({
      name: "below-cap-nine-of-ten",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 9,
      max_rebalances: 10,
    }),
    // At/above the armed cap: blocked.
    row({
      name: "at-cap-one-of-one",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 1,
      max_rebalances: 1,
    }),
    row({
      name: "at-cap-five-of-five",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 5,
      max_rebalances: 5,
    }),
    row({
      name: "above-cap-six-of-five",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 6,
      max_rebalances: 5,
    }),
    row({
      name: "above-cap-twenty-of-three",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 20,
      max_rebalances: 3,
    }),
    // Exit sovereignty: EXIT is never blocked, at or beyond any cap.
    row({ name: "exit-at-cap", action_code: ACTION_EXIT, rebalance_count: 5, max_rebalances: 5 }),
    row({
      name: "exit-above-cap",
      action_code: ACTION_EXIT,
      rebalance_count: 500,
      max_rebalances: 1,
    }),
    row({
      name: "exit-no-rebalances",
      action_code: ACTION_EXIT,
      rebalance_count: 0,
      max_rebalances: 1,
    }),
    // Non-REBALANCE actions are exempt for the same reason.
    row({
      name: "enter-above-cap",
      action_code: ACTION_ENTER,
      rebalance_count: 7,
      max_rebalances: 2,
    }),
    row({ name: "hold-at-cap", action_code: ACTION_HOLD, rebalance_count: 2, max_rebalances: 2 }),
    row({
      name: "unknown-action-above-cap",
      action_code: ACTION_UNKNOWN,
      rebalance_count: 99,
      max_rebalances: 1,
    }),
    // Wide caps stay exact (no overflow/rounding room in the predicate).
    row({
      name: "wide-cap-below",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 998,
      max_rebalances: 999,
    }),
    row({
      name: "wide-cap-at",
      action_code: REBALANCE_ACTION_CODE,
      rebalance_count: 999,
      max_rebalances: 999,
    }),
  ];
}

function seededRows(): RebalanceCountCapFixtureRow[] {
  const rand = seeded(0xc0ffee5);
  const actions = [ACTION_EXIT, REBALANCE_ACTION_CODE, ACTION_ENTER, ACTION_HOLD, ACTION_UNKNOWN];
  const rows: RebalanceCountCapFixtureRow[] = [];
  for (let i = 0; i < 64; i += 1) {
    const action = actions[Math.floor(rand() * actions.length)] ?? ACTION_EXIT;
    const count = Math.floor(rand() * 13); // 0..12 rebalances
    const max = Math.floor(rand() * 9); // 0..8 cap (0 = off)
    rows.push(
      row({
        name: `seeded-${String(i).padStart(2, "0")}`,
        action_code: action,
        rebalance_count: count,
        max_rebalances: max,
      }),
    );
  }
  return rows;
}

const cases = [...namedRows(), ...seededRows()];
writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases }, null, 2)}\n`);
process.stdout.write(`wrote ${cases.length} cases to ${FIXTURE_PATH}\n`);
