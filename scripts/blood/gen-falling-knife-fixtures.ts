// Generates the Blood parity fixture table for the falling-knife hysteresis
// kernels (`native/blood/falling_knife_kernels.blood`).
//
// Oracle (frozen fixture-authoring copy of the retired TS twin, Phase 4
// batch 19): `frozenEvaluateFallingKnifeHysteresis` in
// `scripts/blood/oracle-falling-knife.ts`.
//
// Expected values are the TS oracle's verdicts on the integer-bps grid:
// `changePct = changeBps / 10_000`, `dropFloorPct = dropFloorBps / 10_000`,
// `hysteresisPct = hysteresisBps / 10_000`. The grid uses bps pairs whose
// binary-float subtraction is exact, so the integer-bps kernel and the TS
// float oracle agree on every boundary. `scripts/blood/parity-falling-knife.ts`
// recomputes every expected value on each gate run (staleness check) and diffs
// the Blood output.
//
// Regenerate with: bun run scripts/blood/gen-falling-knife-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { frozenEvaluateFallingKnifeHysteresis } from "./oracle-falling-knife.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/falling-knife-cases.json",
);

const MODE_CODES = { none: 0, fresh: 1, active: 2 } as const;

interface FallingKnifeRow {
  readonly name: string;
  readonly has_non_major: boolean;
  readonly drift_known: boolean;
  readonly change_known: boolean;
  readonly change_bps: number;
  readonly drop_floor_bps: number;
  readonly hysteresis_bps: number;
  readonly has_last_trip: boolean;
  readonly last_trip_at_ms: number;
  readonly now_ms: number;
  readonly cooldown_ms: number;
  readonly expected_blocked: boolean;
  readonly expected_mode: number;
  readonly expected_tripped_at_ms: number | null;
  readonly expected_recovered: boolean;
}

interface CaseInput {
  readonly hasNonMajor: boolean;
  readonly driftKnown: boolean;
  readonly changeKnown: boolean;
  readonly changeBps: number;
  readonly dropFloorBps: number;
  readonly hysteresisBps: number;
  readonly hasLastTrip: boolean;
  readonly lastTripAtMs: number;
  readonly nowMs: number;
  readonly cooldownMs: number;
}

const rows: FallingKnifeRow[] = [];

function addCase(name: string, input: CaseInput): void {
  const verdict = frozenEvaluateFallingKnifeHysteresis({
    driftKnown: input.driftKnown,
    changePct: input.changeKnown ? input.changeBps / 10_000 : null,
    hasNonMajorLeg: input.hasNonMajor,
    dropFloorPct: input.dropFloorBps / 10_000,
    hysteresisPct: input.hysteresisBps / 10_000,
    cooldownMs: input.cooldownMs,
    nowMs: input.nowMs,
    lastTripAtMs: input.hasLastTrip ? input.lastTripAtMs : undefined,
  });
  rows.push({
    name,
    has_non_major: input.hasNonMajor,
    drift_known: input.driftKnown,
    change_known: input.changeKnown,
    change_bps: input.changeBps,
    drop_floor_bps: input.dropFloorBps,
    hysteresis_bps: input.hysteresisBps,
    has_last_trip: input.hasLastTrip,
    last_trip_at_ms: input.lastTripAtMs,
    now_ms: input.nowMs,
    cooldown_ms: input.cooldownMs,
    expected_blocked: verdict.blocked,
    expected_mode: MODE_CODES[verdict.mode],
    expected_tripped_at_ms: verdict.trippedAtMs,
    expected_recovered: verdict.recovered,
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

const T0 = 1_000_000_000;
const COOLDOWN = 1_800_000;

// ─── Lean concrete pins (`falling_knife_*` in Laws.lean) ────────────────────

const pinBase = {
  hasNonMajor: true,
  driftKnown: false,
  changeKnown: true,
  dropFloorBps: 2_500,
  hysteresisBps: 500,
  hasLastTrip: false,
  lastTripAtMs: 0,
  nowMs: T0,
  cooldownMs: COOLDOWN,
} as const;

addCase("lean-fresh-trip", { ...pinBase, changeBps: -2_650 });
addCase("lean-active-hysteresis", {
  ...pinBase,
  changeBps: -2_490,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 10 * 60_000,
});
addCase("lean-recovery-boundary-blocked", {
  ...pinBase,
  changeBps: -2_000,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 10 * 60_000,
});
addCase("lean-recovery-above-boundary-clears", {
  ...pinBase,
  changeBps: -1_950,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 10 * 60_000,
});
addCase("lean-cooldown-expired-clears", {
  ...pinBase,
  changeBps: -2_490,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + COOLDOWN,
});
addCase("lean-cooldown-one-ms-before-expiry", {
  ...pinBase,
  changeBps: -2_490,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + COOLDOWN - 1,
});
addCase("lean-retrip-after-cooldown", {
  ...pinBase,
  changeBps: -2_650,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + COOLDOWN,
});
addCase("lean-major-leg-never-blocks", { ...pinBase, hasNonMajor: false, changeBps: -9_000 });
addCase("lean-unknown-change-never-trips", { ...pinBase, changeKnown: false, changeBps: 0 });
addCase("lean-unknown-change-active-stays-blocked", {
  ...pinBase,
  changeKnown: false,
  changeBps: 0,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 60_000,
});
addCase("lean-known-drift-never-trips", {
  ...pinBase,
  driftKnown: true,
  changeBps: -9_000,
});
addCase("lean-zero-hysteresis-clears-above-floor", {
  ...pinBase,
  hysteresisBps: 0,
  changeBps: -2_490,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 60_000,
});
addCase("lean-zero-hysteresis-at-floor-stays-blocked", {
  ...pinBase,
  hysteresisBps: 0,
  changeBps: -2_500,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 60_000,
});
addCase("lean-hysteresis-covers-drop-floor", {
  ...pinBase,
  hysteresisBps: 3_000,
  changeBps: 0,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 60_000,
});
addCase("lean-hysteresis-covers-drop-floor-positive-change-recovers", {
  ...pinBase,
  hysteresisBps: 3_000,
  changeBps: 100,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 + 60_000,
});
addCase("lean-cooldown-zero-not-active-at-same-ms", {
  ...pinBase,
  changeBps: -2_490,
  cooldownMs: 0,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0,
});
addCase("lean-cooldown-zero-clock-backwards-active", {
  ...pinBase,
  changeBps: -2_490,
  cooldownMs: 0,
  hasLastTrip: true,
  lastTripAtMs: T0,
  nowMs: T0 - 1,
});

// ─── Boundary grid over float-exact bps pairs ───────────────────────────────

// Pairs where `drop/10000 - hysteresis/10000` is exact in binary floating
// point, so the TS oracle and the integer-bps kernel agree at every boundary.
const bpsPairs: ReadonlyArray<readonly [number, number]> = [
  [2_500, 500],
  [2_500, 0],
  [3_000, 500],
  [5_000, 1_000],
  [1_250, 625],
  [10_000, 2_000],
  [5_000, 500],
];

for (const [drop, hyst] of bpsPairs) {
  const recovery = Math.max(drop - hyst, 0);
  const changes = [
    -(recovery + 1),
    -recovery,
    -(recovery - 1),
    -(drop + 1),
    -drop,
    -(drop - 1),
    0,
    100,
    -9_000,
  ];
  for (const changeBps of changes) {
    for (const hasNonMajor of [false, true]) {
      for (const driftKnown of [false, true]) {
        for (const changeKnown of [false, true]) {
          for (const hasLastTrip of [false, true]) {
            for (const elapsed of [-1, 0, 1, COOLDOWN - 1, COOLDOWN]) {
              addCase(
                `grid-d${drop}-h${hyst}-c${changeBps}-nm${hasNonMajor ? 1 : 0}-dk${driftKnown ? 1 : 0}-ck${changeKnown ? 1 : 0}-lt${hasLastTrip ? 1 : 0}-el${elapsed}`,
                {
                  hasNonMajor,
                  driftKnown,
                  changeKnown,
                  changeBps,
                  dropFloorBps: drop,
                  hysteresisBps: hyst,
                  hasLastTrip,
                  lastTripAtMs: T0,
                  nowMs: T0 + elapsed,
                  cooldownMs: COOLDOWN,
                },
              );
            }
          }
        }
      }
    }
  }
}

// ─── Seeded sweep over the safe grid ────────────────────────────────────────

const rand = seeded(0xf411);
for (let i = 0; i < 160; i += 1) {
  const [drop, hyst] = bpsPairs[Math.floor(rand() * bpsPairs.length)]!;
  const changeBps = Math.floor(rand() * 12_001) - 10_000;
  addCase(`seeded-${i}`, {
    hasNonMajor: rand() >= 0.2,
    driftKnown: rand() >= 0.7,
    changeKnown: rand() >= 0.2,
    changeBps,
    dropFloorBps: drop,
    hysteresisBps: hyst,
    hasLastTrip: rand() >= 0.4,
    lastTripAtMs: T0 - Math.floor(rand() * 120_000),
    nowMs: T0 + Math.floor(rand() * 2_400_000),
    cooldownMs: Math.floor(rand() * 4) * 600_000,
  });
}

function behaviorSignature(r: FallingKnifeRow): string {
  const recoveryFloor = Math.max(r.drop_floor_bps - r.hysteresis_bps, 0);
  const freshTrip =
    !r.drift_known && r.has_non_major && r.change_known && r.change_bps < -r.drop_floor_bps;
  const changeRecovered = r.change_known && r.change_bps > -recoveryFloor;
  const activeWindow =
    r.has_last_trip &&
    (r.now_ms < r.last_trip_at_ms || r.now_ms - r.last_trip_at_ms < r.cooldown_ms);
  return JSON.stringify([
    r.has_non_major,
    r.drift_known,
    r.change_known,
    r.has_last_trip,
    activeWindow,
    freshTrip,
    changeRecovered,
    r.expected_blocked,
    r.expected_mode,
    r.expected_tripped_at_ms,
    r.expected_recovered,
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
process.stderr.write(`falling-knife fixture: ${cases.length} rows\n`);
