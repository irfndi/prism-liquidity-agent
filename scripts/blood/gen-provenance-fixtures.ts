// Generates the Blood parity fixture table for the stats-source provenance kernel family
// (`native/blood/provenance_kernels.blood`).
//
// Oracle: the frozen provenance oracle (`scripts/blood/oracle-provenance.ts`) — the same
// measured/comparable predicates production now dispatches through the Blood `provenance` kernel. The kernel takes the Lean host encoding of a source id
// (1 = datapi, 2 = geckoterminal, 0 = every unmeasured source); the fixture is written in that
// integer domain and the oracle is called through the same projection, so the two sides are
// compared on the decision, not on the encoding.
//
// Regenerate with: bun run scripts/blood/gen-provenance-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  hasCompatibleMeasuredStatsSourceOracle as hasCompatibleMeasuredStatsSource,
  isMeasuredStatsSourceOracle as isMeasuredStatsSource,
} from "./oracle-provenance.js";
import type { StatsSource } from "../../engine/types.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/provenance-cases.json",
);

/**
 * The `statsSource` values a PoolState can carry, per the TS union: the two measured ones and
 * the unmeasured names. The Lean encoding collapses every unmeasured source to 0 because
 * neither kernel can tell them apart.
 */
const SOURCES: ReadonlyArray<{ readonly id: number; readonly source: StatsSource | undefined }> = [
  { id: 1, source: "datapi" },
  { id: 2, source: "geckoterminal" },
  { id: 0, source: "heuristic" },
  { id: 0, source: undefined },
];

/** Unknown ids collapse to the unmeasured heuristic tag: the kernel cannot tell them apart. */
function nameOf(id: number): StatsSource | undefined {
  return SOURCES.find((s) => s.id === id)?.source ?? "heuristic";
}

export function buildFixture() {
  const rows = [];
  for (const current of SOURCES) {
    for (const reference of SOURCES) {
      // provider is left undefined: the kernel compares source ids, and the TS provider check
      // is skipped when either side has none (documented in engine/types.ts).
      const comparable = hasCompatibleMeasuredStatsSource(
        { source: current.source, provider: undefined },
        { source: reference.source, provider: undefined },
      );
      rows.push({
        name: `current-${current.source}-id-${current.id}-ref-${reference.source}-id-${reference.id}`,
        current: current.id,
        reference: reference.id,
        expectedCurrentMeasured: isMeasuredStatsSource(nameOf(current.id)),
        expectedReferenceMeasured: isMeasuredStatsSource(nameOf(reference.id)),
        expectedComparable: comparable,
      });
    }
  }
  // ids outside the encoding must fail closed rather than invent a measured source
  for (const id of [3, 7, 9_999]) {
    const comparable = hasCompatibleMeasuredStatsSource(
      { source: nameOf(id), provider: undefined },
      { source: "datapi", provider: undefined },
    );
    rows.push({
      name: `unknown-id-${id}-vs-datapi`,
      current: id,
      reference: 1,
      expectedCurrentMeasured: isMeasuredStatsSource(nameOf(id)),
      expectedReferenceMeasured: true,
      expectedComparable: comparable,
    });
  }
  return rows;
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
