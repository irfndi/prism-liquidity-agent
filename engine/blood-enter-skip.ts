/**
 * Pure TypeScript oracle for the Blood capacity-style ENTER skip ladder
 * (orchestrator-v1 slice S4e).
 *
 * Mirrors the ordered skip ladder of `runEnterQualityGates`
 * (`engine/cycle/live-enter-quality-gates.ts`): every gate is a capacity-style
 * skip (audited + warning memory, no entry-failure backoff, applied proposals
 * retained for retry) evaluated in a fixed order, and the first firing gate
 * skips the ENTER. The assembly takes the per-gate firing verdicts (each gate
 * stays its own live check plus the TypeScript host float projection and audit
 * row) and decides the winning skip gate and the ordered firing-gate list. The
 * Blood assembly in `native/blood/enter_skip_kernels.blood` is parity-checked
 * against this oracle (fixture + orchestrator round-trip) and shadow-compared
 * at the live `runEnterQualityGates` call site. The TypeScript verdict stays
 * authoritative; the Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import {
  ENTER_SKIP_GATE_TAGS,
  type BloodOrchestratorEnterSkipInput,
} from "./blood-orchestrator-protocol.js";

/** Capacity-style ENTER skip gates in live precedence order (first firing
 *  gate skips the ENTER). The vocabulary is owned by the wire contract so the
 *  oracle, the Blood frame and the live chain cannot drift apart. */
export const ENTER_SKIP_GATES = ENTER_SKIP_GATE_TAGS;

export type EnterSkipGate = (typeof ENTER_SKIP_GATES)[number];

export type EnterSkipGates = Record<EnterSkipGate, boolean>;

export interface EnterSkipVerdict {
  readonly winner: EnterSkipGate | null;
  readonly action: "SKIP" | "PROCEED";
  readonly fired: readonly EnterSkipGate[];
}

/** Gate map with every gate unfired (the proceed baseline). */
export function emptyEnterSkipGates(): EnterSkipGates {
  return {
    "sol-bid-band": false,
    "sibling-route": false,
    "dynamic-fee": false,
    "paper-quality": false,
    "paper-fee-il-memory": false,
    "bin-crowding": false,
  };
}

/** Enter-skip ladder verdict over the per-gate firing verdicts (integer-exact). */
export function evaluateEnterSkipOracle(input: EnterSkipGates): EnterSkipVerdict {
  const fired = ENTER_SKIP_GATES.filter((gate) => input[gate]);
  const winner = fired[0] ?? null;
  return { winner, action: winner === null ? "PROCEED" : "SKIP", fired };
}

/** Gate tag → snake_case wire field of the `enter_skip_inputs` document. */
const ENTER_SKIP_WIRE_KEY: Readonly<Record<EnterSkipGate, keyof BloodOrchestratorEnterSkipInput>> =
  {
    "sol-bid-band": "sol_bid_band",
    "sibling-route": "sibling_route",
    "dynamic-fee": "dynamic_fee",
    "paper-quality": "paper_quality",
    "paper-fee-il-memory": "paper_fee_il_memory",
    "bin-crowding": "bin_crowding",
  };

/** Map the gate map to the snake_case orchestrator wire document. */
export function enterSkipWireInput(input: EnterSkipGates): BloodOrchestratorEnterSkipInput {
  const wire: BloodOrchestratorEnterSkipInput = {
    sol_bid_band: false,
    sibling_route: false,
    dynamic_fee: false,
    paper_quality: false,
    paper_fee_il_memory: false,
    bin_crowding: false,
  };
  for (const gate of ENTER_SKIP_GATES) {
    wire[ENTER_SKIP_WIRE_KEY[gate]] = input[gate];
  }
  return wire;
}
