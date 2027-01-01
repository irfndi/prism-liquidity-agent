// Parity family: weighted-score ordering decision assembly (orchestrator-v1
// slice S4h).
//
// Oracle: `engine/blood-weighted-score.ts` (`evaluateWeightedScoreOracle`), the
// integer mirror of the composite branch order of `evaluateEnterCandidateVerdict`
// (`engine/cycle/decide-pool.ts`). Fixtures come from
// `scripts/blood/gen-weighted-score-fixtures.ts`; the Blood assembly lives in
// `native/blood/weighted_score_kernels.blood`. Extracted from parity.ts to keep
// that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  WEIGHTED_SCORE_ORDERING_GATES,
  evaluateWeightedScoreOracle,
  type WeightedScoreOrderingInput,
} from "../../engine/blood-weighted-score.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const weightedScoreGateSchema = z.enum(WEIGHTED_SCORE_ORDERING_GATES);

const weightedScoreInputSchema = z.object({
  candidate_gate_passed: z.boolean(),
  entry_score_ppm: z.number().int().nullable(),
  threshold_ppm: z.number().int().nullable(),
});

const weightedScoreExpectedSchema = z.object({
  winner: weightedScoreGateSchema.nullable(),
  action: z.enum(["REJECT", "PASS"]),
  fired: z.array(weightedScoreGateSchema),
});

const weightedScoreCaseSchema = z.object({
  name: z.string(),
  input: weightedScoreInputSchema,
  expected: weightedScoreExpectedSchema,
});

const weightedScoreFixtureSchema = z.object({
  cases: z.array(weightedScoreCaseSchema).min(1),
});

const weightedScoreRowSchema = z.object({
  name: z.string(),
  winner: weightedScoreGateSchema.nullable(),
  action: z.enum(["REJECT", "PASS"]),
  fired: z.array(weightedScoreGateSchema),
});

type WeightedScoreCase = z.infer<typeof weightedScoreCaseSchema>;

function toOracleInput(c: WeightedScoreCase): WeightedScoreOrderingInput {
  return {
    candidateGatesPassed: c.input.candidate_gate_passed,
    entryScorePpm: c.input.entry_score_ppm,
    thresholdPpm: c.input.threshold_ppm,
  };
}

export const weightedScore = {
  id: "weighted-score",
  fixture: "fixtures/weighted-score-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = weightedScoreFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`weighted-score fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateWeightedScoreOracle(toOracleInput(c));
      if (want.winner !== c.expected.winner) {
        stale.push(
          `${c.name}.winner: TS now ${String(want.winner)}, fixture ${String(c.expected.winner)}`,
        );
      }
      if (want.action !== c.expected.action) {
        stale.push(`${c.name}.action: TS now ${want.action}, fixture ${c.expected.action}`);
      }
      if (want.fired.join(",") !== c.expected.fired.join(",")) {
        stale.push(
          `${c.name}.fired: TS now [${want.fired.join(",")}], fixture [${c.expected.fired.join(",")}]`,
        );
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = weightedScoreFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(weightedScoreRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`weighted-score blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateWeightedScoreOracle(toOracleInput(c));
      const diffs: Diff[] = [];
      if (got.winner !== want.winner) {
        diffs.push(`${c.name}.winner: blood ${String(got.winner)} ts ${String(want.winner)}`);
      }
      if (got.action !== want.action) {
        diffs.push(`${c.name}.action: blood ${got.action} ts ${want.action}`);
      }
      if (got.fired.join(",") !== want.fired.join(",")) {
        diffs.push(`${c.name}.fired: blood [${got.fired.join(",")}] ts [${want.fired.join(",")}]`);
      }
      return diffs;
    });
  },
};
