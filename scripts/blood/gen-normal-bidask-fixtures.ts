// Generates the Blood parity fixture table for the normal-lane below-spot
// one-sided BidAsk kernels (`native/blood/normal_bidask_kernels.blood`).
//
// Oracles:
// - `resolveNormalBelowSpotBidAskPlan` in `engine/normal-bidask-entry.ts`
// - `MIN_ENTRY_EMPTY_BIN_MARGIN` in `engine/entry-range-guard.ts`
// - `dipOffsetBinsForPct` in `engine/strategy-service.ts`
//
// Expected values are the TS oracle's plan (or null). The float log/round dip
// offset stays in the host projection: `binStep = binStepMilli / 1000`,
// `dipOffsetPct = dipOffsetPctMicros / 1_000_000`, and `dip_offset_bins` is
// stored in each row from `max(1, |dipOffsetBinsForPct|)` so the kernel is
// pure integer. `scripts/blood/parity-normal-bidask.ts` recomputes every
// expected value and the projected dip offset on each gate run (staleness
// check) and diffs the Blood output.
//
// The filled-position time-stop fields (`age_ms`, `max_hold_ms`, `filled`,
// `recovered_since_fill`, `expected_filled_timebox_exit`) sample every guard
// of `filledTimeboxExitFires` (`engine/normal-bidask-lifecycle.ts`); they are
// additive and never affect the deduplicated band-plan row set.
//
// Regenerate with: bun run scripts/blood/gen-normal-bidask-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../../engine/entry-range-guard.js";
import { filledTimeboxExitFires } from "../../engine/normal-bidask-lifecycle.js";
import { replayResolveNormalBelowSpotBidAskPlan as resolveNormalBelowSpotBidAskPlan } from "./oracle-replay-normal-bidask.js";
import { dipOffsetBinsForPct } from "../../engine/strategy-service.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/normal-bidask-cases.json",
);

interface NormalBidAskRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly is_major: boolean;
  readonly active_bin_id: number;
  readonly bin_step_milli: number;
  readonly dip_offset_pct_micros: number;
  readonly half_width_bins: number;
  readonly max_bins: number;
  readonly min_band_bins: number;
  readonly empty_margin_bins: number;
  readonly dip_offset_bins: number;
  readonly age_ms: number;
  readonly max_hold_ms: number;
  readonly filled: boolean;
  readonly recovered_since_fill: boolean;
  readonly expected_eligible: boolean;
  readonly expected_lower_bin_id: number | null;
  readonly expected_upper_bin_id: number | null;
  readonly expected_band_bins: number | null;
  readonly expected_filled_timebox_exit: boolean;
}

interface TimeboxScenario {
  readonly ageMs: number;
  readonly maxHoldMs: number;
  readonly filled: boolean;
  readonly recoveredSinceFill: boolean;
}

const HOUR_MS = 3_600_000;
const SIX_HOURS_MS = 6 * HOUR_MS;

/**
 * Sampled filled-timebox inputs. Cycles over every guard so each branch shows
 * up across the committed rows: default-off, unfilled, recovered, exact
 * boundary, one millisecond early, and the older unrecovered fire.
 */
const TIMEBOX_SCENARIOS: ReadonlyArray<TimeboxScenario> = [
  { ageMs: 7 * HOUR_MS, maxHoldMs: 0, filled: true, recoveredSinceFill: false },
  { ageMs: 7 * HOUR_MS, maxHoldMs: SIX_HOURS_MS, filled: false, recoveredSinceFill: false },
  { ageMs: 7 * HOUR_MS, maxHoldMs: SIX_HOURS_MS, filled: true, recoveredSinceFill: true },
  { ageMs: SIX_HOURS_MS, maxHoldMs: SIX_HOURS_MS, filled: true, recoveredSinceFill: false },
  { ageMs: SIX_HOURS_MS - 1, maxHoldMs: SIX_HOURS_MS, filled: true, recoveredSinceFill: false },
  { ageMs: 24 * HOUR_MS, maxHoldMs: SIX_HOURS_MS, filled: true, recoveredSinceFill: false },
];

/** Explicit branch coverage on named Lean pins (those always survive dedupe). */
const TIMEBOX_BY_NAME = new Map<string, TimeboxScenario>([
  ["lean-default-plan", TIMEBOX_SCENARIOS[0]!],
  ["lean-negative-active-bin", TIMEBOX_SCENARIOS[1]!],
  ["lean-zero-active-bin", TIMEBOX_SCENARIOS[2]!],
  ["lean-band-clamped-to-max-minus-one", TIMEBOX_SCENARIOS[3]!],
  ["lean-max-bins-two-clamps-band-to-one", TIMEBOX_SCENARIOS[4]!],
  ["lean-half-width-one-floor-restores-depth", TIMEBOX_SCENARIOS[5]!],
  ["lean-wide-half-width-120", TIMEBOX_SCENARIOS[1]!],
  [
    "lean-live-34-bin-full-width-60",
    { ageMs: 1, maxHoldMs: 1, filled: true, recoveredSinceFill: false },
  ],
]);

let timeboxIndex = 0;

function timeboxFor(name: string): TimeboxScenario {
  const scenario =
    TIMEBOX_BY_NAME.get(name) ?? TIMEBOX_SCENARIOS[timeboxIndex % TIMEBOX_SCENARIOS.length]!;
  timeboxIndex += 1;
  return scenario;
}

interface CaseInput {
  readonly enabled: boolean;
  readonly isMajor: boolean;
  readonly activeBinId: number;
  readonly binStepMilli: number;
  readonly dipOffsetPctMicros: number;
  readonly halfWidthBins: number;
  readonly maxBins: number;
  readonly minBandBins: number;
}

const rows: NormalBidAskRow[] = [];

function projectDipOffset(binStepMilli: number, dipOffsetPctMicros: number): number {
  const rawDipBins = Math.abs(
    dipOffsetBinsForPct(binStepMilli / 1_000, dipOffsetPctMicros / 1_000_000),
  );
  return Math.max(1, Number.isFinite(rawDipBins) ? rawDipBins : 1);
}

function planFor(name: string, input: CaseInput, dipOffsetBins: number) {
  const plan = resolveNormalBelowSpotBidAskPlan({
    activeBinId: input.activeBinId,
    binStep: input.binStepMilli / 1_000,
    halfWidthBins: input.halfWidthBins,
    dipOffsetPct: input.dipOffsetPctMicros / 1_000_000,
    maxBins: input.maxBins,
    minBandBins: input.minBandBins,
    isMajor: input.isMajor,
    enabled: input.enabled,
  });
  const planDrifted =
    plan !== null &&
    (plan.dipOffsetBins !== dipOffsetBins ||
      plan.strategySpec !== "bidask" ||
      plan.forceSingleSided !== "y");
  if (planDrifted) {
    throw new Error(`${name}: plan shape drifted from projected dip / bidask / forced-y`);
  }
  return plan;
}

function addCase(name: string, input: CaseInput): void {
  const dipOffsetBins = projectDipOffset(input.binStepMilli, input.dipOffsetPctMicros);
  const plan = planFor(name, input, dipOffsetBins);
  const timebox = timeboxFor(name);
  const timeboxExit = filledTimeboxExitFires({
    ageMs: timebox.ageMs,
    maxHoldMs: timebox.maxHoldMs,
    filled: timebox.filled,
    recoveredSinceFill: timebox.recoveredSinceFill,
  });
  rows.push({
    name,
    enabled: input.enabled,
    is_major: input.isMajor,
    active_bin_id: input.activeBinId,
    bin_step_milli: input.binStepMilli,
    dip_offset_pct_micros: input.dipOffsetPctMicros,
    half_width_bins: input.halfWidthBins,
    max_bins: input.maxBins,
    min_band_bins: input.minBandBins,
    empty_margin_bins: MIN_ENTRY_EMPTY_BIN_MARGIN,
    dip_offset_bins: dipOffsetBins,
    age_ms: timebox.ageMs,
    max_hold_ms: timebox.maxHoldMs,
    filled: timebox.filled,
    recovered_since_fill: timebox.recoveredSinceFill,
    expected_eligible: plan !== null,
    expected_lower_bin_id: plan?.lowerBinId ?? null,
    expected_upper_bin_id: plan?.upperBinId ?? null,
    expected_band_bins: plan?.bandBins ?? null,
    expected_filled_timebox_exit: timeboxExit,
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

const BASE = {
  enabled: true,
  isMajor: false,
  activeBinId: 5_000,
  binStepMilli: 100_000,
  dipOffsetPctMicros: 30_000,
  halfWidthBins: 20,
  maxBins: 70,
  minBandBins: 60,
} as const;

// ─── Lean concrete pins (`normal_bidask_*` in Laws.lean) ────────────────────

addCase("lean-default-plan", BASE);
addCase("lean-negative-active-bin", { ...BASE, activeBinId: -450 });
addCase("lean-zero-active-bin", { ...BASE, activeBinId: 0 });
addCase("lean-band-clamped-to-max-minus-one", { ...BASE, halfWidthBins: 99, maxBins: 70 });
addCase("lean-max-bins-two-clamps-band-to-one", { ...BASE, maxBins: 2, halfWidthBins: 20 });
addCase("lean-half-width-one-floor-restores-depth", { ...BASE, halfWidthBins: 1 });
addCase("lean-wide-half-width-120", { ...BASE, halfWidthBins: 120, maxBins: 140 });
addCase("lean-live-34-bin-full-width-60", {
  ...BASE,
  halfWidthBins: 34,
  dipOffsetPctMicros: 80_000,
});
addCase("lean-adaptive-shrunk-15-bin-floor-60", {
  ...BASE,
  halfWidthBins: 15,
  dipOffsetPctMicros: 80_000,
});
addCase("lean-min-band-zero-invalid", { ...BASE, minBandBins: 0 });
addCase("lean-deep-dip-25pct", { ...BASE, dipOffsetPctMicros: 250_000 });
addCase("lean-shallow-dip-0.1pct", { ...BASE, dipOffsetPctMicros: 1_000 });
addCase("lean-bin-step-1", { ...BASE, binStepMilli: 1_000 });
addCase("lean-bin-step-250", { ...BASE, binStepMilli: 250_000 });
addCase("lean-bin-step-fractional-100.5", { ...BASE, binStepMilli: 100_500 });
addCase("lean-disabled", { ...BASE, enabled: false });
addCase("lean-major-pair", { ...BASE, isMajor: true });
addCase("lean-zero-bin-step", { ...BASE, binStepMilli: 0 });
addCase("lean-zero-dip-pct", { ...BASE, dipOffsetPctMicros: 0 });
addCase("lean-dip-pct-one-invalid", { ...BASE, dipOffsetPctMicros: 1_000_000 });
addCase("lean-dip-pct-above-one-invalid", { ...BASE, dipOffsetPctMicros: 1_500_000 });
addCase("lean-zero-half-width", { ...BASE, halfWidthBins: 0 });
addCase("lean-max-bins-zero", { ...BASE, maxBins: 0 });
addCase("lean-max-bins-one", { ...BASE, maxBins: 1 });

// ─── Invalid-input matrix ───────────────────────────────────────────────────

for (const enabled of [false, true]) {
  for (const isMajor of [false, true]) {
    for (const binStepMilli of [0, 100_000]) {
      for (const dipOffsetPctMicros of [0, 1_000_000]) {
        for (const halfWidthBins of [0, 20]) {
          for (const maxBins of [1, 70]) {
            for (const minBandBins of [0, 60]) {
              addCase(
                `invalid-e${enabled ? 1 : 0}-m${isMajor ? 1 : 0}-bs${binStepMilli}-dip${dipOffsetPctMicros}-hw${halfWidthBins}-mb${maxBins}-min${minBandBins}`,
                {
                  enabled,
                  isMajor,
                  activeBinId: 5_000,
                  binStepMilli,
                  dipOffsetPctMicros,
                  halfWidthBins,
                  maxBins,
                  minBandBins,
                },
              );
            }
          }
        }
      }
    }
  }
}

// ─── Valid-geometry grid ────────────────────────────────────────────────────

for (const enabled of [false, true]) {
  for (const isMajor of [false, true]) {
    for (const binStepMilli of [1_000, 100_000, 250_000]) {
      for (const dipOffsetPctMicros of [1_000, 30_000, 120_000, 500_000]) {
        for (const halfWidthBins of [1, 10, 20, 99, 120]) {
          for (const maxBins of [2, 3, 70, 140]) {
            for (const minBandBins of [1, 60]) {
              for (const activeBinId of [-450, 0, 5_000]) {
                addCase(
                  `grid-e${enabled ? 1 : 0}-m${isMajor ? 1 : 0}-bs${binStepMilli}-dip${dipOffsetPctMicros}-hw${halfWidthBins}-mb${maxBins}-min${minBandBins}-a${activeBinId}`,
                  {
                    enabled,
                    isMajor,
                    activeBinId,
                    binStepMilli,
                    dipOffsetPctMicros,
                    halfWidthBins,
                    maxBins,
                    minBandBins,
                  },
                );
              }
            }
          }
        }
      }
    }
  }
}

// ─── Seeded sweep ───────────────────────────────────────────────────────────

const rand = seeded(0xb1da5);
const binSteps = [1_000, 4_000, 10_000, 25_000, 100_000, 200_000, 250_000];
const dipMicros = [500, 1_000, 10_000, 30_000, 50_000, 120_000, 250_000, 500_000];
for (let i = 0; i < 180; i += 1) {
  addCase(`seeded-${i}`, {
    enabled: rand() >= 0.15,
    isMajor: rand() < 0.15,
    activeBinId: Math.floor(rand() * 20_001) - 10_000,
    binStepMilli: binSteps[Math.floor(rand() * binSteps.length)]!,
    dipOffsetPctMicros: dipMicros[Math.floor(rand() * dipMicros.length)]!,
    halfWidthBins: Math.floor(rand() * 130) + 1,
    maxBins: Math.floor(rand() * 139) + 2,
    minBandBins: Math.floor(rand() * 69) + 1,
  });
}

function eligibilityClass(r: NormalBidAskRow): string {
  if (!r.enabled) return "disabled";
  if (r.is_major) return "major";
  if (r.bin_step_milli <= 0) return "bin-step";
  if (r.half_width_bins < 1) return "half-width";
  if (r.max_bins < 2) return "max-bins";
  if (r.min_band_bins < 1) return "min-band-bins";
  if (r.dip_offset_pct_micros >= 1_000_000) return "dip-pct";
  if (r.empty_margin_bins < 1) return "empty-margin";
  if (r.dip_offset_bins < 1) return "dip-bins";
  return "eligible";
}

function behaviorSignature(r: NormalBidAskRow): string {
  return JSON.stringify([
    eligibilityClass(r),
    r.expected_eligible,
    r.expected_lower_bin_id,
    r.expected_upper_bin_id,
    r.expected_band_bins,
  ]);
}

const seen = new Set<string>();
const cases = rows.filter((row) => {
  const signature = behaviorSignature(row);
  if (seen.has(signature)) return false;
  seen.add(signature);
  return true;
});

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases }, null, 2)}\n`, "utf8");
process.stderr.write(`normal-bidask fixture: ${cases.length} rows\n`);
