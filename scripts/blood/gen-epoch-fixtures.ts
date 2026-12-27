// Generates the Blood parity fixture table for the epoch-regression comparator kernels
// (`native/blood/epoch_kernels.blood`).
//
// Oracles: the exported production helpers in `engine/epoch-regression.ts`
// (`epochWindowContains`, `configEpochBucket`, `epochCandidatePrecedes`, `epochLookbackStart`)
// and `epochSampleComparable` in `engine/deploy-epochs.ts`. All of them are integer
// milliseconds and integer counts; the regression metric gate (`evaluateEpochRegression`) is
// float-bound and stays in TS (docs/blood-migration.md).
//
// Regenerate with: bun run scripts/blood/gen-epoch-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConfigHistoryEvent } from "../../engine/config-history.js";
import {
  configEpochBucket,
  epochCandidatePrecedes,
  epochLookbackStart,
  epochWindowContains,
} from "../../engine/epoch-regression.js";
import { epochSampleComparable } from "../../engine/deploy-epochs.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/epoch-cases.json",
);

interface CaseSpec {
  readonly name: string;
  readonly closedAtMs: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly appliedAtMs: ReadonlyArray<number>;
  readonly openedAtMs: number;
  readonly flaggedA: boolean;
  readonly startedAMs: number;
  readonly flaggedB: boolean;
  readonly startedBMs: number;
  readonly markerStartsMs: ReadonlyArray<number>;
  readonly appliedStartsMs: ReadonlyArray<number>;
  readonly currentPriced: number;
  readonly previousPriced: number;
  readonly minPriced: number;
}

const BASE: CaseSpec = {
  name: "base",
  closedAtMs: 1_500,
  startedAtMs: 1_000,
  endedAtMs: 2_000,
  appliedAtMs: [100, 300, 500],
  openedAtMs: 350,
  flaggedA: false,
  startedAMs: 100,
  flaggedB: false,
  startedBMs: 200,
  markerStartsMs: [1_000, 3_000],
  appliedStartsMs: [500, 700],
  currentPriced: 10,
  previousPriced: 10,
  minPriced: 5,
};

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  ...BASE,
  ...patch,
  name,
});

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  // Half-open window membership on both boundaries plus the open-ended window.
  for (const closed of [999, 1_000, 1_001, 1_999, 2_000, 2_001]) {
    out.push(caseOf(`window-closed-${closed}`, { closedAtMs: closed }));
  }
  out.push(caseOf("window-open-ended", { endedAtMs: null, closedAtMs: 9_999_999 }));
  // Config-epoch bucket: before first, exact hit, between, after last, no epochs.
  for (const opened of [99, 100, 250, 300, 499, 500, 501]) {
    out.push(caseOf(`bucket-opened-${opened}`, { openedAtMs: opened }));
  }
  out.push(caseOf("bucket-no-epochs", { appliedAtMs: [] }));
  // Candidate preference: flagged first, then newest start, ties keep input order.
  out.push(
    caseOf("precedes-flagged-beats-newer", {
      flaggedA: true,
      startedAMs: 10,
      flaggedB: false,
      startedBMs: 20,
    }),
  );
  out.push(
    caseOf("precedes-unflagged-never-beats-flagged", {
      flaggedA: false,
      startedAMs: 30,
      flaggedB: true,
      startedBMs: 10,
    }),
  );
  out.push(caseOf("precedes-newer-unflagged", { startedAMs: 300, startedBMs: 200 }));
  out.push(caseOf("precedes-older-unflagged", { startedAMs: 200, startedBMs: 300 }));
  out.push(caseOf("precedes-tie-is-not-before", { startedAMs: 200, startedBMs: 200 }));
  out.push(
    caseOf("precedes-tie-flagged-is-not-before", {
      flaggedA: true,
      flaggedB: true,
      startedAMs: 200,
      startedBMs: 200,
    }),
  );
  // Lookback start: second-newest when two exist, newest otherwise, min across journals.
  out.push(
    caseOf("lookback-two-markers-two-applied", {
      markerStartsMs: [1_000, 3_000],
      appliedStartsMs: [500, 700],
    }),
  );
  out.push(
    caseOf("lookback-one-marker-two-applied", {
      markerStartsMs: [3_000],
      appliedStartsMs: [500, 700],
    }),
  );
  out.push(
    caseOf("lookback-two-markers-one-applied", {
      markerStartsMs: [1_000, 3_000],
      appliedStartsMs: [700],
    }),
  );
  out.push(
    caseOf("lookback-one-marker-one-applied", { markerStartsMs: [3_000], appliedStartsMs: [700] }),
  );
  out.push(
    caseOf("lookback-markers-only", { markerStartsMs: [1_000, 3_000], appliedStartsMs: [] }),
  );
  out.push(caseOf("lookback-applied-only", { markerStartsMs: [], appliedStartsMs: [500, 700] }));
  out.push(caseOf("lookback-none", { markerStartsMs: [], appliedStartsMs: [] }));
  // Unsorted applied starts: the oracle sorts them inside `appliedConfigEvents` before
  // picking `appliedStarts[length-2]`; the kernel must sort too.
  out.push(
    caseOf("lookback-unsorted-applied-only", { markerStartsMs: [], appliedStartsMs: [700, 500] }),
  );
  out.push(
    caseOf("lookback-unsorted-applied-with-marker", {
      markerStartsMs: [9_000],
      appliedStartsMs: [700, 500],
    }),
  );
  out.push(
    caseOf("lookback-unsorted-applied-three", {
      markerStartsMs: [],
      appliedStartsMs: [900, 100, 500],
    }),
  );
  out.push(
    caseOf("lookback-unsorted-applied-duplicates", {
      markerStartsMs: [],
      appliedStartsMs: [700, 500, 700],
    }),
  );
  out.push(
    caseOf("lookback-unsorted-marker-keeps-input-order", {
      markerStartsMs: [3_000, 1_000],
      appliedStartsMs: [],
    }),
  );
  // Comparable sample gate (priced closes are integer counts).
  for (const current of [0, 4, 5, 6]) {
    for (const previous of [4, 5]) {
      out.push(
        caseOf(`comparable-current-${current}-previous-${previous}`, {
          currentPriced: current,
          previousPriced: previous,
          minPriced: 5,
        }),
      );
    }
  }
  return out;
}

function historyOf(appliedStartsMs: ReadonlyArray<number>): ReadonlyArray<ConfigHistoryEvent> {
  return appliedStartsMs.map((appliedAt, index) => ({
    id: `event-${index}`,
    timestamp: appliedAt,
    appliedAt,
    prismVersion: "0.22.0",
    configVersion: index,
    configHash: `hash-${index}`,
    source: "startup",
    label: null,
    changes: [],
    snapshot: {},
  }));
}

function sortedness(values: ReadonlyArray<number>): string {
  if (values.length < 2) return "trivial";
  for (let i = 1; i < values.length; i += 1) {
    if (values[i]! < values[i - 1]!) return "unsorted";
  }
  return "sorted";
}

function branchFlagsOf(c: CaseSpec): string {
  return JSON.stringify([
    c.endedAtMs === null,
    c.closedAtMs < c.startedAtMs,
    c.endedAtMs !== null && c.closedAtMs < c.endedAtMs,
    c.appliedAtMs.length === 0,
    sortedness(c.markerStartsMs),
    sortedness(c.appliedStartsMs),
    c.markerStartsMs.length > 1 ? "multi" : c.markerStartsMs.length === 1 ? "one" : "none",
    c.appliedStartsMs.length > 1 ? "multi" : c.appliedStartsMs.length === 1 ? "one" : "none",
    c.flaggedA,
    c.flaggedB,
    Math.sign(c.startedAMs - c.startedBMs),
    c.currentPriced < c.minPriced,
    c.previousPriced < c.minPriced,
  ]);
}

export function buildFixture() {
  const seen = new Set<string>();
  const rows: ReturnType<typeof buildRow>[] = [];
  for (const c of cases()) {
    const row = buildRow(c);
    const signature = JSON.stringify([
      branchFlagsOf(c),
      row.expectedContains,
      row.expectedBucket,
      row.expectedPrecedes,
      row.expectedLookbackMs,
      row.expectedComparable,
    ]);
    if (seen.has(signature)) continue;
    seen.add(signature);
    rows.push(row);
  }
  return rows;
}

function buildRow(c: CaseSpec) {
  const expectedLookback = epochLookbackStart(
    c.markerStartsMs.map((startedAtMs) => ({ startedAtMs })),
    historyOf(c.appliedStartsMs),
  );
  return {
    name: c.name,
    closed_at_ms: c.closedAtMs,
    started_at_ms: c.startedAtMs,
    ended_at_ms: c.endedAtMs,
    applied_at_ms: [...c.appliedAtMs],
    opened_at_ms: c.openedAtMs,
    flagged_a: c.flaggedA,
    started_a_ms: c.startedAMs,
    flagged_b: c.flaggedB,
    started_b_ms: c.startedBMs,
    marker_starts_ms: [...c.markerStartsMs],
    applied_starts_ms: [...c.appliedStartsMs],
    current_priced: c.currentPriced,
    previous_priced: c.previousPriced,
    min_priced: c.minPriced,
    expectedContains: epochWindowContains(c.closedAtMs, c.startedAtMs, c.endedAtMs),
    expectedBucket: configEpochBucket(c.appliedAtMs, c.openedAtMs),
    expectedPrecedes: epochCandidatePrecedes(
      { flagged: c.flaggedA, startedAtMs: c.startedAMs },
      { flagged: c.flaggedB, startedAtMs: c.startedBMs },
    ),
    expectedLookbackMs: expectedLookback,
    expectedComparable: epochSampleComparable(c.currentPriced, c.previousPriced, c.minPriced),
  };
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
