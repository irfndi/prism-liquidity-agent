/**
 * Pure TypeScript oracle for the Blood candidate-gate decision assembly
 * (orchestrator-v1 slice S4a).
 *
 * Mirrors the quantized branch of `evaluateCandidateGates`
 * (`engine/strategy-service.ts`): the four hard ENTER candidate legs over the
 * integer operands the decision core carries on `QuantizedPoolContext`, the
 * ordered failing-leg list and the `passed` verdict. The Blood assembly in
 * `native/blood/candidate_gate_kernels.blood` is parity-checked against this
 * oracle (fixture + orchestrator round-trip) and shadow-compared at the live
 * `evaluateEnterCandidateVerdict` call site. The TypeScript verdict stays
 * authoritative; the Blood assembly is a default-off shadow behind
 * `PRISM_BLOOD_ORCHESTRATOR=shadow`.
 */
import { binUtilizationThresholdBps } from "./bin-utilization.js";
import type { QuantizedPoolContext } from "./cycle/quantized-pool-context.js";
import type { CandidateGateFailure } from "./candidate-gate-contract.js";
import type { BloodOrchestratorCandidateGateInput } from "./blood-orchestrator-protocol.js";

/** `CANDIDATE_BIN_UTILIZATION_MIN` quantized to basis points (0.4 → 4000). */
export const CANDIDATE_GATE_BIN_UTILIZATION_THRESHOLD_BPS = binUtilizationThresholdBps(0.4);

export type CandidateGateLeg = CandidateGateFailure["leg"];

/** Integer operands of the candidate-gate assembly (all pre-quantized). */
export interface CandidateGateInput {
  /** pool.known.feesMeasured: an unmeasured/modeled ratio gets no vote. */
  readonly feeIlKnown: boolean;
  readonly feeIlRatioPpm: number | null;
  readonly minFeeIlRatioPpm: number | null;
  /** pool.known.volumeMeasured: unknown provenance fails closed. */
  readonly volumeAuthKnown: boolean;
  readonly volumeAuthMilli: number | null;
  readonly minVolumeAuthMilli: number | null;
  /** pool.known.binUtilization: unknown provenance fails closed. */
  readonly binUtilKnown: boolean;
  readonly binUtilActive: number | null;
  readonly binUtilTotal: number | null;
  readonly binUtilThresholdBps: number;
  readonly tvlMicro: bigint | null;
  readonly candidateTvlFloorMicro: bigint | null;
}

export interface CandidateGateVerdict {
  readonly feeIlPasses: boolean;
  readonly volumeAuthPasses: boolean;
  readonly binUtilizationPasses: boolean;
  readonly tvlPasses: boolean;
  readonly passed: boolean;
  readonly failures: readonly CandidateGateLeg[];
}

/** x1.5 fee/IL candidate leg: `ratio_ppm * 2 > floor_ppm * 3`. */
function feeIlLegPasses(input: CandidateGateInput): boolean {
  return (
    input.feeIlRatioPpm !== null &&
    input.minFeeIlRatioPpm !== null &&
    input.feeIlRatioPpm * 2 > input.minFeeIlRatioPpm * 3
  );
}

/** Inclusive volume-authenticity floor over milli units (measured required). */
function volumeAuthLegPasses(input: CandidateGateInput): boolean {
  return (
    input.volumeAuthKnown &&
    input.volumeAuthMilli !== null &&
    input.minVolumeAuthMilli !== null &&
    input.volumeAuthMilli >= input.minVolumeAuthMilli
  );
}

/** Strict bin-utilization floor over bps cross-multiplied counts (known required). */
function binUtilizationLegPasses(input: CandidateGateInput): boolean {
  return (
    input.binUtilKnown &&
    input.binUtilActive !== null &&
    input.binUtilTotal !== null &&
    input.binUtilTotal > 0 &&
    input.binUtilActive * 10_000 > input.binUtilThresholdBps * input.binUtilTotal
  );
}

/** Strict TVL floor over once-quantized micro-USD operands. */
function tvlLegPasses(input: CandidateGateInput): boolean {
  return (
    input.tvlMicro !== null &&
    input.candidateTvlFloorMicro !== null &&
    input.tvlMicro > input.candidateTvlFloorMicro
  );
}

/** Candidate-gate verdict over the quantized operands (integer-exact). */
export function evaluateCandidateGateOracle(input: CandidateGateInput): CandidateGateVerdict {
  const feeIlPasses = feeIlLegPasses(input);
  const volumeAuthPasses = volumeAuthLegPasses(input);
  const binUtilizationPasses = binUtilizationLegPasses(input);
  const tvlPasses = tvlLegPasses(input);
  const failures: CandidateGateLeg[] = [];
  if (input.feeIlKnown && !feeIlPasses) failures.push("feeIlRatio");
  if (!input.volumeAuthKnown || !volumeAuthPasses) failures.push("volumeAuthenticity");
  if (!input.binUtilKnown || !binUtilizationPasses) failures.push("binUtilization");
  if (!tvlPasses) failures.push("tvlUsd");
  return {
    feeIlPasses,
    volumeAuthPasses,
    binUtilizationPasses,
    tvlPasses,
    passed: failures.length === 0,
    failures,
  };
}

/** Project the quantized decision context onto the assembly operands. */
export function candidateGateInputFromContext(context: QuantizedPoolContext): CandidateGateInput {
  const { pool, policy } = context;
  return {
    feeIlKnown: pool.known.feesMeasured,
    feeIlRatioPpm: pool.feeIlRatioPpm,
    minFeeIlRatioPpm: policy.minFeeIlRatioPpm,
    volumeAuthKnown: pool.known.volumeMeasured,
    volumeAuthMilli: pool.volumeAuthMilli,
    minVolumeAuthMilli: policy.entryVolumeAuthFloorMilli,
    binUtilKnown: pool.known.binUtilization,
    binUtilActive: pool.binUtilizationActive,
    binUtilTotal: pool.binUtilizationTotal,
    binUtilThresholdBps: CANDIDATE_GATE_BIN_UTILIZATION_THRESHOLD_BPS,
    tvlMicro: pool.tvlMicro,
    candidateTvlFloorMicro: policy.candidateTvlFloorMicro,
  };
}

function wireMicro(value: bigint | null): number | null {
  return value === null ? null : Number(value);
}

/** Map the assembly operands to the snake_case orchestrator wire document. */
export function candidateGateWireInput(
  input: CandidateGateInput,
): BloodOrchestratorCandidateGateInput {
  return {
    fee_il_known: input.feeIlKnown,
    fee_il_ratio_ppm: input.feeIlRatioPpm,
    min_fee_il_ratio_ppm: input.minFeeIlRatioPpm,
    volume_auth_known: input.volumeAuthKnown,
    volume_auth_milli: input.volumeAuthMilli,
    min_volume_auth_milli: input.minVolumeAuthMilli,
    bin_util_known: input.binUtilKnown,
    bin_util_active: input.binUtilActive,
    bin_util_total: input.binUtilTotal,
    bin_util_threshold_bps: input.binUtilThresholdBps,
    tvl_micro: wireMicro(input.tvlMicro),
    candidate_tvl_floor_micro: wireMicro(input.candidateTvlFloorMicro),
  };
}
