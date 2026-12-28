// Generates the Blood parity fixture table for the normal-lane 1h fee-decay
// kernels (`native/blood/fee_decay_kernels.blood`, family `fee-decay`).
//
// Oracle: the frozen kernel rule in `scripts/blood/oracle-fee-decay.ts`
// (`fee_decay_peak` + `fee_decay_fires`, Lean twins in
// `native/lean/PrismFormal/Kernels.lean`). Inputs are integer cents and basis
// points — the production host projection in `engine/fee-decay-exit.ts` /
// `engine/cycle/fee-decay-kernels.ts`. Each row stores its inputs plus the
// frozen expected peak and EXIT verdict.
//
// Regenerate with: bun run scripts/blood/gen-fee-decay-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { feeDecayKernelRow, type FeeDecayKernelCase } from "./oracle-fee-decay.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/fee-decay-cases.json",
);

type CaseSpec = FeeDecayKernelCase;

const BASE: CaseSpec = {
  name: "",
  enabled: true,
  normal_lane: true,
  measured: true,
  hold_bias: false,
  in_range_non_underwater: true,
  age_ms: 900_000,
  min_age_ms: 900_000,
  prev_peak_cents: 10_000,
  current_cents: 2_499,
  decay_bps: 2_500,
};

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  ...BASE,
  name,
  ...patch,
});

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function leanPinCases(): CaseSpec[] {
  // Concrete pins from Laws.lean (`fee_decay_*`).
  return [
    caseOf("lean-disabled-never-fires", { enabled: false }),
    caseOf("lean-non-normal-lane-never-fires", { normal_lane: false }),
    caseOf("lean-unmeasured-never-fires", { measured: false }),
    caseOf("lean-immature-never-fires", { age_ms: 899_999 }),
    caseOf("lean-zero-peak-never-fires", {
      prev_peak_cents: 0,
      current_cents: 0,
    }),
    caseOf("lean-zero-bps-never-fires", { decay_bps: 0 }),
    caseOf("lean-at-threshold-holds", {
      prev_peak_cents: 10_000,
      current_cents: 2_500,
      decay_bps: 2_500,
    }),
    caseOf("lean-below-threshold-fires", {
      prev_peak_cents: 10_000,
      current_cents: 2_499,
      decay_bps: 2_500,
    }),
    caseOf("lean-hold-bias-suppresses-in-range-non-underwater", { hold_bias: true }),
    caseOf("lean-hold-bias-does-not-suppress-oor-or-underwater", {
      hold_bias: true,
      in_range_non_underwater: false,
    }),
    // Peak laws: unmeasured preserves, measured is monotone and keeps higher.
    caseOf("peak-unmeasured-preserves-prev", {
      prev_peak_cents: 100,
      current_cents: 250,
      measured: false,
    }),
    caseOf("peak-measured-raises", { prev_peak_cents: 100, current_cents: 250 }),
    caseOf("peak-measured-keeps-higher", { prev_peak_cents: 250, current_cents: 100 }),
  ];
}

function gateCases(): CaseSpec[] {
  return [
    caseOf("age-zero-min-zero-ok", { age_ms: 0, min_age_ms: 0 }),
    caseOf("age-one-below-min-zero", { age_ms: 0, min_age_ms: 1 }),
    caseOf("age-at-min-ok", { age_ms: 1_000, min_age_ms: 1_000 }),
    caseOf("age-one-above-min-ok", { age_ms: 1_001, min_age_ms: 1_000 }),
    caseOf("age-huge-ok", { age_ms: 86_400_000, min_age_ms: 900_000 }),
    caseOf("hold-bias-off-in-range", { hold_bias: false, in_range_non_underwater: true }),
    caseOf("hold-bias-on-in-range", { hold_bias: true, in_range_non_underwater: true }),
    caseOf("hold-bias-on-oor", { hold_bias: true, in_range_non_underwater: false }),
    caseOf("disabled-with-decay", { enabled: false }),
    caseOf("launch-lane", { normal_lane: false }),
    caseOf("unmeasured-with-high-prev-peak", {
      measured: false,
      prev_peak_cents: 500_000,
      current_cents: 0,
    }),
    caseOf("current-zero-below-positive-peak", { prev_peak_cents: 1, current_cents: 0 }),
    caseOf("current-equals-peak", { prev_peak_cents: 10_000, current_cents: 10_000 }),
    caseOf("current-above-prev-peak-with-measured", {
      prev_peak_cents: 10_000,
      current_cents: 50_000,
    }),
    caseOf("current-above-prev-peak-unmeasured", {
      prev_peak_cents: 10_000,
      current_cents: 50_000,
      measured: false,
    }),
  ];
}

function boundaryCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const peaks = [1, 2, 99, 100, 10_000, 500_000];
  const bpsGrid = [0, 1, 2_500, 5_000, 10_000];
  for (const peak of peaks) {
    for (const bps of bpsGrid) {
      const threshold = Math.floor((peak * bps) / 10_000);
      for (const delta of [-1, 0, 1]) {
        const current = threshold + delta;
        if (current < 0) continue;
        out.push(
          caseOf(`boundary-peak${peak}-bps${bps}-delta${delta}`, {
            prev_peak_cents: peak,
            current_cents: current,
            decay_bps: bps,
          }),
        );
      }
    }
  }
  return out;
}

function fractionalBoundaryCases(): CaseSpec[] {
  // Peaks whose bps fraction is not on the cent grid: strict below still fires.
  const out: CaseSpec[] = [];
  for (const peak of [3, 7, 101, 9_999, 123_457]) {
    for (const bps of [3_333, 2_500, 5_000]) {
      const floor = Math.floor((peak * bps) / 10_000);
      for (const current of [floor, floor + 1]) {
        out.push(
          caseOf(`fractional-peak${peak}-bps${bps}-current${current}`, {
            prev_peak_cents: peak,
            current_cents: current,
            decay_bps: bps,
          }),
        );
      }
    }
  }
  return out;
}

function seededCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const rand = seeded(0xfeed_dec1);
  for (let i = 0; i < 160; i += 1) {
    const prevPeak = Math.floor(rand() * 1_000_000);
    const current = Math.floor(rand() * 1_000_000);
    out.push(
      caseOf(`seeded-${i}`, {
        enabled: rand() < 0.85,
        normal_lane: rand() < 0.85,
        measured: rand() < 0.8,
        hold_bias: rand() < 0.4,
        in_range_non_underwater: rand() < 0.5,
        age_ms: Math.floor(rand() * 2_000_000),
        min_age_ms: Math.floor(rand() * 2_000_000),
        prev_peak_cents: prevPeak,
        current_cents: current,
        decay_bps: Math.floor(rand() * 10_001),
      }),
    );
  }
  return out;
}

function cases(): CaseSpec[] {
  return [
    ...leanPinCases(),
    ...gateCases(),
    ...boundaryCases(),
    ...fractionalBoundaryCases(),
    ...seededCases(),
  ];
}

export function buildFixture() {
  return cases().map((c) => {
    const row = feeDecayKernelRow(c);
    return {
      name: c.name,
      enabled: c.enabled,
      normal_lane: c.normal_lane,
      measured: c.measured,
      hold_bias: c.hold_bias,
      in_range_non_underwater: c.in_range_non_underwater,
      age_ms: c.age_ms,
      min_age_ms: c.min_age_ms,
      prev_peak_cents: c.prev_peak_cents,
      current_cents: c.current_cents,
      decay_bps: c.decay_bps,
      expected_peak_cents: row.peakCents,
      expected_fires: row.fires,
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
