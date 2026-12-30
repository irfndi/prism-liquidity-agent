// Generates the Blood parity fixture table for the AX-CAP derived capital
// policy integer kernel (`native/blood/capital_policy_kernels.blood`).
//
// Oracle: `engine/capital-policy-integer.ts` (`deriveCapitalPolicyInteger`),
// itself the 1:1 twin of `derive_capital_policy` in
// `native/lean/PrismFormal/Kernels.lean`. Every expected value is recomputed on
// each parity run (a stale fixture fails the gate).
//
// Regenerate with: bun run scripts/blood/gen-capital-policy-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expectedOfRow, type CapitalPolicyFixtureRow } from "./oracle-capital-policy.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/capital-policy-cases.json",
);

interface CaseInput {
  readonly name: string;
  readonly enabled?: boolean;
  readonly equity_micro?: number;
  readonly per_position_bps?: number;
  readonly deployed_bps?: number;
  readonly static_max_positions?: number;
  readonly static_ceiling_micro?: number;
  readonly fixed_overhead_micro?: number;
  readonly overhead_multiple_bps?: number;
  readonly prep_slippage_bps?: number;
  readonly overhead_known?: boolean;
  readonly static_min_ticket_floor_micro?: number;
}

const BASE: Required<Omit<CaseInput, "name">> = {
  enabled: true,
  equity_micro: 100_000_000, // $100
  per_position_bps: 2_500, // 25%
  deployed_bps: 8_000, // 80%
  static_max_positions: 12,
  static_ceiling_micro: 500_000_000, // $500
  fixed_overhead_micro: 29_000_000, // $29
  overhead_multiple_bps: 20_000, // 2x
  prep_slippage_bps: 50, // 0.5%
  overhead_known: true,
  static_min_ticket_floor_micro: 0,
};

/** `ceil(29e6 * 20000 / 9950)` — the base overhead floor in micro-USD. */
const BASE_FLOOR_MICRO = 58_291_458;

function row(spec: CaseInput): CapitalPolicyFixtureRow {
  const { name, ...overrides } = spec;
  const input = { ...BASE, ...overrides };
  const candidate: CapitalPolicyFixtureRow = {
    name,
    ...input,
    expected_status: 0,
    expected_binding: 0,
    expected_refusal: 0,
    expected_min_ticket_floor_micro: 0,
    expected_ticket_micro: 0,
    expected_deployed_ceiling_micro: 0,
    expected_max_positions: 0,
  };
  const expected = expectedOfRow(candidate);
  return {
    ...candidate,
    expected_status: expected.status,
    expected_binding: expected.binding,
    expected_refusal: expected.refusal,
    expected_min_ticket_floor_micro: expected.minTicketFloorMicro,
    expected_ticket_micro: expected.ticketMicro,
    expected_deployed_ceiling_micro: expected.deployedCeilingMicro,
    expected_max_positions: expected.maxPositions,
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

function namedRows(): CapitalPolicyFixtureRow[] {
  return [
    row({ name: "base-floor-binding" }),
    row({ name: "off", enabled: false }),
    row({
      name: "off-with-bad-knobs",
      enabled: false,
      equity_micro: -1,
      per_position_bps: 0,
      deployed_bps: 20_000,
      overhead_known: false,
      static_min_ticket_floor_micro: -1,
    }),
    row({ name: "refuse-unknown-overhead", overhead_known: false }),
    row({ name: "refuse-zero-equity", equity_micro: 0 }),
    row({ name: "refuse-negative-equity", equity_micro: -5_000_000 }),
    row({ name: "refuse-zero-fixed-overhead", fixed_overhead_micro: 0 }),
    row({ name: "refuse-negative-fixed-overhead", fixed_overhead_micro: -1 }),
    row({ name: "refuse-zero-multiple", overhead_multiple_bps: 0 }),
    row({ name: "refuse-negative-multiple", overhead_multiple_bps: -1 }),
    row({ name: "refuse-prep-neg", prep_slippage_bps: -1 }),
    row({ name: "refuse-prep-max", prep_slippage_bps: 10_000 }),
    row({ name: "refuse-zero-per-position", per_position_bps: 0 }),
    row({ name: "refuse-per-position-above-100pct", per_position_bps: 10_001 }),
    row({ name: "refuse-zero-deployed", deployed_bps: 0 }),
    row({ name: "refuse-deployed-above-100pct", deployed_bps: 10_001 }),
    row({
      name: "refuse-per-above-deployed",
      per_position_bps: 8_001,
      deployed_bps: 8_000,
    }),
    row({ name: "refuse-zero-static-max", static_max_positions: 0 }),
    row({ name: "refuse-zero-static-ceiling", static_ceiling_micro: 0 }),
    row({ name: "refuse-negative-static-floor", static_min_ticket_floor_micro: -1 }),
    row({ name: "refuse-ceiling-below-floor", static_ceiling_micro: 20_000_000 }),
    row({
      name: "refuse-ceiling-below-static-floor",
      static_min_ticket_floor_micro: 600_000_000,
    }),
    row({
      name: "refuse-deployed-below-ticket",
      equity_micro: 100_000_000,
      per_position_bps: 100,
      deployed_bps: 200,
    }),
    row({
      name: "static-floor-dominates",
      equity_micro: 1_000_000_000,
      per_position_bps: 500,
      static_min_ticket_floor_micro: 100_000_000,
    }),
    row({
      name: "static-floor-equals-overhead-floor",
      static_min_ticket_floor_micro: BASE_FLOOR_MICRO,
    }),
    row({
      name: "pct-binding",
      equity_micro: 1_000_000_000,
      static_ceiling_micro: 5_000_000_000,
      per_position_bps: 1_000,
    }),
    row({
      name: "ceiling-binding",
      equity_micro: 5_000_000_000,
    }),
    row({ name: "exact-floor-ceiling", static_ceiling_micro: BASE_FLOOR_MICRO }),
    row({
      name: "one-micro-below-floor-ceiling",
      static_ceiling_micro: BASE_FLOOR_MICRO - 1,
    }),
    row({
      name: "exact-raw-floor-ceiling",
      equity_micro: BASE_FLOOR_MICRO,
      per_position_bps: 10_000,
      deployed_bps: 10_000,
      static_ceiling_micro: BASE_FLOOR_MICRO,
    }),
    row({
      name: "max-prep-slippage",
      equity_micro: 1_000_000_000_000,
      prep_slippage_bps: 9_999,
      static_ceiling_micro: 1_000_000_000_000,
    }),
    row({
      name: "zero-prep-slippage",
      prep_slippage_bps: 0,
    }),
  ];
}

function seededRows(): CapitalPolicyFixtureRow[] {
  const rand = seeded(0xca9);
  const rows: CapitalPolicyFixtureRow[] = [];
  const pcts = [1, 50, 100, 250, 500, 1_000, 2_500, 5_000, 7_500, 8_000, 9_999, 10_000];
  for (let i = 0; i < 160; i += 1) {
    const equityMicro = Math.max(1, Math.round(10 ** (rand() * 11)));
    const perPosition = pcts[Math.floor(rand() * pcts.length)] ?? 1_000;
    const deployed = pcts[Math.floor(rand() * pcts.length)] ?? 8_000;
    rows.push(
      row({
        name: `seeded-${i}`,
        equity_micro: equityMicro,
        per_position_bps: perPosition,
        deployed_bps: Math.max(perPosition, deployed),
        static_max_positions: 1 + Math.floor(rand() * 20),
        static_ceiling_micro: Math.max(1, Math.round(10 ** (rand() * 11))),
        fixed_overhead_micro: Math.max(1, Math.round(10 ** (rand() * 8))),
        overhead_multiple_bps: 1 + Math.floor(rand() * 50_000),
        prep_slippage_bps: Math.floor(rand() * 10_000),
        overhead_known: rand() > 0.05,
        static_min_ticket_floor_micro: rand() > 0.5 ? 0 : Math.round(rand() * 500_000_000),
      }),
    );
  }
  return rows;
}

const rows = [...namedRows(), ...seededRows()];

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
process.stdout.write(`capital-policy fixture: ${rows.length} rows\n`);
