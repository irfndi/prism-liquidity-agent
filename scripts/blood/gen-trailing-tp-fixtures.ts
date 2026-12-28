// Generates the Blood parity fixture table for the positive-PnL-floored
// trailing take-profit kernels (`native/blood/trailing_tp_kernels.blood`,
// family `trailing-tp`).
//
// Oracle: the frozen kernel rule in `scripts/blood/oracle-trailing-tp.ts`
// (`trailing_tp_armed` + `trailing_tp_fires`, Lean twins in
// `native/lean/PrismFormal/Kernels.lean`). Inputs are integer cents and basis
// points — the integer projection of `evaluateTrailingTakeProfit` in
// `engine/trailing-tp.ts`. Each row stores its inputs plus the frozen expected
// armed/exit verdicts.
//
// Regenerate with: bun run scripts/blood/gen-trailing-tp-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { trailingTpKernelRow, type TrailingTpKernelCase } from "./oracle-trailing-tp.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/trailing-tp-cases.json",
);

type CaseSpec = TrailingTpKernelCase;

const BASE: CaseSpec = {
  name: "",
  basis_usable: true,
  min_net_known: true,
  deposited_cents: 10_000,
  current_cents: 10_300,
  peak_cents: 10_500,
  activation_bps: 500,
  drop_bps: 200,
  min_net_cents: 0,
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
  // Concrete pins from Laws.lean (`trailing_tp_*`).
  return [
    caseOf("lean-armed-at-activation", { current_cents: 10_500, peak_cents: 10_000 }),
    caseOf("lean-armed-below-activation", { current_cents: 10_499, peak_cents: 10_000 }),
    caseOf("lean-armed-gap-up-uses-current", { current_cents: 10_600, peak_cents: 10_000 }),
    caseOf("lean-fires-at-trail-trigger", {}),
    caseOf("lean-holds-one-cent-above-trigger", { current_cents: 10_301 }),
    caseOf("lean-unarmed-never-fires", { peak_cents: 10_499 }),
    caseOf("lean-below-profit-floor-never-fires", {
      current_cents: 9_500,
      peak_cents: 10_600,
    }),
    caseOf("lean-break-even-never-fires", { current_cents: 10_000, peak_cents: 10_600 }),
    caseOf("lean-at-floor-fires-despite-deep-retrace", {
      current_cents: 10_010,
      peak_cents: 10_600,
    }),
    caseOf("lean-floor-dominates-trigger", {
      current_cents: 10_020,
      peak_cents: 10_500,
      drop_bps: 495,
    }),
    caseOf("lean-floor-exact-fires", {
      current_cents: 10_010,
      peak_cents: 10_500,
      drop_bps: 495,
    }),
    caseOf("lean-zero-activation-disabled", { activation_bps: 0 }),
    caseOf("lean-zero-drop-disabled", { drop_bps: 0 }),
    caseOf("lean-drop-equal-activation-disabled", { drop_bps: 500 }),
    caseOf("lean-drop-above-activation-disabled", { drop_bps: 501 }),
    caseOf("lean-unusable-basis-never-fires", { basis_usable: false }),
    caseOf("lean-unknown-min-net-never-fires", { min_net_known: false }),
    caseOf("lean-min-net-met-fires", { min_net_cents: 300 }),
    caseOf("lean-min-net-unmet-holds", { min_net_cents: 301 }),
    caseOf("lean-min-net-at-floor-met-fires", {
      current_cents: 10_010,
      peak_cents: 10_600,
      min_net_cents: 10,
    }),
    caseOf("lean-min-net-at-floor-unmet-holds", {
      current_cents: 10_010,
      peak_cents: 10_600,
      min_net_cents: 11,
    }),
  ];
}

function gateCases(): CaseSpec[] {
  return [
    caseOf("gate-basis-unusable-positive-peak", { basis_usable: false, peak_cents: 50_000 }),
    caseOf("gate-basis-unusable-zero-current", { basis_usable: false, current_cents: 0 }),
    caseOf("gate-min-net-unknown-positive-net", { min_net_known: false, current_cents: 12_000 }),
    caseOf("gate-activation-one-bps", { activation_bps: 1, drop_bps: 1, current_cents: 10_001 }),
    caseOf("gate-activation-one-bps-triggers", {
      activation_bps: 10,
      drop_bps: 1,
      current_cents: 10_090,
      peak_cents: 10_100,
    }),
    caseOf("gate-drop-one-bps-from-activation", {
      activation_bps: 10,
      drop_bps: 1,
      current_cents: 10_090,
      peak_cents: 10_100,
    }),
    caseOf("gate-high-activation-no-arm", {
      activation_bps: 5_000,
      drop_bps: 2_000,
      peak_cents: 14_999,
      current_cents: 14_000,
    }),
    caseOf("gate-high-activation-arm", {
      activation_bps: 5_000,
      drop_bps: 2_000,
      peak_cents: 15_000,
      current_cents: 13_000,
    }),
    caseOf("gate-low-deposited-cents", {
      deposited_cents: 1,
      current_cents: 2,
      peak_cents: 2,
      activation_bps: 5_000,
      drop_bps: 2_500,
    }),
  ];
}

function boundaryCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const deposits = [1, 99, 10_000, 1_000_000];
  const activations = [1, 10, 500, 2_500];
  for (const deposited of deposits) {
    for (const activation of activations) {
      const drop = activation > 1 ? Math.max(1, Math.floor(activation / 2)) : 1;
      const armThreshold = Math.ceil((deposited * (10_000 + activation)) / 10_000);
      for (const delta of [-1, 0, 1]) {
        const peak = armThreshold + delta;
        if (peak < 0) continue;
        // Current sits on the trail trigger for this peak.
        const trigger = Math.floor((peak * 10_000 - deposited * drop) / 10_000);
        for (const currentDelta of [-1, 0, 1]) {
          const current = trigger + currentDelta;
          if (current < 0) continue;
          out.push(
            caseOf(`arm-deposited${deposited}-act${activation}-poke${delta}-cur${currentDelta}`, {
              deposited_cents: deposited,
              current_cents: current,
              peak_cents: peak,
              activation_bps: activation,
              drop_bps: drop,
            }),
          );
        }
      }
      // Profit-floor boundary (±1 cent around the exact 10 bps floor).
      const floorThreshold = Math.ceil((deposited * 10_010) / 10_000);
      const peak = armThreshold + 100;
      for (const delta of [-1, 0, 1]) {
        const current = floorThreshold + delta;
        if (current < 0) continue;
        out.push(
          caseOf(`floor-deposited${deposited}-act${activation}-delta${delta}`, {
            deposited_cents: deposited,
            current_cents: current,
            peak_cents: peak,
            activation_bps: activation,
            drop_bps: drop,
          }),
        );
      }
    }
  }
  return out;
}

function minNetBoundaryCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  for (const deposited of [1, 100, 10_000, 250_000]) {
    for (const current of [deposited, deposited + 1, deposited + 50, deposited * 2]) {
      const net = current - deposited;
      for (const delta of [-1, 0, 1]) {
        const minNet = Math.max(0, net + delta);
        out.push(
          caseOf(`minnet-deposited${deposited}-current${current}-delta${delta}`, {
            deposited_cents: deposited,
            current_cents: current,
            peak_cents: Math.max(current, Math.ceil(deposited * 1.5)),
            activation_bps: 500,
            drop_bps: 200,
            min_net_cents: minNet,
          }),
        );
      }
    }
  }
  return out;
}

function seededCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const rand = seeded(0xfeed_7a11);
  for (let i = 0; i < 160; i += 1) {
    const deposited = Math.floor(rand() * 1_000_000) + 1;
    const activation = Math.floor(rand() * 1_000);
    const drop = Math.floor(rand() * 1_000);
    out.push(
      caseOf(`seeded-${i}`, {
        basis_usable: rand() < 0.9,
        min_net_known: rand() < 0.9,
        deposited_cents: deposited,
        current_cents: Math.floor(rand() * 2_000_000),
        peak_cents: Math.floor(rand() * 2_000_000),
        activation_bps: activation,
        drop_bps: drop,
        min_net_cents: Math.floor(rand() * 200_000),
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
    ...minNetBoundaryCases(),
    ...seededCases(),
  ];
}

export function buildFixture() {
  return cases().map((c) => {
    const row = trailingTpKernelRow(c);
    return {
      name: c.name,
      basis_usable: c.basis_usable,
      min_net_known: c.min_net_known,
      deposited_cents: c.deposited_cents,
      current_cents: c.current_cents,
      peak_cents: c.peak_cents,
      activation_bps: c.activation_bps,
      drop_bps: c.drop_bps,
      min_net_cents: c.min_net_cents,
      expected_armed: row.armed,
      expected_exit: row.exit,
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
