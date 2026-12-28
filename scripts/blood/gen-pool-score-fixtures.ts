// Generates the Blood parity fixture table for the pool-score integer kernels
// (`poolScorePenaltyBps` / `poolScoreFinalCenti` in engine/pool-score.ts).
//
// The kernel contract is integer: the Lean twin and the Blood port both take
// Nats, so the host projects floats into that domain (floored depth/volume,
// rounded turnover-milli, floored age hours, bps already rounded). Every case
// here is written in that integer domain, and the sweep deliberately lands on
// both sides of each tier boundary so a projection that crosses a `>` bound
// can't hide. Expected values come from the TypeScript oracle itself — the
// fixture is a snapshot of TS behaviour, not a hand-written table.
//
// Regenerate with: bun run scripts/blood/gen-pool-score-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  poolScoreFinalCentiOracle,
  poolScorePenaltyBpsOracle,
  type PoolScorePenaltyInput,
} from "./oracle-pool-score.js";

export interface FixtureCase extends PoolScorePenaltyInput {
  readonly name: string;
  /** Integer-centi weighted score fed to `pool_score_final`. */
  readonly weighted_centi: number;
}

interface FixtureRow {
  readonly name: string;
  readonly depth_known: boolean;
  readonly depth_usd: number;
  readonly turnover_milli: number;
  readonly fee_bps: number;
  readonly fee_ceiling_bps: number;
  readonly fees_measured: boolean;
  readonly age_known: boolean;
  readonly age_hours: number;
  readonly snapshots_provided: boolean;
  readonly valid_snapshots: number;
  readonly volume24h_usd: number;
  readonly weighted_centi: number;
  readonly expectedPenaltyBps: number;
  readonly expectedFinalCenti: number;
}

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/pool-score-cases.json",
);

/** A healthy pool: every tier clears, so a case's diff is the tier it varies. */
const HEALTHY: FixtureCase = {
  name: "healthy",
  depthUsd: 1_000_000,
  turnoverMilli: 1_000,
  volume24hUsd: 1_000_000,
  feeRateBps: 50,
  feeRateCeilingBps: 200,
  ageHours: 168,
  snapshotsProvided: true,
  validSnapshotCount: 12,
  weighted_centi: 7_500,
};

const caseOf = (name: string, patch: Partial<FixtureCase>): FixtureCase => ({
  ...HEALTHY,
  ...patch,
  name,
});

// Tier boundaries, each probed from both sides. `depth_usd < 1000` / `< 5000`,
// `turnover_milli > 5000` / `> 10000`, `fee_bps < 2` / `> ceiling`,
// `volume24h_usd > 100000` with `< 5000` depth, `age_hours < 1` / `< 24`,
// `valid_snapshots < 2`.
const depthValues = [0, 1, 999, 1_000, 1_001, 4_999, 5_000, 5_001, 43, 3000];
const turnoverValues = [0, 1, 5_000, 5_001, 10_000, 10_001, 20_000, 4_651_162];
const feeValues = [0, 1, 2, 3, 50, 199, 200, 201, 319, 469, 470, 9_999];
const ceilingValues = [200, 469, 100];
const volumeValues = [0, 99_999, 100_000, 100_001, 20_000_000];
const ageValues = [0, 1, 12, 23, 24, 720];
const snapshotValues = [0, 1, 2, 3, 720];
const weightedValues = [0, 1, 100, 1_875, 7_500, 10_000, 20_000];

function boundaryCases(): FixtureCase[] {
  const cases: FixtureCase[] = [HEALTHY];

  for (const depth of depthValues) {
    cases.push(caseOf(`depth-${depth}-no-volume`, { depthUsd: depth, volume24hUsd: 0 }));
    cases.push(caseOf(`depth-${depth}`, { depthUsd: depth }));
    cases.push(
      caseOf(`wash-depth-${depth}`, { depthUsd: depth, volume24hUsd: 100_001, ageHours: 168 }),
    );
  }
  for (const turnover of turnoverValues) {
    cases.push(caseOf(`turnover-${turnover}`, { turnoverMilli: turnover }));
  }
  for (const fee of feeValues) {
    for (const ceiling of ceilingValues) {
      cases.push(
        caseOf(`fee-${fee}-ceiling-${ceiling}`, { feeRateBps: fee, feeRateCeilingBps: ceiling }),
      );
    }
    cases.push(caseOf(`fee-${fee}-null`, { feeRateBps: null }));
  }
  for (const volume of volumeValues) {
    cases.push(caseOf(`volume-${volume}-thin`, { depthUsd: 4_999, volume24hUsd: volume }));
    cases.push(caseOf(`volume-${volume}-deep`, { depthUsd: 5_000, volume24hUsd: volume }));
  }
  for (const age of ageValues) {
    cases.push(caseOf(`age-${age}`, { ageHours: age }));
  }
  for (const snapshots of snapshotValues) {
    cases.push(caseOf(`snapshots-${snapshots}`, { validSnapshotCount: snapshots }));
  }
  cases.push(caseOf("snapshots-not-provided", { snapshotsProvided: false, validSnapshotCount: 0 }));
  // Unknown inputs are known-flags in the integer domain, never a sentinel value.
  cases.push(
    caseOf("depth-unknown", { depthUsd: null, volume24hUsd: 20_000_000 }),
    caseOf("age-unknown", { ageHours: null }),
    caseOf("fee-unknown", { feeRateBps: null }),
    caseOf("all-unknown", {
      depthUsd: null,
      ageHours: null,
      feeRateBps: null,
      snapshotsProvided: false,
    }),
  );
  for (const weighted of weightedValues) {
    cases.push(caseOf(`weighted-${weighted}`, { weighted_centi: weighted }));
    cases.push(
      caseOf(`weighted-${weighted}-thin`, {
        weighted_centi: weighted,
        depthUsd: 43,
        turnoverMilli: 4_651_162,
      }),
    );
  }

  // Worst-tier-wins checks: each pair must resolve to the lower tier.
  cases.push(
    caseOf("worst-thin-vs-young", { depthUsd: 43, ageHours: 0 }),
    caseOf("worst-wash-vs-young", { depthUsd: 4_999, volume24hUsd: 100_001, ageHours: 12 }),
    caseOf("worst-turnover-vs-fee", { turnoverMilli: 20_000, feeRateBps: 0 }),
    caseOf("worst-history-vs-turnover", { validSnapshotCount: 0, turnoverMilli: 6_000 }),
    caseOf("worst-all-tiers", {
      depthUsd: 0,
      turnoverMilli: 20_000,
      volume24hUsd: 20_000_000,
      feeRateBps: 0,
      feeRateCeilingBps: 200,
      ageHours: 0,
      validSnapshotCount: 0,
    }),
  );
  return cases;
}

/** Deterministic LCG so a regeneration on any machine writes the same bytes. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomCases(count: number): FixtureCase[] {
  const next = lcg(0x5f3a_11c9);
  const int = (max: number): number => Math.floor(next() * (max + 1));
  const pick = <T>(xs: ReadonlyArray<T>): T => {
    const value = xs[int(xs.length - 1)];
    if (value === undefined) throw new Error("pick from an empty list");
    return value;
  };
  const cases: FixtureCase[] = [];
  for (let i = 0; i < count; i += 1) {
    cases.push(
      caseOf(`random-${i}`, {
        depthUsd: int(2_000_000),
        turnoverMilli: int(30_000),
        volume24hUsd: int(50_000_000),
        feeRateBps: pick([null, int(10_000)]),
        feeRateCeilingBps: Math.max(200, int(1_000)),
        ageHours: pick([null, int(2_000)]),
        snapshotsProvided: next() < 0.85,
        validSnapshotCount: int(24),
        weighted_centi: int(12_000),
      }),
    );
  }
  return cases;
}

export function buildFixture(): ReadonlyArray<FixtureRow> {
  const cases = [...boundaryCases(), ...randomCases(180)];
  const seen = new Set<string>();
  for (const c of cases) {
    if (seen.has(c.name)) throw new Error(`duplicate fixture case name: ${c.name}`);
    seen.add(c.name);
  }
  return cases.map((c) => {
    // Unknown is a known-flag in the integer domain, never a magic value.
    const penaltyBps = poolScorePenaltyBpsOracle(c).bps;
    return {
      name: c.name,
      depth_known: c.depthUsd !== null,
      depth_usd: c.depthUsd ?? 0,
      turnover_milli: c.turnoverMilli,
      fee_bps: c.feeRateBps ?? 0,
      fee_ceiling_bps: c.feeRateCeilingBps,
      fees_measured: c.feeRateBps !== null,
      age_known: c.ageHours !== null,
      age_hours: c.ageHours ?? 0,
      snapshots_provided: c.snapshotsProvided,
      valid_snapshots: c.validSnapshotCount,
      volume24h_usd: c.volume24hUsd,
      weighted_centi: c.weighted_centi,
      expectedPenaltyBps: penaltyBps,
      expectedFinalCenti: poolScoreFinalCentiOracle(c.weighted_centi, penaltyBps),
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
