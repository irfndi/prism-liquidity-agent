/**
 * Pure TypeScript oracle for the Blood enter-quality decision assembly
 * (orchestrator-v1 slice S4d).
 *
 * Mirrors the shared ENTER quality gate ladder (`checkEnterQualityGates` in
 * `engine/cycle/live-entry-gates.ts`): the live chain evaluates the gates in
 * order and the first firing gate rejects the ENTER, so the assembly takes the
 * per-gate firing verdicts (each gate stays its own Blood kernel plus the
 * TypeScript host float projection and audit row) and decides the winning gate
 * and the ordered firing-gate list. The Blood assembly in
 * `native/blood/enter_quality_kernels.blood` is parity-checked against this
 * oracle (fixture + orchestrator round-trip) and shadow-compared at the live
 * `checkEnterQualityGates` call site. The TypeScript verdict stays
 * authoritative; the Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import {
  ENTER_QUALITY_GATE_TAGS,
  type BloodOrchestratorEnterQualityInput,
} from "./blood-orchestrator-protocol.js";

/** Shared ENTER quality gates in live precedence order (first firing gate
 *  rejects). The vocabulary is owned by the wire contract so the oracle, the
 *  Blood frame and the live chain cannot drift apart. */
export const ENTER_QUALITY_GATES = ENTER_QUALITY_GATE_TAGS;

export type EnterQualityGate = (typeof ENTER_QUALITY_GATES)[number];

export type EnterQualityGates = Record<EnterQualityGate, boolean>;

export interface EnterQualityVerdict {
  readonly winner: EnterQualityGate | null;
  readonly action: "REJECT" | "PASS";
  readonly fired: readonly EnterQualityGate[];
}

/** Gate map with every gate unfired (the pass baseline). */
export function emptyEnterQualityGates(): EnterQualityGates {
  return {
    "runner-drift-gate": false,
    "regime-gate": false,
    "ta-gate": false,
    "drift-gate": false,
    "falling-knife-gate": false,
    "overextension-gate": false,
    "fee-il-gate": false,
    "fee-volatility-gate": false,
    "lvr-gate": false,
  };
}

/** Enter-quality verdict over the per-gate firing verdicts (integer-exact). */
export function evaluateEnterQualityOracle(input: EnterQualityGates): EnterQualityVerdict {
  const fired = ENTER_QUALITY_GATES.filter((gate) => input[gate]);
  const winner = fired[0] ?? null;
  return { winner, action: winner === null ? "PASS" : "REJECT", fired };
}

/** Gate tag → snake_case wire field of the `enter_quality_inputs` document. */
const ENTER_QUALITY_WIRE_KEY: Readonly<
  Record<EnterQualityGate, keyof BloodOrchestratorEnterQualityInput>
> = {
  "runner-drift-gate": "runner_drift",
  "regime-gate": "regime",
  "ta-gate": "ta",
  "drift-gate": "drift",
  "falling-knife-gate": "falling_knife",
  "overextension-gate": "overextension",
  "fee-il-gate": "fee_il",
  "fee-volatility-gate": "fee_volatility",
  "lvr-gate": "lvr",
};

/** Map the gate map to the snake_case orchestrator wire document. */
export function enterQualityWireInput(
  input: EnterQualityGates,
): BloodOrchestratorEnterQualityInput {
  const wire: BloodOrchestratorEnterQualityInput = {
    runner_drift: false,
    regime: false,
    ta: false,
    drift: false,
    falling_knife: false,
    overextension: false,
    fee_il: false,
    fee_volatility: false,
    lvr: false,
  };
  for (const gate of ENTER_QUALITY_GATES) {
    wire[ENTER_QUALITY_WIRE_KEY[gate]] = input[gate];
  }
  return wire;
}
