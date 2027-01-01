/**
 * Pure TypeScript oracle for the Blood exit-ladder decision assembly
 * (orchestrator-v1 slice S4b).
 *
 * Mirrors the normal-lane economic exit chain (`firstEconomicExit` in
 * `engine/cycle/live-exit-evaluation.ts`): the ordered gate precedence over the
 * per-gate firing verdicts the live chain already computed, the EXIT confidence
 * the winning gate carries, and the ordered list of firing gates. The Blood
 * assembly in `native/blood/exit_ladder_kernels.blood` is parity-checked
 * against this oracle (fixture + orchestrator round-trip) and shadow-compared
 * at the live `firstEconomicExit` call site. The TypeScript verdict stays
 * authoritative; the Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import type { BloodOrchestratorExitLadderInput } from "./blood-orchestrator-protocol.js";

/** Economic exit gates in live precedence order (first firing gate wins). */
export const EXIT_LADDER_GATES = [
  "wave-riding",
  "volume-authenticity",
  "fee-decay",
  "fee-death",
  "fee-il",
  "yield-regression",
  "trailing-tp",
  "trailing-stop",
] as const;

export type ExitLadderGate = (typeof EXIT_LADDER_GATES)[number];

/** Confidence the live EXIT decision carries for each winning gate, in ppm. */
const EXIT_LADDER_CONFIDENCE_PPM: Readonly<Record<ExitLadderGate, number>> = {
  "wave-riding": 1_000_000,
  "volume-authenticity": 800_000,
  "fee-decay": 800_000,
  "fee-death": 700_000,
  "fee-il": 750_000,
  "yield-regression": 1_000_000,
  "trailing-tp": 1_000_000,
  "trailing-stop": 800_000,
};

/** Per-gate firing verdicts of one position's economic exit chain. */
export interface ExitLadderInput {
  readonly gates: Readonly<Record<ExitLadderGate, boolean>>;
}

export interface ExitLadderVerdict {
  readonly winner: ExitLadderGate | null;
  readonly action: "EXIT" | "HOLD";
  readonly confidencePpm: number;
  readonly fired: readonly ExitLadderGate[];
}

/** Gate map with every gate unfired (the ladder's HOLD baseline). */
export function emptyExitLadderGates(): Record<ExitLadderGate, boolean> {
  return {
    "wave-riding": false,
    "volume-authenticity": false,
    "fee-decay": false,
    "fee-death": false,
    "fee-il": false,
    "yield-regression": false,
    "trailing-tp": false,
    "trailing-stop": false,
  };
}

/** Exit-ladder verdict over the per-gate firing verdicts (integer-exact). */
export function evaluateExitLadderOracle(input: ExitLadderInput): ExitLadderVerdict {
  const fired = EXIT_LADDER_GATES.filter((gate) => input.gates[gate]);
  const winner = fired[0] ?? null;
  return {
    winner,
    action: winner === null ? "HOLD" : "EXIT",
    confidencePpm: winner === null ? 0 : EXIT_LADDER_CONFIDENCE_PPM[winner],
    fired,
  };
}

/** Map the ladder operands to the snake_case orchestrator wire document. */
export function exitLadderWireInput(input: ExitLadderInput): BloodOrchestratorExitLadderInput {
  return {
    wave_riding: input.gates["wave-riding"],
    volume_auth: input.gates["volume-authenticity"],
    fee_decay: input.gates["fee-decay"],
    fee_death: input.gates["fee-death"],
    fee_il: input.gates["fee-il"],
    yield_regression: input.gates["yield-regression"],
    trailing_tp: input.gates["trailing-tp"],
    trailing_stop: input.gates["trailing-stop"],
  };
}
