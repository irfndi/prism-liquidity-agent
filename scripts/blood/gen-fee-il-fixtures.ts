// Generates the Blood parity fixture table for the fee/IL integer decision kernels
// (`native/blood/fee_il_kernels.blood`).
//
// Frozen oracle: `scripts/blood/oracle-fee-il.ts` — the fixed-point model and the three gate predicates
// (EXIT 0.5 floor, ENTER floor, candidate x1.5). All inputs are integers in the model's
// units (micro-USD fees/tvl — the F8 contract — pico price ratio, ppb
// concentration/thresholds). Expected values are the TS oracle's verdicts, so the
// fixture cannot drift from it. The cutoff rows pin both sides of the former
// ~$9.007M nano-USD grid ceiling and deep-pool TVLs through $1B.
//
// Regenerate with: bun run scripts/blood/gen-fee-il-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  feeIlExactCandidateFeeLegPasses,
  feeIlExactCompare,
  feeIlExactConcentrationPpb,
  feeIlExactDailyIlFemto,
  feeIlExactEnterBlocked,
  feeIlExactExitFires,
  feeIlExactQuantize,
  type FeeIlExactInput,
} from "./oracle-fee-il.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/fee-il-cases.json",
);

const PPT = 1_000_000_000_000n;

interface CaseSpec {
  readonly name: string;
  readonly feesMicroUsd: bigint;
  readonly tvlMicroUsd: bigint;
  readonly ratioPpt: bigint;
  readonly elapsedMs: bigint;
  readonly concPpb: bigint;
  readonly hasDrift: boolean;
  readonly binStep: bigint;
  readonly minFeeIlPpb: bigint;
  readonly candidateThresholdPpb: bigint;
  readonly feesMeasured: boolean;
  readonly mature: boolean;
  readonly binUtilizationKnown: boolean;
  readonly ilProtectionEnabled: boolean;
}

const BASE: CaseSpec = {
  name: "base",
  feesMicroUsd: 10_000_000_000_000n,
  tvlMicroUsd: 100_000_000_000_000n,
  ratioPpt: 1_020_000_000_000n,
  elapsedMs: 600_000n,
  concPpb: 4_000_000_000n,
  hasDrift: true,
  binStep: 10n,
  minFeeIlPpb: 1_200_000_000n,
  candidateThresholdPpb: 1_800_000_000n,
  feesMeasured: true,
  mature: true,
  binUtilizationKnown: true,
  ilProtectionEnabled: true,
};

const caseOf = (name: string, patch: Partial<CaseSpec>): CaseSpec => ({
  ...BASE,
  ...patch,
  name,
});

/** Locate the model's exact transition fee for a threshold (uses the TS oracle). */
function boundaryFees(input: FeeIlExactInput, thresholdPpb: bigint): bigint {
  const daily = feeIlExactDailyIlFemto(input);
  const thresholdScaled = (thresholdPpb * daily) / PPT;
  const nominal =
    (thresholdScaled * input.tvlMicroUsd + 1_000_000_000_000n - 1n) / 1_000_000_000_000n;
  let probe = nominal;
  for (let i = 0; i < 500; i++) {
    if (feeIlExactCompare({ ...input, feesMicroUsd: probe }, thresholdPpb) >= 0) break;
    probe += 1n;
  }
  return probe;
}

function boundaryCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  // Boundary sweeps around the EXIT floor (0.5), ENTER floor (1.2) and candidate x1.5
  // (1.8): exact equality and one nano-unit either side.
  const setups: ReadonlyArray<readonly [string, Partial<CaseSpec>]> = [
    ["base", {}],
    ["mild", { ratioPpt: 980_000_000_000n, concPpb: 1_000_000_000n }],
    ["wide", { ratioPpt: 1_050_000_000_000n, concPpb: 10_000_000_000n, elapsedMs: 3_600_000n }],
  ];
  for (const [variant, patch] of setups) {
    const variantCase = caseOf(`boundary-${variant}`, patch);
    const baseInput: FeeIlExactInput = {
      feesMicroUsd: 0n,
      tvlMicroUsd: variantCase.tvlMicroUsd,
      ratioPpt: variantCase.ratioPpt,
      elapsedMs: variantCase.elapsedMs,
      concPpb: variantCase.concPpb,
      hasDrift: true,
      binStep: variantCase.binStep,
    };
    for (const [label, threshold] of [
      ["exit-floor", 500_000_000n],
      ["enter-floor", 1_200_000_000n],
      ["candidate-x1.5", 1_800_000_000n],
    ] as const) {
      const edge = boundaryFees(baseInput, threshold);
      for (const [suffix, fees] of [
        ["below", edge - 100n],
        ["at", edge],
        ["above", edge + 100n],
      ] as const) {
        out.push(
          caseOf(`${variant}-${label}-${suffix}`, {
            ...patch,
            feesMicroUsd: fees,
            minFeeIlPpb: label === "exit-floor" ? 1_200_000_000n : threshold,
            candidateThresholdPpb: label === "candidate-x1.5" ? threshold : 1_800_000_000n,
          }),
        );
      }
    }
  }
  return out;
}

function cutoffCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  // The former nano-USD model left the JSON-safe integer grid above ~$9.007M
  // TVL, silently dropping the fee/IL EXIT for deeper pools. These rows pin the
  // micro-USD model at both sides of that boundary and at deep-pool TVLs:
  // fees anchored to the exact 0.5 EXIT-floor edge for each TVL, then one
  // fifth (exit fires) and twice (does not fire) that level.
  for (const tvlUsd of [8_900_000, 9_007_000, 9_008_000, 50_000_000, 500_000_000, 1_000_000_000]) {
    const quantized = feeIlExactQuantize({
      fees24hUsd: 0,
      tvlUsd,
      priceRatio: 1.02,
      elapsedMs: 600_000,
      concentration: 4,
      hasDrift: true,
      binStep: 10,
    });
    const input: FeeIlExactInput = {
      feesMicroUsd: 0n,
      tvlMicroUsd: quantized.tvlMicroUsd,
      ratioPpt: quantized.ratioPpt,
      elapsedMs: quantized.elapsedMs,
      concPpb: quantized.concPpb,
      hasDrift: true,
      binStep: 10n,
    };
    const edge = boundaryFees(input, 500_000_000n);
    out.push(
      caseOf(`cutoff-${tvlUsd}-exit-below`, {
        tvlMicroUsd: quantized.tvlMicroUsd,
        feesMicroUsd: edge / 5n,
      }),
      caseOf(`cutoff-${tvlUsd}-exit-above`, {
        tvlMicroUsd: quantized.tvlMicroUsd,
        feesMicroUsd: edge * 2n,
      }),
    );
  }
  return out;
}

function flagMatrixCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  for (const [ratioLabel, feesMicroUsd] of [
    ["low-ratio", 1n],
    ["high-ratio", 1_000_000_000_000_000n],
  ] as const) {
    for (const feesMeasured of [true, false]) {
      for (const mature of [true, false]) {
        for (const binUtilizationKnown of [true, false]) {
          for (const ilProtectionEnabled of [true, false]) {
            out.push(
              caseOf(
                `${ratioLabel}-measured-${feesMeasured}-mature-${mature}-bins-${binUtilizationKnown}-il-${ilProtectionEnabled}`,
                {
                  feesMicroUsd,
                  feesMeasured,
                  mature,
                  binUtilizationKnown,
                  ilProtectionEnabled,
                },
              ),
            );
          }
        }
      }
    }
  }
  return out;
}

function fallbackCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  for (const binStep of [1n, 10n, 100n, 200n]) {
    for (const feesMicroUsd of [1n, 10_000_000_000_000n, 1_000_000_000_000_000n]) {
      out.push(
        caseOf(`fallback-step-${binStep}-fees-${feesMicroUsd}`, {
          hasDrift: false,
          binStep,
          feesMicroUsd,
          minFeeIlPpb: 1_200_000_000n,
          candidateThresholdPpb: 1_800_000_000n,
        }),
      );
    }
  }
  return out;
}

function edgeCases(): CaseSpec[] {
  return [
    caseOf("edge-zero-tvl", { tvlMicroUsd: 0n }),
    caseOf("edge-zero-fees", { feesMicroUsd: 0n }),
    caseOf("edge-flat-drift", { ratioPpt: PPT }),
    caseOf("edge-ratio-clamp-low", { ratioPpt: PPT / 5n }),
    caseOf("edge-ratio-clamp-high", { ratioPpt: PPT * 5n }),
    caseOf("edge-very-short-cycle", { elapsedMs: 1_000n }),
    caseOf("edge-long-cycle", { elapsedMs: 86_400_000n }),
    caseOf("edge-conc-max", { concPpb: feeIlExactConcentrationPpb(1_000n, 0n) }),
    caseOf("edge-conc-min", { concPpb: feeIlExactConcentrationPpb(1_000n, 100_000n) }),
    caseOf("edge-tvl-zero-threshold-zero", { tvlMicroUsd: 0n, minFeeIlPpb: 0n }),
  ];
}

function randomCases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  let state = 0x5eed1234;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
  for (let i = 0; i < 160; i++) {
    const tvlUsd = Math.exp(Math.log(1_000) + next() * (Math.log(1_000_000_000) - Math.log(1_000)));
    const feesUsd = tvlUsd * Math.exp(Math.log(1e-5) + next() * (Math.log(0.5) - Math.log(1e-5)));
    const ratio = 0.5 + next() * 1.5;
    const elapsed = Math.round(30_000 + next() * (4 * 3_600_000 - 30_000));
    const conc = 1 + next() * 9;
    const minPpb = BigInt(Math.round((0.3 + next() * 2.7) * 1e9));
    const hasDrift = next() > 0.15;
    const binStep = 1 + Math.floor(next() * 200);
    const quantized = feeIlExactQuantize({
      fees24hUsd: feesUsd,
      tvlUsd,
      priceRatio: ratio,
      elapsedMs: elapsed,
      concentration: conc,
      hasDrift,
      binStep,
    });
    out.push(
      caseOf(`random-${i}`, {
        feesMicroUsd: quantized.feesMicroUsd,
        tvlMicroUsd: quantized.tvlMicroUsd,
        ratioPpt: quantized.ratioPpt,
        elapsedMs: quantized.elapsedMs,
        concPpb: quantized.concPpb,
        hasDrift,
        binStep: BigInt(binStep),
        minFeeIlPpb: minPpb,
        candidateThresholdPpb: (minPpb * 3n + 1n) / 2n,
        feesMeasured: next() > 0.25,
        mature: next() > 0.2,
        binUtilizationKnown: next() > 0.2,
        ilProtectionEnabled: next() > 0.1,
      }),
    );
  }
  return out;
}

function specs(): CaseSpec[] {
  return [
    ...boundaryCases(),
    ...cutoffCases(),
    ...flagMatrixCases(),
    ...fallbackCases(),
    ...edgeCases(),
    ...randomCases(),
  ];
}

export function buildFixture() {
  return specs().map((c) => {
    const input: FeeIlExactInput = {
      feesMicroUsd: c.feesMicroUsd,
      tvlMicroUsd: c.tvlMicroUsd,
      ratioPpt: c.ratioPpt,
      elapsedMs: c.elapsedMs,
      concPpb: c.concPpb,
      hasDrift: c.hasDrift,
      binStep: c.binStep,
    };
    const flags = {
      feesMeasured: c.feesMeasured,
      mature: c.mature,
      binUtilizationKnown: c.binUtilizationKnown,
    };
    return {
      name: c.name,
      fees_micro_usd: Number(c.feesMicroUsd),
      tvl_micro_usd: Number(c.tvlMicroUsd),
      ratio_ppt: Number(c.ratioPpt),
      elapsed_ms: Number(c.elapsedMs),
      conc_ppb: Number(c.concPpb),
      has_drift: c.hasDrift,
      bin_step: Number(c.binStep),
      min_fee_il_ppb: Number(c.minFeeIlPpb),
      candidate_threshold_ppb: Number(c.candidateThresholdPpb),
      fees_measured: c.feesMeasured,
      mature: c.mature,
      bin_utilization_known: c.binUtilizationKnown,
      il_protection_enabled: c.ilProtectionEnabled,
      expected_exit_fires: feeIlExactExitFires(input, flags),
      expected_enter_blocked: feeIlExactEnterBlocked(
        input,
        c.ilProtectionEnabled,
        c.feesMeasured,
        c.minFeeIlPpb,
      ),
      expected_candidate_passes: feeIlExactCandidateFeeLegPasses(
        input,
        c.feesMeasured,
        c.candidateThresholdPpb,
      ),
    };
  });
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
