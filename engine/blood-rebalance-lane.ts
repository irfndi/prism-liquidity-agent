/**
 * Pure TypeScript oracle for the Blood rebalance-lane decision assembly
 * (orchestrator-v1 slice S4f).
 *
 * Mirrors the ordered branch chain of `decidePhase2Position`
 * (`engine/cycle/live-rebalance-evaluation.ts`): the lane evaluates one branch
 * after another for a position and the first branch that returns a decision
 * ends the lane — bonus-stage hold → phase-2 EXIT (net-bleed / volatility) →
 * runner reposition (chase-up / relist) → redistribution → maker-unwind
 * (place / hold / force-exit) → generic rebalance → hold. The assembly takes
 * the per-branch firing verdicts (each branch stays its own live check plus the
 * TypeScript host float projection and audit row) and decides the winning
 * branch and its action. The Blood assembly in
 * `native/blood/rebalance_lane_kernels.blood` is parity-checked against this
 * oracle (fixture + orchestrator round-trip) and shadow-compared at the live
 * `decidePhase2Position` call site. The TypeScript decision stays
 * authoritative; the Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import {
  REBALANCE_LANE_ACTIONS,
  REBALANCE_LANE_BRANCH_TAGS,
  type BloodOrchestratorRebalanceLaneInput,
} from "./blood-orchestrator-protocol.js";

/** Rebalance-lane branches in live precedence order (the first firing branch
 *  returns its decision and ends the lane). The vocabulary is owned by the wire
 *  contract so the oracle, the Blood frame and the live chain cannot drift. */
export const REBALANCE_LANE_BRANCHES = REBALANCE_LANE_BRANCH_TAGS;

export type RebalanceLaneBranch = (typeof REBALANCE_LANE_BRANCHES)[number];

export type RebalanceLaneBranches = Record<RebalanceLaneBranch, boolean>;

export interface RebalanceLaneVerdict {
  readonly winner: RebalanceLaneBranch | null;
  readonly action: "EXIT" | "REBALANCE" | "HOLD" | "NONE";
  readonly fired: readonly RebalanceLaneBranch[];
}

/** Branch map with every branch unfired (the undecided lane baseline). */
export function emptyRebalanceLaneBranches(): RebalanceLaneBranches {
  return {
    "bonus-stage-hold": false,
    exit: false,
    "runner-reposition": false,
    redistribution: false,
    "maker-unwind-place": false,
    "maker-unwind-hold": false,
    "maker-unwind-force-exit": false,
    rebalance: false,
    hold: false,
  };
}

/** Rebalance-lane verdict over the per-branch firing verdicts (integer-exact). */
export function evaluateRebalanceLaneOracle(input: RebalanceLaneBranches): RebalanceLaneVerdict {
  const fired = REBALANCE_LANE_BRANCHES.filter((branch) => input[branch]);
  const winner = fired[0] ?? null;
  const action = winner === null ? "NONE" : REBALANCE_LANE_ACTIONS[winner];
  return { winner, action, fired };
}

/** Branch tag → snake_case wire field of the `rebalance_lane_inputs` document. */
const REBALANCE_LANE_WIRE_KEY: Readonly<
  Record<RebalanceLaneBranch, keyof BloodOrchestratorRebalanceLaneInput>
> = {
  "bonus-stage-hold": "bonus_stage_hold",
  exit: "exit",
  "runner-reposition": "runner_reposition",
  redistribution: "redistribution",
  "maker-unwind-place": "maker_unwind_place",
  "maker-unwind-hold": "maker_unwind_hold",
  "maker-unwind-force-exit": "maker_unwind_force_exit",
  rebalance: "rebalance",
  hold: "hold",
};

/** Map the branch map to the snake_case orchestrator wire document. */
export function rebalanceLaneWireInput(
  input: RebalanceLaneBranches,
): BloodOrchestratorRebalanceLaneInput {
  const wire: BloodOrchestratorRebalanceLaneInput = {
    bonus_stage_hold: false,
    exit: false,
    runner_reposition: false,
    redistribution: false,
    maker_unwind_place: false,
    maker_unwind_hold: false,
    maker_unwind_force_exit: false,
    rebalance: false,
    hold: false,
  };
  for (const branch of REBALANCE_LANE_BRANCHES) {
    wire[REBALANCE_LANE_WIRE_KEY[branch]] = input[branch];
  }
  return wire;
}

/** Maker-unwind wiring decision action → the lane branch tag it fires. */
export function makerUnwindLaneBranch(action: "EXIT" | "REBALANCE" | "HOLD"): RebalanceLaneBranch {
  if (action === "REBALANCE") return "maker-unwind-place";
  if (action === "HOLD") return "maker-unwind-hold";
  return "maker-unwind-force-exit";
}
