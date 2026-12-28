// Frozen Blood parity fixture table for the W15 maker-unwind policy kernels
// (`native/blood/maker_unwind_kernels.blood`).
//
// The TypeScript `evaluateMakerUnwind` / `makerUnwindGasCostBps` oracle was
// retired in Phase 4 batch 8; `native/blood/fixtures/maker-unwind-cases.json`
// expected values are the frozen oracle. This script only re-validates the
// raw-USD → micro-USD projection and case invariants and rewrites the fixture
// in place. `scripts/blood/parity-maker-unwind.ts` pins Blood output against
// the frozen expectations.
//
// Run with: bun run scripts/blood/gen-maker-unwind-fixtures.ts

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MakerUnwindOorSide } from "../../engine/maker-unwind.js";
import {
  projectMakerUnwindGas,
  projectMakerUnwindRow,
  type MakerUnwindCaseRow,
} from "./maker-unwind-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/maker-unwind-cases.json",
);

interface GasRow {
  readonly name: string;
  readonly position_size_usd: number;
  readonly relist_gas_cost_usd: number;
  readonly size_micro: number;
  readonly gas_micro: number;
  readonly expected_known: boolean;
  readonly expected_gas_bps: number;
}

interface VerdictRow extends MakerUnwindCaseRow {
  readonly oor_code: number;
  readonly position_size_micro: number;
  readonly relist_gas_cost_micro: number;
  readonly started_known: boolean;
  readonly unwind_started_at_ms: number;
  readonly unwind_started_at_ms_raw: number | null;
  readonly expected_action: number;
  readonly expected_reason: number;
  readonly expected_lower_bin_id: number;
  readonly expected_upper_bin_id: number;
  readonly expected_edge_bps: number;
  readonly expected_timeout_at_ms: number;
  readonly expected_remaining_ms: number;
}

interface Fixture {
  readonly gas: ReadonlyArray<GasRow>;
  readonly cases: ReadonlyArray<VerdictRow>;
}

// SAFETY: the committed maker-unwind fixture schema matches Fixture (validated
// by parity-maker-unwind.ts and the projection checks below).
const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Fixture;

const gasNames = new Set<string>();
for (const row of fixture.gas) {
  if (gasNames.has(row.name)) {
    throw new Error(`maker-unwind fixture has duplicate gas case name ${row.name}`);
  }
  gasNames.add(row.name);
  const projection = projectMakerUnwindGas(row.position_size_usd, row.relist_gas_cost_usd);
  if (projection.sizeMicro !== row.size_micro || projection.gasMicro !== row.gas_micro) {
    throw new Error(`maker-unwind fixture gas projection drifted for ${row.name}`);
  }
}

const caseNames = new Set<string>();
for (const row of fixture.cases) {
  if (caseNames.has(row.name)) {
    throw new Error(`maker-unwind fixture has duplicate case name ${row.name}`);
  }
  caseNames.add(row.name);
  const rowWithRawWindow: MakerUnwindCaseRow = {
    ...row,
    unwind_started_at_ms: row.unwind_started_at_ms_raw,
  };
  const projection = projectMakerUnwindRow(rowWithRawWindow);
  if (
    projection.oorCode !== row.oor_code ||
    projection.positionSizeMicro !== row.position_size_micro ||
    projection.relistGasCostMicro !== row.relist_gas_cost_micro ||
    projection.startedKnown !== row.started_known ||
    projection.unwindStartedAtMs !== row.unwind_started_at_ms
  ) {
    throw new Error(`maker-unwind fixture projection drifted for ${row.name}`);
  }
}

// Sanity: every verdict family appears at least once so the parity sweep is
// not silently single-branch.
const actions = new Set(fixture.cases.map((c) => c.expected_action));
const reasons = new Set(fixture.cases.map((c) => c.expected_reason));
for (const action of [0, 1, 2]) {
  if (!actions.has(action)) throw new Error(`maker-unwind fixture misses action ${action}`);
}
for (const reason of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]) {
  if (!reasons.has(reason)) throw new Error(`maker-unwind fixture misses reason ${reason}`);
}

// Keep the `oor_side` union honest at the boundary without a runtime import
// of the deleted oracle.
const oorSides: ReadonlyArray<MakerUnwindOorSide> = ["below", "above", "in", "unknown"];
for (const row of fixture.cases) {
  if (!oorSides.includes(row.oor_side)) {
    throw new Error(`maker-unwind fixture has invalid oor_side ${String(row.oor_side)}`);
  }
}

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
process.stderr.write(
  `maker-unwind fixture: ${fixture.gas.length} gas + ${fixture.cases.length} verdict rows = ${fixture.gas.length + fixture.cases.length} rows\n`,
);
