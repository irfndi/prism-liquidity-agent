// Generates the Blood parity fixture table for the launch-lane decision
// assembly (`native/blood/launch_lane_kernels.blood`, orchestrator-v1 S4g).
//
// Oracle: `engine/blood-launch-lane.ts` (`evaluateLaunchLaneOracle`), the
// integer mirror of the launch lane branch chain (`evaluateLaunchExit` and
// `maybeScaleInRunner` in `engine/cycle/live-exit-launch.ts`). Every case is
// cross-checked against the live chain's own ordering rule (the launch exit
// chain ends the lane before a runner scale-in branch is considered; the first
// firing branch wins) so the winner, the action and the ordered firing-branch
// list stay 1:1 with today's production assembly.
//
// Coverage: all 2^8 branch combinations (bit i = branch i fires).
//
// Regenerate with: bun run scripts/blood/gen-launch-lane-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LAUNCH_LANE_BRANCHES,
  emptyLaunchLaneBranches,
  evaluateLaunchLaneOracle,
  launchLaneWireInput,
  type LaunchLaneBranch,
  type LaunchLaneBranches,
} from "../../engine/blood-launch-lane.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/launch-lane-cases.json",
);

interface LaunchLaneExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly fired: readonly string[];
}

export interface LaunchLaneCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean>;
  readonly expected: LaunchLaneExpectedFixture;
}

export interface LaunchLaneFixture {
  readonly cases: readonly LaunchLaneCaseFixture[];
}

/** The live chain's own action for each branch, restated independently of the
 *  oracle's tag table so a drifted oracle cannot pass its own check. */
const LIVE_ACTION: Readonly<Record<LaunchLaneBranch, string>> = {
  "launch-tp": "EXIT",
  timebox: "EXIT",
  "volume-decay": "EXIT",
  drawdown: "EXIT",
  "fee-il": "EXIT",
  "stale-no-fee": "EXIT",
  "scale-in-runner": "REBALANCE",
  "scale-in-winner": "REBALANCE",
};

/** The live chain's own branch order, restated independently of the oracle's
 *  precedence list so a swapped oracle order cannot pass its own check. */
const LIVE_BRANCH_ORDER: readonly LaunchLaneBranch[] = [
  "launch-tp",
  "timebox",
  "volume-decay",
  "drawdown",
  "fee-il",
  "stale-no-fee",
  "scale-in-runner",
  "scale-in-winner",
];

/** The live chain's own rule, restated from the inputs. Independent of the
 *  oracle's output so a reordered oracle cannot pass its own check. */
function liveChainOutcome(branches: LaunchLaneBranches) {
  const fired: LaunchLaneBranch[] = [];
  for (const branch of LIVE_BRANCH_ORDER) {
    if (branches[branch]) fired.push(branch);
  }
  const winner = fired[0] ?? null;
  const action = winner === null ? "NONE" : LIVE_ACTION[winner];
  return { winner, action, fired };
}

export function buildLaunchLaneFixture(): LaunchLaneFixture {
  const cases: LaunchLaneCaseFixture[] = [];
  const total = 1 << LAUNCH_LANE_BRANCHES.length;
  for (let mask = 0; mask < total; mask += 1) {
    const branches = emptyLaunchLaneBranches();
    LAUNCH_LANE_BRANCHES.forEach((branch, index) => {
      branches[branch] = (mask & (1 << index)) !== 0;
    });
    const name = `ll:${LAUNCH_LANE_BRANCHES.filter((branch) => branches[branch]).join("+") || "none"}`;
    const expected = evaluateLaunchLaneOracle(branches);
    const live = liveChainOutcome(branches);
    if (
      live.winner !== expected.winner ||
      live.action !== expected.action ||
      live.fired.join(",") !== expected.fired.join(",")
    ) {
      throw new Error(
        `oracle/production launch-lane mismatch for ${name}: oracle ${String(expected.winner)} (${expected.action}, [${expected.fired.join(",")}]) vs live ${String(live.winner)} (${live.action}, [${live.fired.join(",")}])`,
      );
    }
    cases.push({
      name,
      input: { ...launchLaneWireInput(branches) },
      expected: {
        winner: expected.winner,
        action: expected.action,
        fired: [...expected.fired],
      },
    });
  }
  if (new Set(cases.map((entry) => entry.name)).size !== cases.length) {
    throw new Error("launch-lane fixture case names collide");
  }
  return { cases };
}

if (import.meta.main) {
  const fixture = buildLaunchLaneFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
