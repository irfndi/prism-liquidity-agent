// Generates the Blood parity fixture table for the repeated-tremor bounce-exit
// kernels (`native/blood/tremor_exit_kernels.blood`).
//
// Oracle: `evaluateTremorStep` in `engine/tremor-exit.ts`. The shared
// projection in `scripts/blood/tremor-exit-projection.ts` mirrors the TS
// `normalizeConfig` and asserts the normalized integer config reproduces the
// raw-config verdict; `scripts/blood/parity-tremor-exit.ts` re-derives every
// projection and expected value on each gate run.
//
// Regenerate with: bun run scripts/blood/gen-tremor-exit-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  TREMOR_WINDOW_MS,
  tremorExpectation,
  tsVerdictForRow,
  type InvalidInputKind,
  type TremorCaseRow,
} from "./tremor-exit-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/tremor-exit-cases.json",
);

interface PriorInput {
  readonly timestamps: readonly number[];
  readonly inDip: boolean;
  readonly severeKnown: boolean;
  readonly severeHitAt: number;
  readonly hasRecovered: boolean;
}

interface CaseInput {
  readonly minDropsRaw: number | null;
  readonly dropPct: number | null;
  readonly bouncePct: number | null;
  readonly pnlBps: number;
  readonly invalidInput?: InvalidInputKind;
  readonly nowMs: number;
  readonly prior: PriorInput;
}

const rows: TremorCaseRow[] = [];

const EMPTY_PRIOR: PriorInput = {
  timestamps: [],
  inDip: false,
  severeKnown: false,
  severeHitAt: 0,
  hasRecovered: false,
};

const T0 = 1_000_000_000;
const MIN = 60_000;
const DEFAULT_DROP = 0.05;
const DEFAULT_BOUNCE = 0.025;

function addCase(name: string, input: CaseInput): void {
  const invalidInput = input.invalidInput ?? "none";
  const base = {
    name,
    invalid_input: invalidInput,
    min_drops_raw: input.minDropsRaw,
    drop_pct: input.dropPct,
    bounce_pct: input.bouncePct,
    pnl_bps: input.pnlBps,
    now_ms: input.nowMs,
    prior_timestamps_ms: input.prior.timestamps,
    prior_in_dip: input.prior.inDip,
    prior_severe_known: input.prior.severeKnown,
    prior_severe_hit_at_ms: input.prior.severeHitAt,
    prior_has_recovered_since_arm: input.prior.hasRecovered,
  };
  const expectation = tremorExpectation(base);
  rows.push({
    ...base,
    valid: expectation.valid,
    min_drops: expectation.config.min_drops,
    window_ms: TREMOR_WINDOW_MS,
    drop_bps: expectation.config.drop_bps,
    severe_drop_bps: expectation.config.severe_drop_bps,
    rearm_bps: expectation.config.rearm_bps,
    bounce_exit_bps: expectation.config.bounce_exit_bps,
    rebreak_bps: expectation.config.rebreak_bps,
    expected_exit: expectation.exit,
    expected_reason: expectation.reason,
    expected_tremor_count: expectation.tremorCount,
    expected_armed: expectation.armed,
    expected_next_timestamps_ms: expectation.nextTimestampsMs,
    expected_next_in_dip: expectation.nextInDip,
    expected_next_severe_known: expectation.nextSevereKnown,
    expected_next_severe_hit_at_ms: expectation.nextSevereHitAtMs,
    expected_next_has_recovered_since_arm: expectation.nextHasRecoveredSinceArm,
  });
}

function addSequence(
  name: string,
  config: {
    readonly minDropsRaw: number | null;
    readonly dropPct: number | null;
    readonly bouncePct: number | null;
  },
  steps: ReadonlyArray<{ readonly pnlBps: number; readonly nowMs: number }>,
): void {
  let prior: PriorInput = EMPTY_PRIOR;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]!;
    const caseName = `${name}-step${i + 1}`;
    addCase(caseName, {
      minDropsRaw: config.minDropsRaw,
      dropPct: config.dropPct,
      bouncePct: config.bouncePct,
      pnlBps: step.pnlBps,
      nowMs: step.nowMs,
      prior,
    });
    const base = {
      invalid_input: "none" as const,
      min_drops_raw: config.minDropsRaw,
      drop_pct: config.dropPct,
      bounce_pct: config.bouncePct,
      pnl_bps: step.pnlBps,
      now_ms: step.nowMs,
      prior_timestamps_ms: prior.timestamps,
      prior_in_dip: prior.inDip,
      prior_severe_known: prior.severeKnown,
      prior_severe_hit_at_ms: prior.severeHitAt,
      prior_has_recovered_since_arm: prior.hasRecovered,
    };
    const verdict = tsVerdictForRow(base);
    prior = {
      timestamps: verdict.state.tremorTimestampsMs,
      inDip: verdict.state.inDip,
      severeKnown: verdict.state.severeHitAtMs !== null,
      severeHitAt: verdict.state.severeHitAtMs ?? 0,
      hasRecovered: verdict.state.hasRecoveredSinceArm,
    };
  }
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

// ─── Lean concrete pins (`tremor_step_*` in Laws.lean) ──────────────────────

const DEFAULT_CONFIG = {
  minDropsRaw: 2,
  dropPct: DEFAULT_DROP,
  bouncePct: DEFAULT_BOUNCE,
} as const;

addSequence("lean-help-sol", DEFAULT_CONFIG, [
  { pnlBps: -750, nowMs: T0 },
  { pnlBps: -780, nowMs: T0 + 3 * MIN },
  { pnlBps: -760, nowMs: T0 + 15 * MIN },
  { pnlBps: -200, nowMs: T0 + 21 * MIN },
]);

addSequence("lean-prolonged-dip", DEFAULT_CONFIG, [
  { pnlBps: -600, nowMs: T0 },
  { pnlBps: -620, nowMs: T0 + 30_000 },
  { pnlBps: -700, nowMs: T0 + 60_000 },
  { pnlBps: -300, nowMs: T0 + 120_000 },
  { pnlBps: -600, nowMs: T0 + 180_000 },
  { pnlBps: -200, nowMs: T0 + 240_000 },
]);

addSequence(
  "lean-severe-min-three",
  { minDropsRaw: 3, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  [
    { pnlBps: -750, nowMs: T0 },
    { pnlBps: -200, nowMs: T0 + MIN },
  ],
);

addSequence("lean-rebreak-recovery", DEFAULT_CONFIG, [
  { pnlBps: -600, nowMs: T0 },
  { pnlBps: -300, nowMs: T0 + MIN },
  { pnlBps: -600, nowMs: T0 + 2 * MIN },
  { pnlBps: -300, nowMs: T0 + 3 * MIN },
  { pnlBps: -600, nowMs: T0 + 4 * MIN },
]);

addSequence("lean-rebreak-third-dip", DEFAULT_CONFIG, [
  { pnlBps: -600, nowMs: T0 },
  { pnlBps: -300, nowMs: T0 + MIN },
  { pnlBps: -600, nowMs: T0 + 2 * MIN },
  { pnlBps: -300, nowMs: T0 + 3 * MIN },
  { pnlBps: -500, nowMs: T0 + 4 * MIN },
]);

addSequence("lean-bounce-ceiling", DEFAULT_CONFIG, [
  { pnlBps: -750, nowMs: T0 },
  { pnlBps: -251, nowMs: T0 + MIN },
  { pnlBps: -250, nowMs: T0 + 2 * MIN },
]);

addSequence("lean-window-prune", DEFAULT_CONFIG, [
  { pnlBps: -600, nowMs: T0 },
  { pnlBps: -300, nowMs: T0 + MIN },
  { pnlBps: -600, nowMs: T0 + TREMOR_WINDOW_MS + MIN },
]);

addSequence("lean-severe-anchor-expiry", DEFAULT_CONFIG, [
  { pnlBps: -750, nowMs: T0 },
  { pnlBps: -200, nowMs: T0 + TREMOR_WINDOW_MS + 1 },
]);

addCase("lean-invalid-pnl-fails-closed", {
  ...DEFAULT_CONFIG,
  pnlBps: 0,
  invalidInput: "pnl",
  nowMs: T0 + MIN,
  prior: {
    timestamps: [T0],
    inDip: true,
    severeKnown: true,
    severeHitAt: T0,
    hasRecovered: false,
  },
});
addCase("lean-invalid-now-fails-closed", {
  ...DEFAULT_CONFIG,
  pnlBps: -750,
  invalidInput: "now",
  nowMs: T0 + MIN,
  prior: {
    timestamps: [T0],
    inDip: true,
    severeKnown: true,
    severeHitAt: T0,
    hasRecovered: false,
  },
});
addCase("lean-min-drops-zero-disabled", {
  minDropsRaw: 0,
  dropPct: DEFAULT_DROP,
  bouncePct: DEFAULT_BOUNCE,
  pnlBps: -750,
  nowMs: T0,
  prior: EMPTY_PRIOR,
});
addCase("lean-min-drops-negative-disabled", {
  minDropsRaw: -1,
  dropPct: DEFAULT_DROP,
  bouncePct: DEFAULT_BOUNCE,
  pnlBps: -750,
  nowMs: T0,
  prior: EMPTY_PRIOR,
});
addCase("lean-min-drops-null-disabled", {
  minDropsRaw: null,
  dropPct: DEFAULT_DROP,
  bouncePct: DEFAULT_BOUNCE,
  pnlBps: -750,
  nowMs: T0,
  prior: EMPTY_PRIOR,
});
addCase("lean-disabled-keeps-prior-state", {
  minDropsRaw: 0,
  dropPct: DEFAULT_DROP,
  bouncePct: DEFAULT_BOUNCE,
  pnlBps: -200,
  nowMs: T0 + MIN,
  prior: {
    timestamps: [T0],
    inDip: true,
    severeKnown: true,
    severeHitAt: T0,
    hasRecovered: false,
  },
});

// ─── Config normalization grid ──────────────────────────────────────────────

const configs: ReadonlyArray<{
  readonly minDropsRaw: number | null;
  readonly dropPct: number | null;
  readonly bouncePct: number | null;
}> = [
  { minDropsRaw: 2, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 1, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 3, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 10, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 12, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2.9, dropPct: DEFAULT_DROP, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2, dropPct: 0.01, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2, dropPct: 0.25, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2, dropPct: 0.5, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2, dropPct: 0.001, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2, dropPct: null, bouncePct: DEFAULT_BOUNCE },
  { minDropsRaw: 2, dropPct: DEFAULT_DROP, bouncePct: 0 },
  { minDropsRaw: 2, dropPct: DEFAULT_DROP, bouncePct: 0.15 },
  { minDropsRaw: 2, dropPct: DEFAULT_DROP, bouncePct: 0.2 },
  { minDropsRaw: 2, dropPct: DEFAULT_DROP, bouncePct: -0.01 },
  { minDropsRaw: 2, dropPct: DEFAULT_DROP, bouncePct: null },
];

const priorStates: ReadonlyArray<PriorInput> = [
  EMPTY_PRIOR,
  { timestamps: [T0 - MIN], inDip: true, severeKnown: false, severeHitAt: 0, hasRecovered: false },
  {
    timestamps: [T0 - MIN],
    inDip: true,
    severeKnown: true,
    severeHitAt: T0 - MIN,
    hasRecovered: false,
  },
  {
    timestamps: [T0 - 2 * MIN, T0 - MIN],
    inDip: false,
    severeKnown: false,
    severeHitAt: 0,
    hasRecovered: false,
  },
  {
    timestamps: [T0 - 2 * MIN, T0 - MIN],
    inDip: false,
    severeKnown: false,
    severeHitAt: 0,
    hasRecovered: true,
  },
  {
    timestamps: [T0 - 2 * MIN, T0 - MIN, T0 - 30_000],
    inDip: true,
    severeKnown: false,
    severeHitAt: 0,
    hasRecovered: false,
  },
  {
    timestamps: [T0 - TREMOR_WINDOW_MS],
    inDip: false,
    severeKnown: false,
    severeHitAt: 0,
    hasRecovered: false,
  },
  {
    timestamps: [T0 - TREMOR_WINDOW_MS - 1],
    inDip: false,
    severeKnown: false,
    severeHitAt: 0,
    hasRecovered: false,
  },
  {
    timestamps: [T0 + MIN],
    inDip: true,
    severeKnown: false,
    severeHitAt: 0,
    hasRecovered: false,
  },
  {
    timestamps: [T0 - MIN],
    inDip: true,
    severeKnown: true,
    severeHitAt: T0 - TREMOR_WINDOW_MS,
    hasRecovered: false,
  },
  {
    timestamps: [T0 - MIN],
    inDip: true,
    severeKnown: true,
    severeHitAt: T0 - TREMOR_WINDOW_MS - 1,
    hasRecovered: false,
  },
  {
    timestamps: [],
    inDip: false,
    severeKnown: true,
    severeHitAt: T0 - MIN,
    hasRecovered: true,
  },
];

for (let ci = 0; ci < configs.length; ci += 1) {
  const config = configs[ci]!;
  const normalized = tremorExpectation({
    invalid_input: "none",
    min_drops_raw: config.minDropsRaw,
    drop_pct: config.dropPct,
    bounce_pct: config.bouncePct,
    pnl_bps: 0,
    now_ms: T0,
    prior_timestamps_ms: [],
    prior_in_dip: false,
    prior_severe_known: false,
    prior_severe_hit_at_ms: 0,
    prior_has_recovered_since_arm: false,
  }).config;
  const pnlBpsGrid = [
    normalized.severe_drop_bps,
    normalized.severe_drop_bps - 1,
    normalized.severe_drop_bps + 1,
    normalized.drop_bps,
    normalized.drop_bps - 1,
    normalized.drop_bps + 1,
    normalized.rebreak_bps,
    normalized.rebreak_bps - 1,
    normalized.rebreak_bps + 1,
    normalized.rearm_bps,
    normalized.rearm_bps - 1,
    normalized.rearm_bps + 1,
    normalized.bounce_exit_bps,
    normalized.bounce_exit_bps - 1,
    normalized.bounce_exit_bps + 1,
    -10_000,
    1_000,
  ];
  const uniquePnl = [...new Set(pnlBpsGrid)];
  for (let pi = 0; pi < uniquePnl.length; pi += 1) {
    const pnlBps = uniquePnl[pi]!;
    for (let si = 0; si < priorStates.length; si += 1) {
      addCase(`cfg${ci}-pnl${pnlBps}-prior${si}`, {
        minDropsRaw: config.minDropsRaw,
        dropPct: config.dropPct,
        bouncePct: config.bouncePct,
        pnlBps,
        nowMs: T0,
        prior: priorStates[si]!,
      });
    }
  }
}

// ─── Seeded sweep ───────────────────────────────────────────────────────────

const rand = seeded(0x7e30);
for (let i = 0; i < 300; i += 1) {
  const config = configs[Math.floor(rand() * configs.length)]!;
  const prior = priorStates[Math.floor(rand() * priorStates.length)]!;
  const pnlBps = Math.floor(rand() * 12_001) - 10_000;
  const offsetMs = Math.floor(rand() * 4_000_000) - 500_000;
  addCase(`seeded-${i}`, {
    minDropsRaw: config.minDropsRaw,
    dropPct: config.dropPct,
    bouncePct: config.bouncePct,
    pnlBps,
    nowMs: T0 + offsetMs,
    prior,
  });
}

function behaviorSignature(r: TremorCaseRow): string {
  const inWindow = r.prior_timestamps_ms.filter(
    (t) => r.now_ms - t >= 0 && r.now_ms - t < r.window_ms,
  ).length;
  return JSON.stringify([
    r.invalid_input,
    r.valid,
    r.min_drops,
    r.drop_bps,
    r.severe_drop_bps,
    r.rearm_bps,
    r.bounce_exit_bps,
    r.rebreak_bps,
    r.prior_in_dip,
    r.prior_severe_known,
    r.prior_has_recovered_since_arm,
    inWindow,
    r.expected_exit,
    r.expected_reason,
    r.expected_tremor_count,
    r.expected_armed,
    r.expected_next_timestamps_ms,
    r.expected_next_in_dip,
    r.expected_next_severe_known,
    r.expected_next_severe_hit_at_ms,
    r.expected_next_has_recovered_since_arm,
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
process.stderr.write(`tremor-exit fixture: ${cases.length} rows\n`);
