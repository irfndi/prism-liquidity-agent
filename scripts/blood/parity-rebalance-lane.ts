// Parity family: rebalance-lane decision assembly (orchestrator-v1 slice S4f).
//
// Oracle: `engine/blood-rebalance-lane.ts` (`evaluateRebalanceLaneOracle`), the
// integer mirror of the rebalance lane branch chain (`decidePhase2Position` in
// `engine/cycle/live-rebalance-evaluation.ts`). Fixtures come from
// `scripts/blood/gen-rebalance-lane-fixtures.ts`; the Blood assembly lives in
// `native/blood/rebalance_lane_kernels.blood`. Extracted from parity.ts to keep
// that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  REBALANCE_LANE_BRANCHES,
  evaluateRebalanceLaneOracle,
  type RebalanceLaneBranches,
} from "../../engine/blood-rebalance-lane.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const rebalanceLaneBranchSchema = z.enum(REBALANCE_LANE_BRANCHES);

const rebalanceLaneInputSchema = z.object({
  bonus_stage_hold: z.boolean(),
  exit: z.boolean(),
  runner_reposition: z.boolean(),
  redistribution: z.boolean(),
  maker_unwind_place: z.boolean(),
  maker_unwind_hold: z.boolean(),
  maker_unwind_force_exit: z.boolean(),
  rebalance: z.boolean(),
  hold: z.boolean(),
});

const rebalanceLaneExpectedSchema = z.object({
  winner: rebalanceLaneBranchSchema.nullable(),
  action: z.enum(["EXIT", "REBALANCE", "HOLD", "NONE"]),
  fired: z.array(rebalanceLaneBranchSchema),
});

const rebalanceLaneCaseSchema = z.object({
  name: z.string(),
  input: rebalanceLaneInputSchema,
  expected: rebalanceLaneExpectedSchema,
});

const rebalanceLaneFixtureSchema = z.object({
  cases: z.array(rebalanceLaneCaseSchema).min(1),
});

const rebalanceLaneRowSchema = z.object({
  name: z.string(),
  winner: rebalanceLaneBranchSchema.nullable(),
  action: z.enum(["EXIT", "REBALANCE", "HOLD", "NONE"]),
  fired: z.array(z.string()),
});

type RebalanceLaneCase = z.infer<typeof rebalanceLaneCaseSchema>;

function toOracleInput(c: RebalanceLaneCase): RebalanceLaneBranches {
  return {
    "bonus-stage-hold": c.input.bonus_stage_hold,
    exit: c.input.exit,
    "runner-reposition": c.input.runner_reposition,
    redistribution: c.input.redistribution,
    "maker-unwind-place": c.input.maker_unwind_place,
    "maker-unwind-hold": c.input.maker_unwind_hold,
    "maker-unwind-force-exit": c.input.maker_unwind_force_exit,
    rebalance: c.input.rebalance,
    hold: c.input.hold,
  };
}

export const rebalanceLane = {
  id: "rebalance-lane",
  fixture: "fixtures/rebalance-lane-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = rebalanceLaneFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`rebalance-lane fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateRebalanceLaneOracle(toOracleInput(c));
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
    const cases = rebalanceLaneFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(rebalanceLaneRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`rebalance-lane blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateRebalanceLaneOracle(toOracleInput(c));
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
