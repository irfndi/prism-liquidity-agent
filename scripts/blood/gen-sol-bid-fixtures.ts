// Generates the Blood parity fixture table for the SOL deep-bid paper lane
// guard kernels (`native/blood/sol_bid_kernels.blood`).
//
// Oracles:
// - `solBidResearchActive`, `solBidWidthFeasible` and
//   `solBidObservationIsFilled` in `engine/sol-bid-research.ts`
//
// Regenerate with: bun run scripts/blood/gen-sol-bid-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  solBidObservationIsFilled,
  solBidResearchActive,
  solBidWidthFeasible,
} from "../../engine/sol-bid-research.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/sol-bid-cases.json",
);

const lane = [false, true].flatMap((enabled) =>
  [false, true].map((paper) => ({
    name: `enabled_${enabled}_paper_${paper}`,
    enabled,
    paper,
    expected_runs: solBidResearchActive(enabled, paper),
  })),
);

const widthVectors: ReadonlyArray<readonly [number, number]> = [
  [0, 70],
  [1, 70],
  [2, 70],
  [3, 70],
  [63, 70],
  [69, 70],
  [70, 70],
  [71, 70],
  [3, 2],
  [100, 200],
  [201, 200],
  [0, 0],
];

const width = widthVectors.map(([required, maxWidth]) => ({
  name: `required_${required}_max_${maxWidth}`,
  required,
  max_width: maxWidth,
  expected_ok: solBidWidthFeasible(required, maxWidth),
}));

const entryInputs = [
  { enabled: false, paper: false, required: 71, maxWidth: 70 },
  { enabled: false, paper: true, required: 71, maxWidth: 70 },
  { enabled: true, paper: false, required: 71, maxWidth: 70 },
  { enabled: true, paper: true, required: 0, maxWidth: 70 },
  { enabled: true, paper: true, required: 71, maxWidth: 70 },
  { enabled: true, paper: true, required: 70, maxWidth: 70 },
  { enabled: true, paper: true, required: 63, maxWidth: 70 },
] as const;

const entry = entryInputs.map((v) => {
  const researchActive = solBidResearchActive(v.enabled, v.paper);
  const bandOk = solBidWidthFeasible(v.required, v.maxWidth);
  return {
    name: `enabled_${v.enabled}_paper_${v.paper}_required_${v.required}_max_${v.maxWidth}`,
    enabled: v.enabled,
    paper: v.paper,
    required: v.required,
    max_width: v.maxWidth,
    research_active: researchActive,
    band_ok: bandOk,
    expected_admitted: !researchActive || bandOk,
  };
});

const fillFlags = [false, true].flatMap((inBand) =>
  [false, true].flatMap((feesPositive) =>
    [false, true].map((observed) => ({
      in_band: inBand,
      fees_positive: feesPositive,
      observed,
    })),
  ),
);

const fill = fillFlags.map((flags) => {
  const expected = solBidObservationIsFilled({
    activeBinId: flags.in_band ? 0 : 10,
    upperBinId: 0,
    cumulativeFeesClaimedUsd: flags.fees_positive ? 1 : 0,
    inRangeObservedSinceAnchor: flags.observed,
  });
  return {
    name: `in_band_${flags.in_band}_fees_${flags.fees_positive}_observed_${flags.observed}`,
    ...flags,
    expected_filled: expected,
  };
});

const fixture = { lane, width, entry, fill };
writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(
  `sol-bid fixtures: ${lane.length} lane, ${width.length} width, ${entry.length} entry, ${fill.length} fill rows`,
);
