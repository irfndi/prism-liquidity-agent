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
import {
  EXIT_LADDER_GATE_TAGS,
  type BloodOrchestratorExitLadderInput,
} from "./blood-orchestrator-protocol.js";

/** Economic exit gates in live precedence order (first firing gate wins). The
 *  vocabulary is owned by the wire contract so the oracle, the Blood frame and
 *  the live chain cannot drift apart. */
export const EXIT_LADDER_GATES = EXIT_LADDER_GATE_TAGS;

export type ExitLadderGate = (typeof EXIT_LADDER_GATES)[number];

/** Confidence the live EXIT decision carries for each winning gate, in ppm. */
export const EXIT_LADDER_CONFIDENCE_PPM: Readonly<Record<ExitLadderGate, number>> = {
  "wave-riding": 1_000_000,
  "volume-authenticity": 800_000,
  "fee-decay": 800_000,
  "fee-death": 700_000,
  "fee-il": 750_000,
  "yield-regression": 1_000_000,
  "trailing-tp": 1_000_000,
  "trailing-stop": 800_000,
};

/**
 * Per-gate firing verdicts of one position's economic exit chain. The live
 * chain short-circuits, so `gates` carries the evaluated prefix only: the
 * winner is `true` and every gate after it stays `false` whether or not it
 * would have fired. Precedence across gates is proven by the fixture table.
 */
export type ExitLadderGates = Record<ExitLadderGate, boolean>;

export interface ExitLadderInput {
  readonly gates: Readonly<ExitLadderGates>;
}

export interface ExitLadderVerdict {
  readonly winner: ExitLadderGate | null;
  readonly action: "EXIT" | "HOLD";
  readonly confidencePpm: number;
  readonly fired: readonly ExitLadderGate[];
}

/** Gate map with every gate unfired (the ladder's HOLD baseline). */
export function emptyExitLadderGates(): ExitLadderGates {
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

/** Gate tag → snake_case wire field of the `exit_ladder_inputs` document. */
const EXIT_LADDER_WIRE_KEY: Readonly<
  Record<ExitLadderGate, keyof BloodOrchestratorExitLadderInput>
> = {
  "wave-riding": "wave_riding",
  "volume-authenticity": "volume_auth",
  "fee-decay": "fee_decay",
  "fee-death": "fee_death",
  "fee-il": "fee_il",
  "yield-regression": "yield_regression",
  "trailing-tp": "trailing_tp",
  "trailing-stop": "trailing_stop",
};

function emptyExitLadderWireInput(): BloodOrchestratorExitLadderInput {
  return {
    wave_riding: false,
    volume_auth: false,
    fee_decay: false,
    fee_death: false,
    fee_il: false,
    yield_regression: false,
    trailing_tp: false,
    trailing_stop: false,
  };
}

/** Map the ladder operands to the snake_case orchestrator wire document. */
export function exitLadderWireInput(input: ExitLadderInput): BloodOrchestratorExitLadderInput {
  const wire = emptyExitLadderWireInput();
  for (const gate of EXIT_LADDER_GATES) wire[EXIT_LADDER_WIRE_KEY[gate]] = input.gates[gate];
  return wire;
}
