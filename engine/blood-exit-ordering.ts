/**
 * Pure TypeScript oracle for the Blood exit-ordering decision assembly
 * (orchestrator-v1 slice S4c).
 *
 * Mirrors the deterministic capital-protection ladder (`checkDeterministicExits`
 * in `engine/cycle/live-exit-evaluation.ts`) and the `decidePositionExit`
 * ordering that wraps it: bonus-stage forced exit → deterministic ladder →
 * bonus-stage suppression → maker-unwind suppression → the economic exit ladder
 * (or its trailing-only non-fresh branch) → the scale-in REBALANCE fallback.
 * The Blood assembly in `native/blood/exit_ordering_kernels.blood` is
 * parity-checked against this oracle (fixture + orchestrator round-trip) and
 * shadow-compared at the live `decidePositionExit` call site. The TypeScript
 * verdict stays authoritative; the Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import {
  DETERMINISTIC_EXIT_GATE_TAGS,
  type BloodOrchestratorExitOrderingInput,
} from "./blood-orchestrator-protocol.js";
import {
  EXIT_LADDER_GATES,
  EXIT_LADDER_CONFIDENCE_PPM,
  type ExitLadderGate,
  type ExitLadderGates,
} from "./blood-exit-ladder.js";

/** Deterministic capital-protection gates in live precedence order (first
 *  firing gate wins). The vocabulary is owned by the wire contract so the
 *  oracle, the Blood frame and the live chain cannot drift apart. */
export const DETERMINISTIC_EXIT_GATES = DETERMINISTIC_EXIT_GATE_TAGS;

export type DeterministicExitGate = (typeof DETERMINISTIC_EXIT_GATES)[number];

export type DeterministicExitGates = Record<DeterministicExitGate, boolean>;

/** Confidence the live deterministic EXIT carries for each winning gate, in
 *  ppm. Every gate is a confidence-1 capital-protection exit except the TVL
 *  velocity exit (confidence 0.85). */
const DETERMINISTIC_EXIT_CONFIDENCE_PPM: Readonly<Record<DeterministicExitGate, number>> = {
  lifecycle: 1_000_000,
  "ta-exhaustion": 1_000_000,
  "ta-profit-lock": 1_000_000,
  w15: 1_000_000,
  "il-dominance": 1_000_000,
  "loss-cap": 1_000_000,
  tremor: 1_000_000,
  "thesis-break": 1_000_000,
  dust: 1_000_000,
  "tvl-drop": 850_000,
  age: 1_000_000,
};

/** Every outcome the assembled exit ordering can carry. */
type ExitOrderingOutcome = "bonus-stage" | DeterministicExitGate | ExitLadderGate | "scale-in";

export interface ExitOrderingInput {
  /** Bonus stage invalidated/expired: a forced confidence-1 EXIT. */
  readonly bonusForced: boolean;
  /** Bonus stage active: suppresses the economic ladder and the scale-in. */
  readonly bonusActive: boolean;
  /** Active maker-unwind window: suppresses the economic ladder and scale-in. */
  readonly makerUnwindActive: boolean;
  /** Cached pool state restricts the economic branch to trailing-tp/trailing-stop. */
  readonly poolStateFresh: boolean;
  /** Scale-in runner decision computed before the deterministic ladder. */
  readonly scaleIn: boolean;
  readonly deterministic: DeterministicExitGates;
  readonly economic: ExitLadderGates;
}

export interface ExitOrderingVerdict {
  readonly winner: ExitOrderingOutcome | null;
  readonly action: "EXIT" | "REBALANCE" | "HOLD";
  readonly confidencePpm: number;
  readonly deterministicFired: readonly DeterministicExitGate[];
  readonly economicFired: readonly ExitLadderGate[];
}

/** Deterministic gate map with every gate unfired (the ladder's HOLD baseline). */
export function emptyDeterministicExitGates(): DeterministicExitGates {
  return {
    lifecycle: false,
    "ta-exhaustion": false,
    "ta-profit-lock": false,
    w15: false,
    "il-dominance": false,
    "loss-cap": false,
    tremor: false,
    "thesis-break": false,
    dust: false,
    "tvl-drop": false,
    age: false,
  };
}

/** Economic winning gate: the full ladder on a fresh pool state, the
 *  trailing-tp/trailing-stop tail only on a cached one. */
function economicWinnerFor(
  input: ExitOrderingInput,
  economicFired: readonly ExitLadderGate[],
): ExitLadderGate | null {
  if (input.poolStateFresh) return economicFired[0] ?? null;
  if (input.economic["trailing-tp"]) return "trailing-tp";
  if (input.economic["trailing-stop"]) return "trailing-stop";
  return null;
}

interface OrderingOutcome {
  readonly winner: ExitOrderingOutcome | null;
  readonly action: ExitOrderingVerdict["action"];
  readonly confidencePpm: number;
}

function decideOrderingOutcome(
  input: ExitOrderingInput,
  deterministicWinner: DeterministicExitGate | null,
  economicFired: readonly ExitLadderGate[],
): OrderingOutcome {
  if (input.bonusForced) {
    return { winner: "bonus-stage", action: "EXIT", confidencePpm: 1_000_000 };
  }
  if (deterministicWinner !== null) {
    return {
      winner: deterministicWinner,
      action: "EXIT",
      confidencePpm: DETERMINISTIC_EXIT_CONFIDENCE_PPM[deterministicWinner],
    };
  }
  if (input.bonusActive || input.makerUnwindActive) {
    return { winner: null, action: "HOLD", confidencePpm: 0 };
  }
  const economicWinner = economicWinnerFor(input, economicFired);
  if (economicWinner !== null) {
    return {
      winner: economicWinner,
      action: "EXIT",
      confidencePpm: EXIT_LADDER_CONFIDENCE_PPM[economicWinner],
    };
  }
  if (input.scaleIn) return { winner: "scale-in", action: "REBALANCE", confidencePpm: 1_000_000 };
  return { winner: null, action: "HOLD", confidencePpm: 0 };
}

/** Exit-ordering verdict over the per-gate firing verdicts (integer-exact). */
export function evaluateExitOrderingOracle(input: ExitOrderingInput): ExitOrderingVerdict {
  const deterministicFired = DETERMINISTIC_EXIT_GATES.filter((gate) => input.deterministic[gate]);
  const economicFired = EXIT_LADDER_GATES.filter((gate) => input.economic[gate]);
  const outcome = decideOrderingOutcome(input, deterministicFired[0] ?? null, economicFired);
  return { ...outcome, deterministicFired, economicFired };
}

/** Deterministic gate tag → snake_case wire field of the `exit_ordering_inputs` document. */
const DETERMINISTIC_EXIT_WIRE_KEY: Readonly<
  Record<DeterministicExitGate, keyof BloodOrchestratorExitOrderingInput>
> = {
  lifecycle: "lifecycle",
  "ta-exhaustion": "ta_exhaustion",
  "ta-profit-lock": "ta_profit_lock",
  w15: "w15",
  "il-dominance": "il_dominance",
  "loss-cap": "loss_cap",
  tremor: "tremor",
  "thesis-break": "thesis_break",
  dust: "dust",
  "tvl-drop": "tvl_drop",
  age: "age",
};

/** Map the ordering operands to the snake_case orchestrator wire document. */
export function exitOrderingWireInput(
  input: ExitOrderingInput,
): BloodOrchestratorExitOrderingInput {
  const wire: BloodOrchestratorExitOrderingInput = {
    bonus_forced: input.bonusForced,
    bonus_active: input.bonusActive,
    maker_unwind_active: input.makerUnwindActive,
    pool_state_fresh: input.poolStateFresh,
    scale_in: input.scaleIn,
    lifecycle: false,
    ta_exhaustion: false,
    ta_profit_lock: false,
    w15: false,
    il_dominance: false,
    loss_cap: false,
    tremor: false,
    thesis_break: false,
    dust: false,
    tvl_drop: false,
    age: false,
    wave_riding: false,
    volume_auth: false,
    fee_decay: false,
    fee_death: false,
    fee_il: false,
    yield_regression: false,
    trailing_tp: false,
    trailing_stop: false,
  };
  for (const gate of DETERMINISTIC_EXIT_GATES) {
    wire[DETERMINISTIC_EXIT_WIRE_KEY[gate]] = input.deterministic[gate];
  }
  wire.wave_riding = input.economic["wave-riding"];
  wire.volume_auth = input.economic["volume-authenticity"];
  wire.fee_decay = input.economic["fee-decay"];
  wire.fee_death = input.economic["fee-death"];
  wire.fee_il = input.economic["fee-il"];
  wire.yield_regression = input.economic["yield-regression"];
  wire.trailing_tp = input.economic["trailing-tp"];
  wire.trailing_stop = input.economic["trailing-stop"];
  return wire;
}
