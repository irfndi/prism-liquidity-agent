// Generates the Blood parity fixture table for the candidate-gate decision
// assembly (`native/blood/candidate_gate_kernels.blood`, orchestrator-v1 S4a).
//
// Oracle: `engine/blood-candidate-gates.ts` (`evaluateCandidateGateOracle`),
// the integer mirror of `evaluateCandidateGates`'s quantized branch in
// `engine/strategy-service.ts`. Every case is cross-checked against the
// production `evaluateCandidateGates` (fed the oracle's leg decisions) so the
// failure list, its order and the `passed` verdict stay 1:1 with today's
// production assembly.
//
// Regenerate with: bun run scripts/blood/gen-candidate-gate-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANDIDATE_GATE_BIN_UTILIZATION_THRESHOLD_BPS,
  candidateGateWireInput,
  evaluateCandidateGateOracle,
  type CandidateGateInput,
} from "../../engine/blood-candidate-gates.js";
import { evaluateCandidateGates } from "../../engine/strategy-service.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/candidate-gate-cases.json",
);

interface CandidateGateExpectedFixture {
  readonly fee_il_passes: boolean;
  readonly volume_auth_passes: boolean;
  readonly bin_utilization_passes: boolean;
  readonly tvl_passes: boolean;
  readonly passed: boolean;
  readonly failures: readonly string[];
}

export interface CandidateGateCaseFixture {
  readonly name: string;
  readonly input: Record<string, boolean | number | null>;
  readonly expected: CandidateGateExpectedFixture;
}

export interface CandidateGateFixture {
  readonly cases: readonly CandidateGateCaseFixture[];
}

const THRESHOLD_BPS = CANDIDATE_GATE_BIN_UTILIZATION_THRESHOLD_BPS;
const TVL_FLOOR_MICRO = 20_000_000_000n;
const TVL_MICRO = 60_000_000_000n;
const MIN_FEE_IL_PPM = 1_000_000;

/** Passing operands for every leg; each case varies one leg or a combination. */
const BASE: CandidateGateInput = {
  feeIlKnown: true,
  feeIlRatioPpm: 2_000_000,
  minFeeIlRatioPpm: MIN_FEE_IL_PPM,
  volumeAuthKnown: true,
  volumeAuthMilli: 900,
  minVolumeAuthMilli: 850,
  binUtilKnown: true,
  binUtilActive: 600,
  binUtilTotal: 1_000,
  binUtilThresholdBps: THRESHOLD_BPS,
  tvlMicro: TVL_MICRO,
  candidateTvlFloorMicro: TVL_FLOOR_MICRO,
};

const cases: CandidateGateCaseFixture[] = [];

function canonicalLegs(legs: readonly string[]): string {
  return legs.join(",");
}

function pushCase(name: string, input: CandidateGateInput): void {
  const expected = evaluateCandidateGateOracle(input);
  const production = evaluateCandidateGates(
    input.feeIlKnown,
    0,
    0,
    input.volumeAuthKnown,
    0,
    0,
    input.binUtilKnown,
    0,
    0,
    0,
    input.volumeAuthMilli ?? undefined,
    input.binUtilActive ?? undefined,
    input.binUtilTotal ?? undefined,
    undefined,
    input.candidateTvlFloorMicro === null
      ? undefined
      : Number(input.candidateTvlFloorMicro) / 1_000_000,
    {
      feeIlRatioPpm: input.feeIlRatioPpm,
      minFeeIlRatioPpm: input.minFeeIlRatioPpm,
      tvlMicro: input.tvlMicro,
      candidateTvlFloorMicro: input.candidateTvlFloorMicro,
    },
    {
      feeIlPasses: expected.feeIlPasses,
      volumeAuthPasses: expected.volumeAuthPasses,
      binUtilizationPasses: expected.binUtilizationPasses,
      tvlPasses: expected.tvlPasses,
    },
  );
  const productionLegs = production.failures.map((failure) => failure.leg);
  if (
    production.passed !== expected.passed ||
    canonicalLegs(productionLegs) !== canonicalLegs(expected.failures)
  ) {
    throw new Error(
      `oracle/production assembly mismatch for ${name}: oracle ${canonicalLegs(expected.failures)} (${String(expected.passed)}) vs production ${canonicalLegs(productionLegs)} (${String(production.passed)})`,
    );
  }
  cases.push({
    name,
    input: { ...candidateGateWireInput(input) },
    expected: {
      fee_il_passes: expected.feeIlPasses,
      volume_auth_passes: expected.volumeAuthPasses,
      bin_utilization_passes: expected.binUtilizationPasses,
      tvl_passes: expected.tvlPasses,
      passed: expected.passed,
      failures: [...expected.failures],
    },
  });
}

function feeIlBoundaryCases(): void {
  for (const minPpm of [600_000, MIN_FEE_IL_PPM, 2_500_000]) {
    const floor = Math.floor((minPpm * 3) / 2);
    for (const delta of [-1, 0, 1]) {
      const ratio = floor + delta;
      pushCase(`fee-il-min-${minPpm}-ratio-${delta}`, {
        ...BASE,
        feeIlRatioPpm: ratio,
        minFeeIlRatioPpm: minPpm,
      });
    }
  }
  pushCase("fee-il-unknown-ratio", { ...BASE, feeIlRatioPpm: null });
  pushCase("fee-il-unknown-ratio-unmeasured", {
    ...BASE,
    feeIlKnown: false,
    feeIlRatioPpm: 100_000,
  });
  pushCase("fee-il-missing-floor", { ...BASE, minFeeIlRatioPpm: null });
  pushCase("fee-il-unmeasured-missing-floor", {
    ...BASE,
    feeIlKnown: false,
    minFeeIlRatioPpm: null,
  });
  pushCase("fee-il-zero-ratio", { ...BASE, feeIlRatioPpm: 0 });
}

function volumeBoundaryCases(): void {
  for (const floor of [0, 700, 850, 1_000]) {
    for (const delta of [-1, 0, 1]) {
      const auth = floor + delta;
      if (auth < 0 || auth > 1_000) continue;
      pushCase(`volume-floor-${floor}-delta-${delta}`, {
        ...BASE,
        volumeAuthMilli: auth,
        minVolumeAuthMilli: floor,
      });
    }
  }
  pushCase("volume-unknown-provenance", {
    ...BASE,
    volumeAuthKnown: false,
    volumeAuthMilli: 950,
  });
  pushCase("volume-unknown-provenance-null", {
    ...BASE,
    volumeAuthKnown: false,
    volumeAuthMilli: null,
  });
  pushCase("volume-null-milli", { ...BASE, volumeAuthMilli: null });
  pushCase("volume-missing-floor", { ...BASE, minVolumeAuthMilli: null });
  pushCase("volume-floor-out-of-range", {
    ...BASE,
    minVolumeAuthMilli: 1_001,
    volumeAuthMilli: 1_000,
  });
}

function binBoundaryCases(): void {
  pushCase("bin-at-threshold", { ...BASE, binUtilActive: 400, binUtilTotal: 1_000 });
  pushCase("bin-one-above-threshold", { ...BASE, binUtilActive: 401, binUtilTotal: 1_000 });
  pushCase("bin-one-below-threshold", { ...BASE, binUtilActive: 399, binUtilTotal: 1_000 });
  pushCase("bin-empty", { ...BASE, binUtilActive: 0, binUtilTotal: 0 });
  pushCase("bin-zero-total-stocked", { ...BASE, binUtilActive: 1, binUtilTotal: 0 });
  pushCase("bin-full", { ...BASE, binUtilActive: 1_000, binUtilTotal: 1_000 });
  pushCase("bin-unknown-provenance", { ...BASE, binUtilKnown: false, binUtilActive: 900 });
  pushCase("bin-null-active", { ...BASE, binUtilActive: null });
  pushCase("bin-null-total", { ...BASE, binUtilTotal: null });
  pushCase("bin-odd-ratio-above", { ...BASE, binUtilActive: 401, binUtilTotal: 1_001 });
  pushCase("bin-odd-ratio-below", { ...BASE, binUtilActive: 400, binUtilTotal: 1_001 });
}

function tvlBoundaryCases(): void {
  for (const delta of [-1n, 0n, 1n]) {
    pushCase(`tvl-floor-delta-${delta.toString()}`, {
      ...BASE,
      tvlMicro: TVL_FLOOR_MICRO + delta,
    });
  }
  pushCase("tvl-unknown", { ...BASE, tvlMicro: null });
  pushCase("tvl-missing-floor", { ...BASE, candidateTvlFloorMicro: null });
  pushCase("tvl-zero", { ...BASE, tvlMicro: 0n });
  pushCase("tvl-floor-zero-above", {
    ...BASE,
    tvlMicro: 1n,
    candidateTvlFloorMicro: 0n,
  });
  pushCase("tvl-floor-zero-at", {
    ...BASE,
    tvlMicro: 0n,
    candidateTvlFloorMicro: 0n,
  });
}

function combinationCases(): void {
  pushCase("all-legs-pass", BASE);
  pushCase("all-legs-fail", {
    feeIlKnown: true,
    feeIlRatioPpm: 1_000_000,
    minFeeIlRatioPpm: MIN_FEE_IL_PPM,
    volumeAuthKnown: true,
    volumeAuthMilli: 100,
    minVolumeAuthMilli: 850,
    binUtilKnown: true,
    binUtilActive: 10,
    binUtilTotal: 1_000,
    binUtilThresholdBps: THRESHOLD_BPS,
    tvlMicro: 1_000_000n,
    candidateTvlFloorMicro: TVL_FLOOR_MICRO,
  });
  pushCase("all-legs-unknown-provenance", {
    feeIlKnown: false,
    feeIlRatioPpm: null,
    minFeeIlRatioPpm: MIN_FEE_IL_PPM,
    volumeAuthKnown: false,
    volumeAuthMilli: null,
    minVolumeAuthMilli: 850,
    binUtilKnown: false,
    binUtilActive: null,
    binUtilTotal: null,
    binUtilThresholdBps: THRESHOLD_BPS,
    tvlMicro: null,
    candidateTvlFloorMicro: TVL_FLOOR_MICRO,
  });
  pushCase("volume-and-tvl-fail", {
    ...BASE,
    volumeAuthMilli: 500,
    tvlMicro: 1_000_000n,
  });
  pushCase("fee-il-and-bin-fail", {
    ...BASE,
    feeIlRatioPpm: 1_400_000,
    binUtilActive: 300,
  });
  pushCase("unmeasured-fee-skips-its-leg", {
    ...BASE,
    feeIlKnown: false,
    feeIlRatioPpm: 1_000,
  });
}

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampledCases(): void {
  const next = seeded(0x5a4dc0de);
  const pick = <T>(values: readonly T[]): T => {
    const index = Math.min(values.length - 1, Math.floor(next() * values.length));
    const picked = values[index];
    if (picked === undefined) throw new Error("candidate-gate sample pool is empty");
    return picked;
  };
  for (let index = 0; index < 48; index += 1) {
    const minPpm = pick([600_000, 1_000_000, 1_500_000]);
    const ratioFloor = Math.floor((minPpm * 3) / 2);
    const volumeFloor = pick([700, 850, 900]);
    const total = pick([100, 1_000, 2_500]);
    const active = Math.max(0, Math.floor(total * pick([0.38, 0.4, 0.41, 0.6])));
    const tvlFloor = pick([10_000_000_000n, TVL_FLOOR_MICRO]);
    const tvl = tvlFloor + BigInt(pick([-1, 0, 1, 5_000_000_000]));
    pushCase(`sample-${index}`, {
      feeIlKnown: next() > 0.15,
      feeIlRatioPpm: pick([ratioFloor - 1, ratioFloor, ratioFloor + 1, null]),
      minFeeIlRatioPpm: minPpm,
      volumeAuthKnown: next() > 0.15,
      volumeAuthMilli: pick([volumeFloor - 1, volumeFloor, volumeFloor + 1, null]),
      minVolumeAuthMilli: volumeFloor,
      binUtilKnown: next() > 0.15,
      binUtilActive: next() > 0.1 ? active : null,
      binUtilTotal: next() > 0.1 ? total : null,
      binUtilThresholdBps: THRESHOLD_BPS,
      tvlMicro: next() > 0.1 ? tvl : null,
      candidateTvlFloorMicro: tvlFloor,
    });
  }
}

export function buildCandidateGateFixture(): CandidateGateFixture {
  cases.length = 0;
  feeIlBoundaryCases();
  volumeBoundaryCases();
  binBoundaryCases();
  tvlBoundaryCases();
  combinationCases();
  sampledCases();
  return { cases };
}

if (import.meta.main) {
  const fixture = buildCandidateGateFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`, "utf8");
  process.stdout.write(`wrote ${FIXTURE_PATH} (${fixture.cases.length} cases)\n`);
}

export { FIXTURE_PATH };
