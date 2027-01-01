// Parity family: launch-lane decision assembly (orchestrator-v1 slice S4g).
//
// Oracle: `engine/blood-launch-lane.ts` (`evaluateLaunchLaneOracle`), the
// integer mirror of the launch lane branch chain (`evaluateLaunchExit` and
// `maybeScaleInRunner` in `engine/cycle/live-exit-launch.ts`). Fixtures come
// from `scripts/blood/gen-launch-lane-fixtures.ts`; the Blood assembly lives in
// `native/blood/launch_lane_kernels.blood`. Extracted from parity.ts to keep
// that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  LAUNCH_LANE_BRANCHES,
  evaluateLaunchLaneOracle,
  type LaunchLaneBranches,
} from "../../engine/blood-launch-lane.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const launchLaneBranchSchema = z.enum(LAUNCH_LANE_BRANCHES);

const launchLaneInputSchema = z.object({
  launch_tp: z.boolean(),
  timebox: z.boolean(),
  volume_decay: z.boolean(),
  drawdown: z.boolean(),
  fee_il: z.boolean(),
  stale_no_fee: z.boolean(),
  scale_in_runner: z.boolean(),
  scale_in_winner: z.boolean(),
});

const launchLaneExpectedSchema = z.object({
  winner: launchLaneBranchSchema.nullable(),
  action: z.enum(["EXIT", "REBALANCE", "NONE"]),
  fired: z.array(launchLaneBranchSchema),
});

const launchLaneCaseSchema = z.object({
  name: z.string(),
  input: launchLaneInputSchema,
  expected: launchLaneExpectedSchema,
});

const launchLaneFixtureSchema = z.object({
  cases: z.array(launchLaneCaseSchema).min(1),
});

const launchLaneRowSchema = z.object({
  name: z.string(),
  winner: launchLaneBranchSchema.nullable(),
  action: z.enum(["EXIT", "REBALANCE", "NONE"]),
  fired: z.array(launchLaneBranchSchema),
});

type LaunchLaneCase = z.infer<typeof launchLaneCaseSchema>;

function toOracleInput(c: LaunchLaneCase): LaunchLaneBranches {
  return {
    "launch-tp": c.input.launch_tp,
    timebox: c.input.timebox,
    "volume-decay": c.input.volume_decay,
    drawdown: c.input.drawdown,
    "fee-il": c.input.fee_il,
    "stale-no-fee": c.input.stale_no_fee,
    "scale-in-runner": c.input.scale_in_runner,
    "scale-in-winner": c.input.scale_in_winner,
  };
}

export const launchLane = {
  id: "launch-lane",
  fixture: "fixtures/launch-lane-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = launchLaneFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`launch-lane fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateLaunchLaneOracle(toOracleInput(c));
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
    const cases = launchLaneFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(launchLaneRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`launch-lane blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateLaunchLaneOracle(toOracleInput(c));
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
