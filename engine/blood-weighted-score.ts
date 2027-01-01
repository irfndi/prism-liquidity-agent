/**
 * Pure TypeScript oracle for the Blood weighted-score ordering decision
 * assembly (orchestrator-v1 slice S4h).
 *
 * Mirrors the composite branch order of `evaluateEnterCandidateVerdict`
 * (`engine/cycle/decide-pool.ts`): the candidate-gate failure preempts the
 * weighted-score leg (the score is only computed once the gates pass), and the
 * weighted-score leg admits the candidate only when its host-quantized ppm
 * score is STRICTLY greater than the quantized policy threshold — a null score
 * or threshold rejects (fail-closed). The float weighted sum
 * (`weightedEntryScore`) and its ppm projection (`quantizePpm`) stay in
 * TypeScript per the float-boundary rule; the ordering over the quantized
 * integers is the Blood assembly in `native/blood/weighted_score_kernels.blood`.
 * It is parity-checked against this oracle (fixture + orchestrator round-trip)
 * and shadow-compared at the live `evaluateEnterCandidateVerdict` call site.
 * The TypeScript decision stays authoritative; the Blood assembly is a
 * default-off shadow behind `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import {
  WEIGHTED_SCORE_GATE_ACTIONS,
  WEIGHTED_SCORE_GATES,
  type BloodOrchestratorWeightedScoreInput,
} from "./blood-orchestrator-protocol.js";

/** Weighted-score ordering gates in live precedence order (a candidate-gate
 *  failure ends the ordering before the score leg is considered). The
 *  vocabulary is owned by the wire contract so the oracle, the Blood frame and
 *  the live logic cannot drift. */
export const WEIGHTED_SCORE_ORDERING_GATES = WEIGHTED_SCORE_GATES;

type WeightedScoreGate = (typeof WEIGHTED_SCORE_ORDERING_GATES)[number];

/** Integer operands of the weighted-score ordering (the host float projection
 *  has already quantized the score and the threshold to ppm). */
export interface WeightedScoreOrderingInput {
  /** The candidate-gate assembly passed (`failures.length === 0`). */
  readonly candidateGatesPassed: boolean;
  /** Host-quantized weighted entry score in ppm (`quantizePpm`), null when not computed. */
  readonly entryScorePpm: number | null;
  /** Policy `weightedEntryScoreThresholdPpm`, null when unset. */
  readonly thresholdPpm: number | null;
}

export interface WeightedScoreVerdict {
  readonly winner: WeightedScoreGate | null;
  readonly action: "REJECT" | "PASS";
  readonly fired: readonly WeightedScoreGate[];
}

/** Strict ppm comparison: null on either operand or `score <= threshold` rejects. */
function weightedScoreLegRejected(input: WeightedScoreOrderingInput): boolean {
  return (
    input.entryScorePpm === null ||
    input.thresholdPpm === null ||
    !(input.entryScorePpm > input.thresholdPpm)
  );
}

/** Weighted-score ordering verdict over the quantized operands (integer-exact). */
export function evaluateWeightedScoreOracle(
  input: WeightedScoreOrderingInput,
): WeightedScoreVerdict {
  const fired: WeightedScoreGate[] = [];
  if (!input.candidateGatesPassed) {
    fired.push("candidate-gate");
  } else if (weightedScoreLegRejected(input)) {
    fired.push("weighted-score");
  }
  const winner = fired[0] ?? null;
  const action = winner === null ? "PASS" : WEIGHTED_SCORE_GATE_ACTIONS[winner];
  return { winner, action, fired };
}

/** Map the ordering operands to the snake_case orchestrator wire document. */
export function weightedScoreWireInput(
  input: WeightedScoreOrderingInput,
): BloodOrchestratorWeightedScoreInput {
  return {
    candidate_gate_passed: input.candidateGatesPassed,
    entry_score_ppm: input.entryScorePpm,
    threshold_ppm: input.thresholdPpm,
  };
}
