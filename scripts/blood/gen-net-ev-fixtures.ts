// Generates the Blood parity fixture table for the Wave 5 `net-ev` entry veto
// kernel (`native/blood/net_ev_kernels.blood`).
//
// Oracle: `scripts/blood/oracle-net-ev.ts`, the integer twin of the `[net-ev]`
// verdict legs in `engine/net-ev-entry.ts`. Every expected value is recomputed
// on each parity run (a stale fixture fails the gate). Deterministic: the
// seeded rows come from a fixed PRNG, so regeneration is byte-for-byte.
//
// Regenerate with: bun run scripts/blood/gen-net-ev-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NET_EV_MAX_MICRO,
  NET_EV_MAX_RATIO_BPS,
  expectedOfRow,
  type NetEvFixtureRow,
} from "./oracle-net-ev.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/net-ev-cases.json",
);

interface CaseInput {
  readonly name: string;
  readonly fee_capture_micro?: number | null;
  readonly il_micro?: number | null;
  readonly round_trip_cost_micro?: number | null;
  readonly min_net_micro?: number;
  readonly min_fee_to_cost_ratio_bps?: number;
}

const BASE: Required<Omit<CaseInput, "name">> = {
  fee_capture_micro: 5_000_000, // $5.00 expected fee capture
  il_micro: 1_250_000, // $1.25 expected IL
  round_trip_cost_micro: 1_290_000, // $1.29 measured round-trip cost
  min_net_micro: 0,
  min_fee_to_cost_ratio_bps: 10_000, // fee/cost >= 1.0
};

function row(spec: CaseInput): NetEvFixtureRow {
  const { name, ...overrides } = spec;
  const input = { ...BASE, ...overrides };
  const expected = expectedOfRow({ name, ...input, expected_outcome: 0, expected_net_ev_micro: 0 });
  return {
    name,
    ...input,
    expected_outcome: expected.outcome,
    expected_net_ev_micro: expected.netEvMicro,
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

function maybe<T>(rand: () => number, value: T, chance: number): T | null {
  return rand() < chance ? null : value;
}

function namedRows(): NetEvFixtureRow[] {
  return [
    row({ name: "allow" }),
    row({
      name: "reject-net-floor",
      fee_capture_micro: 1_000_000,
      round_trip_cost_micro: 1_000_000,
    }),
    row({
      name: "reject-net-boundary-one-micro-under",
      fee_capture_micro: 2_000_000,
      il_micro: 500_000,
      round_trip_cost_micro: 1_500_000,
      min_net_micro: 1,
      min_fee_to_cost_ratio_bps: 0,
    }),
    row({
      name: "allow-net-exact-floor",
      fee_capture_micro: 2_000_000,
      il_micro: 500_000,
      round_trip_cost_micro: 1_500_000,
      min_net_micro: 0,
      min_fee_to_cost_ratio_bps: 0,
    }),
    row({
      name: "reject-fee-to-cost-ratio",
      fee_capture_micro: 2_000_000,
      il_micro: 0,
      round_trip_cost_micro: 3_000_000,
      min_net_micro: -10_000_000,
      min_fee_to_cost_ratio_bps: 10_000,
    }),
    row({
      name: "ratio-exact-boundary-passes",
      fee_capture_micro: 3_000_000,
      il_micro: 0,
      round_trip_cost_micro: 3_000_000,
      min_net_micro: -10_000_000,
      min_fee_to_cost_ratio_bps: 10_000,
    }),
    row({
      name: "ratio-one-bp-under-boundary",
      fee_capture_micro: 3_000_000,
      il_micro: 0,
      round_trip_cost_micro: 3_000_000,
      min_net_micro: -10_000_000,
      min_fee_to_cost_ratio_bps: 10_001,
    }),
    row({
      name: "ratio-leg-disabled-at-zero",
      fee_capture_micro: 100_000,
      il_micro: 0,
      round_trip_cost_micro: 9_000_000,
      min_net_micro: -10_000_000,
      min_fee_to_cost_ratio_bps: 0,
    }),
    row({
      name: "ratio-leg-disabled-negative",
      fee_capture_micro: 100_000,
      il_micro: 0,
      round_trip_cost_micro: 9_000_000,
      min_net_micro: -10_000_000,
      min_fee_to_cost_ratio_bps: -5_000,
    }),
    row({
      name: "zero-cost-positive-fees-passes-ratio",
      fee_capture_micro: 500_000,
      il_micro: 0,
      round_trip_cost_micro: 0,
      min_net_micro: 0,
      min_fee_to_cost_ratio_bps: 100_000,
    }),
    row({
      name: "zero-cost-zero-fees-rejects-ratio",
      fee_capture_micro: 0,
      il_micro: 0,
      round_trip_cost_micro: 0,
      min_net_micro: -1,
      min_fee_to_cost_ratio_bps: 10_000,
    }),
    row({
      name: "zero-cost-zero-fees-ratio-leg-off",
      fee_capture_micro: 0,
      il_micro: 0,
      round_trip_cost_micro: 0,
      min_net_micro: 0,
      min_fee_to_cost_ratio_bps: 0,
    }),
    row({
      name: "net-floor-governs-before-ratio",
      fee_capture_micro: 1_000_000,
      il_micro: 500_000,
      round_trip_cost_micro: 500_000,
      min_net_micro: 1,
      min_fee_to_cost_ratio_bps: 100_000,
    }),
    row({ name: "unknown-missing-fees", fee_capture_micro: null }),
    row({ name: "unknown-missing-il", il_micro: null }),
    row({ name: "unknown-missing-cost", round_trip_cost_micro: null }),
    row({
      name: "unknown-all-missing",
      fee_capture_micro: null,
      il_micro: null,
      round_trip_cost_micro: null,
    }),
    row({ name: "unknown-negative-fees", fee_capture_micro: -1 }),
    row({ name: "unknown-negative-il", il_micro: -1 }),
    row({ name: "unknown-negative-cost", round_trip_cost_micro: -1 }),
    row({ name: "unknown-fees-above-domain", fee_capture_micro: NET_EV_MAX_MICRO + 1 }),
    row({ name: "unknown-il-above-domain", il_micro: NET_EV_MAX_MICRO + 1 }),
    row({ name: "unknown-cost-above-domain", round_trip_cost_micro: NET_EV_MAX_MICRO + 1 }),
    row({
      name: "unknown-ratio-above-domain",
      min_fee_to_cost_ratio_bps: NET_EV_MAX_RATIO_BPS + 1,
    }),
    row({
      name: "max-domain-components",
      fee_capture_micro: NET_EV_MAX_MICRO,
      il_micro: 0,
      round_trip_cost_micro: 0,
      min_net_micro: 0,
      min_fee_to_cost_ratio_bps: NET_EV_MAX_RATIO_BPS,
    }),
    row({
      name: "max-domain-two-components",
      fee_capture_micro: NET_EV_MAX_MICRO,
      il_micro: NET_EV_MAX_MICRO,
      round_trip_cost_micro: NET_EV_MAX_MICRO,
      min_net_micro: -NET_EV_MAX_MICRO,
      min_fee_to_cost_ratio_bps: NET_EV_MAX_RATIO_BPS,
    }),
    row({
      name: "negative-net-accepted-by-negative-floor",
      fee_capture_micro: 200_000,
      il_micro: 400_000,
      round_trip_cost_micro: 600_000,
      min_net_micro: -1_000_000,
      min_fee_to_cost_ratio_bps: 10_000,
    }),
    row({
      name: "tiny-ticket-below-overhead",
      fee_capture_micro: 715_000,
      il_micro: 90_000,
      round_trip_cost_micro: 1_290_000,
      min_net_micro: 0,
      min_fee_to_cost_ratio_bps: 10_000,
    }),
  ];
}

function seededRows(): NetEvFixtureRow[] {
  const rand = seeded(0x5e7);
  const rows: NetEvFixtureRow[] = [];
  for (let i = 0; i < 140; i += 1) {
    const feeCapture = Math.round(rand() * 20_000_000);
    const il = Math.round(rand() * 5_000_000);
    const cost = Math.round(rand() * 5_000_000);
    rows.push(
      row({
        name: `seeded-${i}`,
        fee_capture_micro: maybe(rand, feeCapture, 0.06),
        il_micro: maybe(rand, il, 0.06),
        round_trip_cost_micro: maybe(rand, cost, 0.06),
        min_net_micro: Math.round((rand() - 0.4) * 4_000_000),
        min_fee_to_cost_ratio_bps: Math.floor(rand() * 40_000),
      }),
    );
  }
  return rows;
}

const rows = [...namedRows(), ...seededRows()];

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`net-ev fixture: ${rows.length} rows\n`);
