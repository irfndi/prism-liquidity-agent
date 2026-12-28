// Generates the Blood parity fixture table for the launch-mode exit kernels
// (`native/blood/launch_exit_kernels.blood`, family `launch-exit`).
//
// Oracle: the frozen kernel rule in `scripts/blood/oracle-launch-exit.ts`
// (five independent rules, first hit wins: timebox > volume-decay > drawdown >
// fee-il > stale-no-fee; Lean twins in `native/lean/PrismFormal/Kernels.lean`).
// Inputs are integer cents/bps/ms projections of `launchPositionExit`
// (`engine/blood-launch-exit-kernels.ts`). Each row stores its inputs plus the
// frozen expected reason code and EXIT verdict.
//
// Regenerate with: bun run scripts/blood/gen-launch-exit-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { launchExitKernelRow, type LaunchExitKernelCase } from "./oracle-launch-exit.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/launch-exit-cases.json",
);

const NOW = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

type CaseSpec = LaunchExitKernelCase;

const BASE: CaseSpec = {
  name: "",
  peak_fees_known: true,
  current_fees_known: true,
  drawdown_peak_known: true,
  fee_il_exit_fires: false,
  stale_out_of_range: false,
  stale_fees_fresh: false,
  now_ms: NOW,
  created_at_ms: NOW - HOUR_MS,
  timebox_ms: 6 * HOUR_MS,
  peak_fees_cents: 10_000,
  current_fees_cents: 2_000,
  volume_decay_bps: 1_000,
  peak_value_cents: 10_000,
  current_value_cents: 10_000,
  drawdown_bps: 2_500,
  stale_oor_since_ms: 0,
  stale_exit_minutes: 20,
};

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  ...BASE,
  name,
  ...patch,
});

/** Stale-no-fee recipe: no fee peak (so volume-decay cannot preempt), zero
 *  dust fees, known fresh fees, out of range for the exact threshold. */
function staleCase(name: string, patch: Partial<CaseSpec>): CaseSpec {
  return caseOf(name, {
    peak_fees_known: false,
    current_fees_cents: 0,
    stale_out_of_range: true,
    stale_fees_fresh: true,
    stale_oor_since_ms: NOW - 20 * MINUTE_MS,
    ...patch,
  });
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

function leanPinCases(): CaseSpec[] {
  return [
    caseOf("healthy-hold", {}),
    caseOf("timebox-fires", { created_at_ms: NOW - 6 * HOUR_MS }),
    caseOf("timebox-past", { created_at_ms: NOW - 7 * HOUR_MS }),
    // Laws: strict volume-decay threshold, equality holds.
    caseOf("volume-decay-at-threshold-holds", {
      peak_fees_cents: 10_000,
      current_fees_cents: 1_000,
      volume_decay_bps: 1_000,
    }),
    caseOf("volume-decay-below-threshold-fires", {
      peak_fees_cents: 10_000,
      current_fees_cents: 999,
      volume_decay_bps: 1_000,
    }),
    // Laws: drawdown is inclusive at the threshold.
    caseOf("drawdown-at-threshold-fires", {
      peak_value_cents: 10_000,
      current_value_cents: 7_500,
      drawdown_bps: 2_500,
    }),
    caseOf("drawdown-above-threshold-holds", {
      peak_value_cents: 10_000,
      current_value_cents: 7_501,
      drawdown_bps: 2_500,
    }),
    caseOf("fee-il-verdict-fires", { fee_il_exit_fires: true }),
    staleCase("stale-no-fee-fires", {}),
    staleCase("stale-no-fee-one-ms-short", { stale_oor_since_ms: NOW - 20 * MINUTE_MS + 1 }),
    caseOf("never-fires-when-all-rules-quiet", {
      created_at_ms: NOW - HOUR_MS,
      peak_fees_known: false,
      current_fees_known: false,
      drawdown_peak_known: false,
      fee_il_exit_fires: false,
      stale_out_of_range: false,
    }),
  ];
}

function priorityCases(): CaseSpec[] {
  const all = {
    created_at_ms: NOW - 10 * HOUR_MS,
    peak_fees_cents: 10_000,
    current_fees_cents: 0,
    peak_value_cents: 10_000,
    current_value_cents: 100,
    fee_il_exit_fires: true,
    stale_out_of_range: true,
    stale_fees_fresh: true,
    stale_oor_since_ms: NOW - 45 * MINUTE_MS,
  };
  return [
    caseOf("priority-timebox-beats-all", all),
    caseOf("priority-volume-decay-beats-drawdown-feeil-stale", {
      ...all,
      created_at_ms: NOW - HOUR_MS,
    }),
    caseOf("priority-drawdown-beats-feeil-stale", {
      ...all,
      created_at_ms: NOW - HOUR_MS,
      current_fees_cents: 2_000,
      peak_fees_known: false,
    }),
    caseOf("priority-fee-il-beats-stale", {
      ...all,
      created_at_ms: NOW - HOUR_MS,
      current_fees_cents: 2_000,
      peak_fees_known: false,
      current_value_cents: 10_000,
    }),
    staleCase("priority-stale-last-resort", {}),
  ];
}

function timeboxCases(): CaseSpec[] {
  return [
    caseOf("timebox-one-ms-before", { created_at_ms: NOW - 6 * HOUR_MS + 1 }),
    caseOf("timebox-exact", { created_at_ms: NOW - 6 * HOUR_MS }),
    caseOf("timebox-one-ms-after", { created_at_ms: NOW - 6 * HOUR_MS - 1 }),
    caseOf("timebox-zero-duration-now-open", { created_at_ms: NOW, timebox_ms: 0 }),
    caseOf("timebox-zero-duration-clock-before-open", {
      created_at_ms: NOW + 1,
      timebox_ms: 0,
    }),
    caseOf("timebox-clock-before-open", { created_at_ms: NOW + 1 }),
    caseOf("timebox-young-one-hour", { created_at_ms: NOW - HOUR_MS }),
    caseOf("timebox-long-window", {
      created_at_ms: NOW - 24 * HOUR_MS,
      timebox_ms: 24 * HOUR_MS,
    }),
  ];
}

function volumeDecayCases(): CaseSpec[] {
  const out: CaseSpec[] = [
    caseOf("volume-unknown-peak", { peak_fees_known: false, current_fees_cents: 0 }),
    caseOf("volume-unknown-current", { current_fees_known: false, current_fees_cents: 0 }),
    caseOf("volume-unknown-both", {
      peak_fees_known: false,
      current_fees_known: false,
    }),
    caseOf("volume-zero-peak", { peak_fees_cents: 0, current_fees_cents: 0 }),
    caseOf("volume-zero-bps-never-fires", {
      peak_fees_cents: 10_000,
      current_fees_cents: 0,
      volume_decay_bps: 0,
    }),
    caseOf("volume-full-bps-any-drop-fires", {
      peak_fees_cents: 10_000,
      current_fees_cents: 9_999,
      volume_decay_bps: 10_000,
    }),
    caseOf("volume-full-bps-equal-holds", {
      peak_fees_cents: 10_000,
      current_fees_cents: 10_000,
      volume_decay_bps: 10_000,
    }),
    caseOf("volume-current-zero-fires", {
      peak_fees_cents: 1,
      current_fees_cents: 0,
      volume_decay_bps: 1,
    }),
    caseOf("volume-current-above-peak-holds", {
      peak_fees_cents: 10_000,
      current_fees_cents: 50_000,
      volume_decay_bps: 2_500,
    }),
  ];
  const peaks = [1, 2, 99, 100, 10_000, 123_457];
  const bpsGrid = [0, 1, 1_000, 2_500, 5_000, 10_000];
  for (const peak of peaks) {
    for (const bps of bpsGrid) {
      const floor = Math.floor((peak * bps) / 10_000);
      for (const delta of [-1, 0, 1]) {
        const current = floor + delta;
        if (current < 0) continue;
        out.push(
          caseOf(`volume-boundary-peak${peak}-bps${bps}-delta${delta}`, {
            peak_fees_cents: peak,
            current_fees_cents: current,
            volume_decay_bps: bps,
          }),
        );
      }
    }
  }
  return out;
}

function drawdownCases(): CaseSpec[] {
  const out: CaseSpec[] = [
    caseOf("drawdown-peak-unknown", {
      drawdown_peak_known: false,
      current_value_cents: 10,
    }),
    caseOf("drawdown-zero-bps-disabled", {
      drawdown_bps: 0,
      current_value_cents: 10,
    }),
    caseOf("drawdown-above-10000-bps-fails-closed", {
      drawdown_bps: 10_001,
      current_value_cents: 0,
    }),
    caseOf("drawdown-full-bps-zero-value-fires", {
      drawdown_bps: 10_000,
      peak_value_cents: 10_000,
      current_value_cents: 0,
    }),
    caseOf("drawdown-full-bps-one-cent-holds", {
      drawdown_bps: 10_000,
      peak_value_cents: 10_000,
      current_value_cents: 1,
    }),
    caseOf("drawdown-current-above-peak-holds", {
      peak_value_cents: 10_000,
      current_value_cents: 20_000,
      drawdown_bps: 2_500,
    }),
  ];
  const peaks = [1, 100, 10_000, 123_457];
  const bpsGrid = [0, 1, 2_500, 5_000, 10_000];
  for (const peak of peaks) {
    for (const bps of bpsGrid) {
      if (bps === 0) continue;
      const threshold = Math.floor((peak * (10_000 - bps)) / 10_000);
      for (const delta of [-1, 0, 1]) {
        const current = threshold + delta;
        if (current < 0) continue;
        out.push(
          caseOf(`drawdown-boundary-peak${peak}-bps${bps}-delta${delta}`, {
            peak_value_cents: peak,
            current_value_cents: current,
            drawdown_bps: bps,
          }),
        );
      }
    }
  }
  return out;
}

function staleCases(): CaseSpec[] {
  return [
    staleCase("stale-exact-threshold", {}),
    staleCase("stale-past-threshold", { stale_oor_since_ms: NOW - 20 * MINUTE_MS - 1 }),
    staleCase("stale-one-minute", {
      stale_exit_minutes: 1,
      stale_oor_since_ms: NOW - MINUTE_MS,
    }),
    staleCase("stale-one-minute-short", {
      stale_exit_minutes: 1,
      stale_oor_since_ms: NOW - MINUTE_MS + 1,
    }),
    staleCase("stale-max-minutes", {
      stale_exit_minutes: 240,
      stale_oor_since_ms: NOW - 240 * MINUTE_MS,
    }),
    staleCase("stale-disabled-zero-minutes", { stale_exit_minutes: 0 }),
    staleCase("stale-in-range", { stale_out_of_range: false }),
    staleCase("stale-fees-not-fresh", { stale_fees_fresh: false }),
    staleCase("stale-fees-unknown", { current_fees_known: false }),
    staleCase("stale-zero-fee-cents", { current_fees_cents: 0 }),
    staleCase("stale-at-dust-floor", { current_fees_cents: 1 }),
    staleCase("stale-above-dust-floor", { current_fees_cents: 2 }),
    staleCase("stale-healthy-fees", { current_fees_cents: 500 }),
    staleCase("stale-oor-since-in-future", { stale_oor_since_ms: NOW + 1 }),
  ];
}

function overflowCases(): CaseSpec[] {
  const big = 5_000_000_000_000_000;
  return [
    caseOf("overflow-volume-large", {
      peak_fees_cents: big,
      current_fees_cents: big / 4,
      volume_decay_bps: 2_500,
    }),
    caseOf("overflow-volume-large-below", {
      peak_fees_cents: big,
      current_fees_cents: big / 4 - 1,
      volume_decay_bps: 2_500,
    }),
    caseOf("overflow-drawdown-large", {
      peak_value_cents: big,
      current_value_cents: (big * 3) / 4,
      drawdown_bps: 2_500,
    }),
    caseOf("overflow-drawdown-large-above", {
      peak_value_cents: big,
      current_value_cents: (big * 3) / 4 + 1,
      drawdown_bps: 2_500,
    }),
    staleCase("overflow-stale-large-duration", {
      stale_oor_since_ms: 0,
      now_ms: 1_000_000_000_000_000,
      stale_exit_minutes: 240,
    }),
  ];
}

function seededCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  const rand = seeded(0x1a0c4e8);
  for (let i = 0; i < 160; i += 1) {
    const peakValue = Math.floor(rand() * 1_000_000);
    const oorAge = Math.floor(rand() * 3_000_000);
    out.push(
      caseOf(`seeded-${i}`, {
        peak_fees_known: rand() < 0.8,
        current_fees_known: rand() < 0.8,
        drawdown_peak_known: rand() < 0.8,
        fee_il_exit_fires: rand() < 0.15,
        stale_out_of_range: rand() < 0.4,
        stale_fees_fresh: rand() < 0.6,
        now_ms: NOW,
        created_at_ms: NOW - Math.floor(rand() * 8 * HOUR_MS),
        timebox_ms: Math.floor(rand() * 8 * HOUR_MS),
        peak_fees_cents: Math.floor(rand() * 1_000_000),
        current_fees_cents: Math.floor(rand() * 1_000_000),
        volume_decay_bps: Math.floor(rand() * 10_001),
        peak_value_cents: peakValue,
        current_value_cents: Math.floor(rand() * 1_000_000),
        drawdown_bps: Math.floor(rand() * 10_001),
        stale_oor_since_ms: Math.max(0, NOW - oorAge),
        stale_exit_minutes: Math.floor(rand() * 61),
      }),
    );
  }
  return out;
}

function cases(): CaseSpec[] {
  return [
    ...leanPinCases(),
    ...priorityCases(),
    ...timeboxCases(),
    ...volumeDecayCases(),
    ...drawdownCases(),
    ...staleCases(),
    ...overflowCases(),
    ...seededCases(),
  ];
}

export function buildFixture() {
  return cases().map((c) => {
    const row = launchExitKernelRow(c);
    return {
      name: c.name,
      peak_fees_known: c.peak_fees_known,
      current_fees_known: c.current_fees_known,
      drawdown_peak_known: c.drawdown_peak_known,
      fee_il_exit_fires: c.fee_il_exit_fires,
      stale_out_of_range: c.stale_out_of_range,
      stale_fees_fresh: c.stale_fees_fresh,
      now_ms: c.now_ms,
      created_at_ms: c.created_at_ms,
      timebox_ms: c.timebox_ms,
      peak_fees_cents: c.peak_fees_cents,
      current_fees_cents: c.current_fees_cents,
      volume_decay_bps: c.volume_decay_bps,
      peak_value_cents: c.peak_value_cents,
      current_value_cents: c.current_value_cents,
      drawdown_bps: c.drawdown_bps,
      stale_oor_since_ms: c.stale_oor_since_ms,
      stale_exit_minutes: c.stale_exit_minutes,
      expected_reason: row.reason,
      expected_exit: row.exit,
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
