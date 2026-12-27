// Generates the Blood parity fixture table for the prismd strategy guard
// kernels (`native/blood/strategy_guard_kernels.blood`).
//
// Oracles:
// - `driftGateRejected` in `engine/strategy-service.ts`
// - `hasMeasuredFees` in `engine/types.ts`
// - the paper fee-accrual guard in `engine/cycle/live-pool-valuation.ts`
//
// Regenerate with: bun run scripts/blood/gen-strategy-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { driftGateRejected } from "../../engine/strategy-service.js";
import { hasMeasuredFees, type StatsProvenance } from "../../engine/types.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/strategy-guard-cases.json",
);

const drift = [];
for (const neg of [false, true]) {
  for (const mag of [0, 1, 7, 8, 9, 10, 12, 20, 100]) {
    for (const floorMag of [0, 1, 3, 8, 12, 25]) {
      const netDrift = neg ? -mag : mag;
      drift.push({
        name: `neg_${neg}_mag_${mag}_floor_${floorMag}`,
        neg,
        mag,
        floor_mag: floorMag,
        expected_rejects: driftGateRejected(netDrift, -floorMag),
      });
    }
  }
}

const feeKnownSources: ReadonlyArray<readonly [string, StatsProvenance, boolean]> = [
  ["datapi", "datapi", true],
  ["geckoterminal", "geckoterminal", false],
  ["heuristic", "heuristic", false],
  ["unknown", "unknown", false],
];

const fee_known = feeKnownSources.map(([name, provenance, datapi]) => ({
  name,
  datapi,
  expected_known: hasMeasuredFees({ provenance }),
}));

const accrual = [false, true].flatMap((paper) =>
  [false, true].flatMap((onchain) =>
    [false, true].map((datapi) => ({
      name: `paper_${paper}_onchain_${onchain}_datapi_${datapi}`,
      paper,
      onchain,
      datapi,
      expected_allowed: paper && !onchain && datapi,
    })),
  ),
);

writeFileSync(FIXTURE_PATH, `${JSON.stringify({ drift, fee_known, accrual }, null, 2)}\n`);
console.log(
  `strategy-guard fixtures: ${drift.length} drift, ${fee_known.length} fee_known, ${accrual.length} accrual rows`,
);
