// Generates the Blood parity fixture table for the rebalance-lane decision
// assembly (`native/blood/rebalance_lane_kernels.blood`, orchestrator-v1 S4f).
//
// Oracle: `engine/blood-rebalance-lane.ts` (`evaluateRebalanceLaneOracle`), the
// integer mirror of the rebalance lane branch chain (`decidePhase2Position` in
// `engine/cycle/live-rebalance-evaluation.ts`). Every case is cross-checked
// against the live chain's own ordering rule (the first firing branch returns
// its decision and ends the lane) so the winner, the action and the ordered
// firing-branch list stay 1:1 with today's production assembly.
//
// Coverage: all 2^9 branch combinations (bit i = branch i fires).
//
// Regenerate with: bun run scripts/blood/gen-rebalance-lane-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REBALANCE_LANE_BRANCHES,
  emptyRebalanceLaneBranches,
  evaluateRebalanceLaneOracle,
  rebalanceLaneWireInput,
  type RebalanceLaneBranch,
  type RebalanceLaneBranches,
} from "../../engine/blood-rebalance-lane.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/rebalance-lane-cases.json",
);

interface RebalanceLaneExpectedFixture {
  readonly winner: string | null;
  readonly action: string;
  readonly fired: readonly string[];
}

export interface RebalanceLaneCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean>;
  readonly expected: RebalanceLaneExpectedFixture;
}

export interface RebalanceLaneFixture {
  readonly cases: readonly RebalanceLaneCaseFixture[];
}

/** The live chain's own action for each branch, restated independently of the
 *  oracle's tag table so a drifted oracle cannot pass its own check. */
const LIVE_ACTION: Readonly<Record<RebalanceLaneBranch, string>> = {
  "bonus-stage-hold": "HOLD",
  exit: "EXIT",
  "runner-reposition": "REBALANCE",
  redistribution: "REBALANCE",
  "maker-unwind-place": "REBALANCE",
  "maker-unwind-hold": "HOLD",
  "maker-unwind-force-exit": "EXIT",
  rebalance: "REBALANCE",
  hold: "HOLD",
};

/** The live chain's own rule, restated from the inputs. Independent of the
 *  oracle's output so a reordered oracle cannot pass its own check. */
function liveChainOutcome(branches: RebalanceLaneBranches) {
  const fired: RebalanceLaneBranch[] = [];
  for (const branch of REBALANCE_LANE_BRANCHES) {
    if (branches[branch]) fired.push(branch);
  }
  const winner = fired[0] ?? null;
  const action = winner === null ? "NONE" : LIVE_ACTION[winner];
  return { winner, action, fired };
}

export function buildRebalanceLaneFixture(): RebalanceLaneFixture {
  const cases: RebalanceLaneCaseFixture[] = [];
  const total = 1 << REBALANCE_LANE_BRANCHES.length;
  for (let mask = 0; mask < total; mask += 1) {
    const branches = emptyRebalanceLaneBranches();
    REBALANCE_LANE_BRANCHES.forEach((branch, index) => {
      branches[branch] = (mask & (1 << index)) !== 0;
    });
    const name = `rl:${REBALANCE_LANE_BRANCHES.filter((branch) => branches[branch]).join("+") || "none"}`;
    const expected = evaluateRebalanceLaneOracle(branches);
    const live = liveChainOutcome(branches);
    if (
      live.winner !== expected.winner ||
      live.action !== expected.action ||
      live.fired.join(",") !== expected.fired.join(",")
    ) {
      throw new Error(
        `oracle/production rebalance-lane mismatch for ${name}: oracle ${String(expected.winner)} (${expected.action}, [${expected.fired.join(",")}]) vs live ${String(live.winner)} (${live.action}, [${live.fired.join(",")}])`,
      );
    }
    cases.push({
      name,
      input: { ...rebalanceLaneWireInput(branches) },
      expected: {
        winner: expected.winner,
        action: expected.action,
        fired: [...expected.fired],
      },
    });
  }
  if (new Set(cases.map((entry) => entry.name)).size !== cases.length) {
    throw new Error("rebalance-lane fixture case names collide");
  }
  return { cases };
}

if (import.meta.main) {
  const fixture = buildRebalanceLaneFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
