/**
 * Pure TypeScript oracle for the Blood launch-lane decision assembly
 * (orchestrator-v1 slice S4g).
 *
 * Mirrors the ordered branch chain of the launch lane
 * (`evaluateLaunchExit` and `maybeScaleInRunner` in
 * `engine/cycle/live-exit-launch.ts`): the launch exit chain runs first —
 * equity take-profit (`launch-tp`) then the launch-position exit reason chain
 * the `launch-exit` kernel already decides (timebox → volume-decay → drawdown →
 * fee-il → stale-no-fee) — and the runner scale-in branches (runner dip band,
 * then the winner top-up) are only considered when the launch exit did not
 * fire. The assembly takes the per-branch firing verdicts (each branch stays
 * its own live check plus the TypeScript host float projection and audit row)
 * and decides the winning branch and its action. The Blood assembly in
 * `native/blood/launch_lane_kernels.blood` is parity-checked against this
 * oracle (fixture + orchestrator round-trip) and shadow-compared at the live
 * launch lane call sites. The TypeScript decision stays authoritative; the
 * Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import {
  LAUNCH_LANE_ACTIONS,
  LAUNCH_LANE_BRANCH_TAGS,
  type BloodOrchestratorLaunchLaneInput,
} from "./blood-orchestrator-protocol.js";

/** Launch-lane branches in live precedence order (the launch exit chain ends
 *  the lane before a scale-in branch is considered). The vocabulary is owned
 *  by the wire contract so the oracle, the Blood frame and the live chain
 *  cannot drift. */
export const LAUNCH_LANE_BRANCHES = LAUNCH_LANE_BRANCH_TAGS;

export type LaunchLaneBranch = (typeof LAUNCH_LANE_BRANCHES)[number];

export type LaunchLaneBranches = Record<LaunchLaneBranch, boolean>;

export interface LaunchLaneVerdict {
  readonly winner: LaunchLaneBranch | null;
  readonly action: "EXIT" | "REBALANCE" | "NONE";
  readonly fired: readonly LaunchLaneBranch[];
}

/** Branch map with every branch unfired (the undecided lane baseline). */
export function emptyLaunchLaneBranches(): LaunchLaneBranches {
  return {
    "launch-tp": false,
    timebox: false,
    "volume-decay": false,
    drawdown: false,
    "fee-il": false,
    "stale-no-fee": false,
    "scale-in-runner": false,
    "scale-in-winner": false,
  };
}

/** Launch-lane verdict over the per-branch firing verdicts (integer-exact). */
export function evaluateLaunchLaneOracle(input: LaunchLaneBranches): LaunchLaneVerdict {
  const fired = LAUNCH_LANE_BRANCHES.filter((branch) => input[branch]);
  const winner = fired[0] ?? null;
  const action = winner === null ? "NONE" : LAUNCH_LANE_ACTIONS[winner];
  return { winner, action, fired };
}

/** Launch exit reason → the lane branch it fires (null when the reason is not
 *  one of the five launch-exit branches). The launch-exit kernel owns the
 *  reason chain; the lane only names the winning branch. */
export function launchLaneExitBranch(reason: string | null | undefined): LaunchLaneBranch | null {
  if (reason === "timebox") return "timebox";
  if (reason === "volume-decay") return "volume-decay";
  if (reason === "drawdown") return "drawdown";
  if (reason === "fee-il") return "fee-il";
  if (reason === "stale-no-fee") return "stale-no-fee";
  return null;
}

/** Branch tag → snake_case wire field of the `launch_lane_inputs` document. */
const LAUNCH_LANE_WIRE_KEY: Readonly<
  Record<LaunchLaneBranch, keyof BloodOrchestratorLaunchLaneInput>
> = {
  "launch-tp": "launch_tp",
  timebox: "timebox",
  "volume-decay": "volume_decay",
  drawdown: "drawdown",
  "fee-il": "fee_il",
  "stale-no-fee": "stale_no_fee",
  "scale-in-runner": "scale_in_runner",
  "scale-in-winner": "scale_in_winner",
};

/** Map the branch map to the snake_case orchestrator wire document. */
export function launchLaneWireInput(input: LaunchLaneBranches): BloodOrchestratorLaunchLaneInput {
  const wire: BloodOrchestratorLaunchLaneInput = {
    launch_tp: false,
    timebox: false,
    volume_decay: false,
    drawdown: false,
    fee_il: false,
    stale_no_fee: false,
    scale_in_runner: false,
    scale_in_winner: false,
  };
  for (const branch of LAUNCH_LANE_BRANCHES) {
    wire[LAUNCH_LANE_WIRE_KEY[branch]] = input[branch];
  }
  return wire;
}
