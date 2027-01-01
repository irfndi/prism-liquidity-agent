// Generates the Blood parity fixture table for the weighted-score ordering
// decision assembly (`native/blood/weighted_score_kernels.blood`, orchestrator-v1
// S4h).
//
// Oracle: `engine/blood-weighted-score.ts` (`evaluateWeightedScoreOracle`), the
// integer mirror of the composite branch order of `evaluateEnterCandidateVerdict`
// (`engine/cycle/decide-pool.ts`): a candidate-gate failure preempts the
// weighted-score leg, and the weighted-score leg admits the candidate only on a
// strictly greater quantized ppm score (null score or threshold rejects). Every
// case is cross-checked against the live ordering rule restated independently
// here so the winner, the action and the ordered firing-gate list stay 1:1 with
// today's production assembly. The host float weighted sum and its ppm
// projection stay in TypeScript; this fixture covers the integer decision.
//
// Coverage: every combination of candidate-gate status (2) × quantized score
// (7, including null, zero and negative) × quantized threshold (3, including
// null and zero).
//
// Regenerate with: bun run scripts/blood/gen-weighted-score-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEIGHTED_SCORE_ORDERING_GATES,
  evaluateWeightedScoreOracle,
  weightedScoreWireInput,
  type WeightedScoreOrderingInput,
} from "../../engine/blood-weighted-score.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/weighted-score-cases.json",
);

interface WeightedScoreExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly fired: readonly string[];
}

export interface WeightedScoreCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean | number | null>;
  readonly expected: WeightedScoreExpectedFixture;
}

export interface WeightedScoreFixture {
  readonly cases: readonly WeightedScoreCaseFixture[];
}

const THRESHOLD_PPM = 1_800_000;
const SCORE_PPM_VALUES: ReadonlyArray<number | null> = [
  null,
  -1,
  0,
  1_799_999,
  THRESHOLD_PPM,
  1_800_001,
  2_000_000,
];
const THRESHOLD_PPM_VALUES: ReadonlyArray<number | null> = [null, 0, THRESHOLD_PPM];

/** The live ordering rule restated independently of the oracle's tag table and
 *  precedence list so a drifted oracle cannot pass its own check. */
function liveOrderingOutcome(input: WeightedScoreOrderingInput) {
  if (!input.candidateGatesPassed) {
    return { winner: "candidate-gate", action: "REJECT", fired: ["candidate-gate"] };
  }
  if (
    input.entryScorePpm === null ||
    input.thresholdPpm === null ||
    input.entryScorePpm <= input.thresholdPpm
  ) {
    return { winner: "weighted-score", action: "REJECT", fired: ["weighted-score"] };
  }
  return { winner: null, action: "PASS", fired: [] };
}

/** Build one fixture case and prove the oracle agrees with the independently
 *  restated live rule before it is committed. */
function buildFixtureCase(
  candidateGatesPassed: boolean,
  entryScorePpm: number | null,
  thresholdPpm: number | null,
): WeightedScoreCaseFixture {
  const input: WeightedScoreOrderingInput = { candidateGatesPassed, entryScorePpm, thresholdPpm };
  const name = `ws:${candidateGatesPassed ? "pass" : "fail"}:${entryScorePpm ?? "null"}:${thresholdPpm ?? "null"}`;
  const expected = evaluateWeightedScoreOracle(input);
  const live = liveOrderingOutcome(input);
  if (
    live.winner !== expected.winner ||
    live.action !== expected.action ||
    live.fired.join(",") !== expected.fired.join(",")
  ) {
    throw new Error(
      `oracle/production weighted-score mismatch for ${name}: oracle ${String(expected.winner)} (${expected.action}, [${expected.fired.join(",")}]) vs live ${String(live.winner)} (${live.action}, [${live.fired.join(",")}])`,
    );
  }
  if (expected.fired.some((gate) => !WEIGHTED_SCORE_ORDERING_GATES.includes(gate))) {
    throw new Error(`weighted-score oracle named an unknown gate for ${name}`);
  }
  return {
    name,
    input: { ...weightedScoreWireInput(input) },
    expected: {
      winner: expected.winner,
      action: expected.action,
      fired: [...expected.fired],
    },
  };
}

export function buildWeightedScoreFixture(): WeightedScoreFixture {
  const cases: WeightedScoreCaseFixture[] = [];
  for (const candidateGatesPassed of [true, false]) {
    for (const entryScorePpm of SCORE_PPM_VALUES) {
      for (const thresholdPpm of THRESHOLD_PPM_VALUES) {
        cases.push(buildFixtureCase(candidateGatesPassed, entryScorePpm, thresholdPpm));
      }
    }
  }
  if (new Set(cases.map((entry) => entry.name)).size !== cases.length) {
    throw new Error("weighted-score fixture case names collide");
  }
  return { cases };
}

if (import.meta.main) {
  const fixture = buildWeightedScoreFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
