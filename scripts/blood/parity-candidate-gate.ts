// Parity family: candidate-gate decision assembly (orchestrator-v1 slice S4a).
//
// Oracle: `engine/blood-candidate-gates.ts` (`evaluateCandidateGateOracle`),
// the integer mirror of `evaluateCandidateGates`'s quantized branch in
// `engine/strategy-service.ts`. Fixtures come from
// `scripts/blood/gen-candidate-gate-fixtures.ts`; the Blood assembly lives in
// `native/blood/candidate_gate_kernels.blood`. Extracted from parity.ts to keep
// that gate file under the repository file-size cap.
import type { Diff } from "./parity-types.js";
import { z } from "zod";
import {
  evaluateCandidateGateOracle,
  type CandidateGateInput,
} from "../../engine/blood-candidate-gates.js";

// ─── Fixture schemas ─────────────────────────────────────────────────────────

const candidateGateLegSchema = z.enum([
  "feeIlRatio",
  "volumeAuthenticity",
  "binUtilization",
  "tvlUsd",
]);

const candidateGateInputSchema = z.object({
  fee_il_known: z.boolean(),
  fee_il_ratio_ppm: z.number().int().nullable(),
  min_fee_il_ratio_ppm: z.number().int().nullable(),
  volume_auth_known: z.boolean(),
  volume_auth_milli: z.number().int().nullable(),
  min_volume_auth_milli: z.number().int().nullable(),
  bin_util_known: z.boolean(),
  bin_util_active: z.number().int().nullable(),
  bin_util_total: z.number().int().nullable(),
  bin_util_threshold_bps: z.number().int(),
  tvl_micro: z.number().int().nullable(),
  candidate_tvl_floor_micro: z.number().int().nullable(),
});

const candidateGateExpectedSchema = z.object({
  fee_il_passes: z.boolean(),
  volume_auth_passes: z.boolean(),
  bin_utilization_passes: z.boolean(),
  tvl_passes: z.boolean(),
  passed: z.boolean(),
  failures: z.array(candidateGateLegSchema),
});

const candidateGateCaseSchema = z.object({
  name: z.string(),
  input: candidateGateInputSchema,
  expected: candidateGateExpectedSchema,
});

const candidateGateFixtureSchema = z.object({
  cases: z.array(candidateGateCaseSchema).min(1),
});

const candidateGateRowSchema = z.object({
  name: z.string(),
  fee_il_passes: z.boolean(),
  volume_auth_passes: z.boolean(),
  bin_utilization_passes: z.boolean(),
  tvl_passes: z.boolean(),
  passed: z.boolean(),
  failures: z.array(z.string()),
});

type CandidateGateCase = z.infer<typeof candidateGateCaseSchema>;
type CandidateGateRow = z.infer<typeof candidateGateRowSchema>;

function microOrNull(value: number | null): bigint | null {
  return value === null ? null : BigInt(value);
}

function toOracleInput(c: CandidateGateCase): CandidateGateInput {
  return {
    feeIlKnown: c.input.fee_il_known,
    feeIlRatioPpm: c.input.fee_il_ratio_ppm,
    minFeeIlRatioPpm: c.input.min_fee_il_ratio_ppm,
    volumeAuthKnown: c.input.volume_auth_known,
    volumeAuthMilli: c.input.volume_auth_milli,
    minVolumeAuthMilli: c.input.min_volume_auth_milli,
    binUtilKnown: c.input.bin_util_known,
    binUtilActive: c.input.bin_util_active,
    binUtilTotal: c.input.bin_util_total,
    binUtilThresholdBps: c.input.bin_util_threshold_bps,
    tvlMicro: microOrNull(c.input.tvl_micro),
    candidateTvlFloorMicro: microOrNull(c.input.candidate_tvl_floor_micro),
  };
}

export const candidateGate = {
  id: "candidate-gate",
  fixture: "fixtures/candidate-gate-cases.json",
  checkFixture(text: string): Diff[] {
    const parsed = candidateGateFixtureSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return [`candidate-gate fixture malformed: ${parsed.error.message}`];
    const stale: Diff[] = [];
    for (const c of parsed.data.cases) {
      const want = evaluateCandidateGateOracle(toOracleInput(c));
      if (want.passed !== c.expected.passed) {
        stale.push(
          `${c.name}.passed: TS now ${String(want.passed)}, fixture ${String(c.expected.passed)}`,
        );
      }
      if (want.failures.join(",") !== c.expected.failures.join(",")) {
        stale.push(
          `${c.name}.failures: TS now [${want.failures.join(",")}], fixture [${c.expected.failures.join(",")}]`,
        );
      }
      if (
        want.feeIlPasses !== c.expected.fee_il_passes ||
        want.volumeAuthPasses !== c.expected.volume_auth_passes ||
        want.binUtilizationPasses !== c.expected.bin_utilization_passes ||
        want.tvlPasses !== c.expected.tvl_passes
      ) {
        stale.push(`${c.name}: leg verdicts differ from the TS oracle`);
      }
    }
    return stale;
  },
  compare(text: string, output: string): Diff[] {
    const cases = candidateGateFixtureSchema.parse(JSON.parse(text)).cases;
    const rows = z.array(candidateGateRowSchema).safeParse(JSON.parse(output));
    if (!rows.success) return [`candidate-gate blood output malformed: ${rows.error.message}`];
    if (rows.data.length !== cases.length) {
      return [`row count blood=${rows.data.length} fixture=${cases.length}`];
    }
    return cases.flatMap((c, index) => {
      const got: CandidateGateRow | undefined = rows.data[index];
      if (got?.name !== c.name) return [`${c.name}: row ${index} is ${got?.name}`];
      const want = evaluateCandidateGateOracle(toOracleInput(c));
      const diffs: Diff[] = [];
      if (got.passed !== want.passed) {
        diffs.push(`${c.name}.passed: blood ${String(got.passed)} ts ${String(want.passed)}`);
      }
      if (got.failures.join(",") !== want.failures.join(",")) {
        diffs.push(
          `${c.name}.failures: blood [${got.failures.join(",")}] ts [${want.failures.join(",")}]`,
        );
      }
      if (
        got.fee_il_passes !== want.feeIlPasses ||
        got.volume_auth_passes !== want.volumeAuthPasses ||
        got.bin_utilization_passes !== want.binUtilizationPasses ||
        got.tvl_passes !== want.tvlPasses
      ) {
        diffs.push(`${c.name}.legs: blood verdict differs from the TS oracle`);
      }
      return diffs;
    });
  },
};
