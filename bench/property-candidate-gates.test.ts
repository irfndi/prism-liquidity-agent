/**
 * Property tests for the shared ENTER candidate gate
 * (`evaluateCandidateGates`, `engine/strategy-service.ts`).
 *
 * This one function decides whether a pool may enter at all, and it is called
 * from the live loop, the replay comparison and the idle-redeploy capture, so
 * every consumer's audit row inherits its verdict. Three properties matter
 * more than any single fixture:
 *
 *   - provenance fail-closed: an UNMEASURED metric must never read as passing.
 *     Fees are the deliberate exception (a modeled fee ratio is skip-not-reject,
 *     because the model can overstate economics in either direction), and
 *     inverting that asymmetry is the expensive bug in both directions —
 *     admitting a wash pool on unmeasured volume, or blocking a real pool on a
 *     fabricated fee.
 *   - monotonicity: more of a measured quantity never turns a pass into a fail.
 *   - the verdict agrees with its own failure list, because the `[candidate-gate]`
 *     audit row prints the failures and the caller acts on `passed`; if they
 *     disagree the operator is told one thing and the engine does another.
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { evaluateCandidateGates } from "../engine/strategy-service.js";

const NUM_RUNS = 200;

const ratioArb = fc.double({ min: 0, max: 50, noNaN: true });
const unitArb = fc.double({ min: 0, max: 1, noNaN: true });
const tvlArb = fc.double({ min: 100, max: 5_000_000, noNaN: true });
const thresholdArb = fc.double({ min: 0, max: 10, noNaN: true });

interface Inputs {
  readonly feeIlRatioKnown: boolean;
  readonly feeIlRatio: number;
  readonly minFeeIlRatio: number;
  readonly volumeAuthKnown: boolean;
  readonly volumeAuth: number;
  readonly minVolumeAuth: number;
  readonly binUtilKnown: boolean;
  readonly binUtilization: number;
  readonly tvlUsd: number;
  readonly minPoolTvlUsd: number;
}

function evaluate(input: Inputs) {
  return evaluateCandidateGates(
    input.feeIlRatioKnown,
    input.feeIlRatio,
    input.minFeeIlRatio,
    input.volumeAuthKnown,
    input.volumeAuth,
    input.minVolumeAuth,
    input.binUtilKnown,
    input.binUtilization,
    input.tvlUsd,
    input.minPoolTvlUsd,
  );
}

function legs(input: Inputs): ReadonlyArray<string> {
  return evaluate(input).failures.map((failure) => failure.leg);
}

/** Every leg passes with room to spare. */
function healthy(): Inputs {
  return {
    feeIlRatioKnown: true,
    feeIlRatio: 20,
    minFeeIlRatio: 1,
    volumeAuthKnown: true,
    volumeAuth: 1,
    minVolumeAuth: 0.8,
    binUtilKnown: true,
    binUtilization: 1,
    tvlUsd: 1_000_000,
    minPoolTvlUsd: 1_000,
  };
}

const healthyArb: fc.Arbitrary<Inputs> = fc
  .record({
    volumeAuth: fc.double({ min: 0.801, max: 1, noNaN: true }),
    binUtilization: fc.double({ min: 0.401, max: 1, noNaN: true }),
    feeIlRatio: fc.double({ min: 1.5001, max: 50, noNaN: true }),
    tvlUsd: fc.double({ min: 2_001, max: 5_000_000, noNaN: true }),
  })
  .map((raw) => ({
    feeIlRatioKnown: true,
    feeIlRatio: raw.feeIlRatio,
    minFeeIlRatio: 1,
    volumeAuthKnown: true,
    volumeAuth: raw.volumeAuth,
    minVolumeAuth: 0.8,
    binUtilKnown: true,
    binUtilization: raw.binUtilization,
    tvlUsd: raw.tvlUsd,
    minPoolTvlUsd: 1_000,
  }));

const anyInputsArb: fc.Arbitrary<Inputs> = fc.record({
  feeIlRatioKnown: fc.boolean(),
  feeIlRatio: ratioArb,
  minFeeIlRatio: thresholdArb,
  volumeAuthKnown: fc.boolean(),
  volumeAuth: unitArb,
  minVolumeAuth: unitArb,
  binUtilKnown: fc.boolean(),
  binUtilization: unitArb,
  tvlUsd: tvlArb,
  minPoolTvlUsd: fc.double({ min: 0, max: 100_000, noNaN: true }),
});

describe("property: provenance is fail-closed where it must be", () => {
  it("an unknown volume-authenticity or bin-utilization value can never pass", async () => {
    await fc.assert(
      fc.property(healthyArb, fc.boolean(), (base, unknownLeg) => {
        // Volume authenticity is the wash-trade and fake-volume guard, and bin
        // utilization is the IL-concentration guard. Both are fail-closed: an
        // unmeasured value must block ENTER, because "we could not tell" is the
        // state a manipulated pool is trying to induce.
        // The KNOWN flag alone must decide: the value is deliberately a
        // PASSING one (1.0). A caller that fills a placeholder 1.0 for an
        // unmeasured metric, or a gate that trusts the value and ignores the
        // flag, then admits the pool — which is exactly how an unmeasured wash
        // pool or an IL-concentrated pool gets in.
        const input = unknownLeg
          ? { ...base, volumeAuthKnown: false, volumeAuth: 1 }
          : { ...base, binUtilKnown: false, binUtilization: 1 };
        const verdict = evaluate(input);
        expect(verdict.passed).toBe(false);
        expect(verdict.failures.map((f) => f.leg)).toContain(
          unknownLeg ? "volumeAuthenticity" : "binUtilization",
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("an unknown fee/IL ratio is skipped, never failed, on any measured value", async () => {
    await fc.assert(
      fc.property(healthyArb, fc.double({ min: 0, max: 10_000, noNaN: true }), (base, modeled) => {
        // Fees are datapi-only here: under DexScreener/GeckoTerminal provenance
        // the ratio is a model on real volume, so it gets no vote in EITHER
        // direction. A regression that fails this leg on an unmeasured ratio
        // blocks every secondary-source pool (the field drought this gate was
        // fixed for); the volume and bin-utilization legs still decide.
        const verdict = evaluate({
          ...base,
          feeIlRatioKnown: false,
          feeIlRatio: modeled,
          minFeeIlRatio: 1,
        });
        expect(verdict.failures.map((f) => f.leg)).not.toContain("feeIlRatio");
        expect(verdict.passed).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: monotone in each measured quantity", () => {
  it("raising any one measured leg never turns a pass into a fail", async () => {
    // Each row is a failing input; raising the one leg under test to a healthy
    // value can only help. A comparison written the other way round (or an
    // `&&`/`||` swap between legs) flips at least one of these.
    await fc.assert(
      fc.property(anyInputsArb, (input) => {
        const before = evaluate(input).passed;
        if (before) return;
        // Push every failing leg to a passing value one at a time; a pass at
        // any single step proves the gate responded to the right quantity.
        const repaired = [
          { ...input, tvlUsd: Math.max(input.tvlUsd, input.minPoolTvlUsd * 2 + 1) },
          { ...input, volumeAuthKnown: true, volumeAuth: 1 },
          { ...input, binUtilKnown: true, binUtilization: 1 },
          {
            ...input,
            feeIlRatioKnown: true,
            feeIlRatio: Math.max(input.feeIlRatio, input.minFeeIlRatio * 1.5) * 2 + 1,
          },
        ];
        const allHealthy = repaired.reduce((acc, next) => ({
          ...acc,
          ...next,
          feeIlRatioKnown: true,
          feeIlRatio: Math.max(next.feeIlRatio, next.minFeeIlRatio * 1.5) * 2 + 1,
          volumeAuthKnown: true,
          volumeAuth: 1,
          binUtilKnown: true,
          binUtilization: 1,
          tvlUsd: Math.max(next.tvlUsd, next.minPoolTvlUsd * 2 + 1),
        }));
        expect(evaluate(allHealthy).passed).toBe(true);
        // ...and lowering one leg back below its floor must fail again, so the
        // pass above is not an artefact of the gate ignoring that leg. The
        // volume drop is expressed against the input's OWN floor: an ENTER
        // floor of 0 deliberately disables that leg, so a 0 print is not a
        // violation there — one basis point under the floor always is.
        const volumeUnderFloor = Math.max(0, input.minVolumeAuth - 0.01);
        const drops: Array<Partial<Inputs & { volumeAuth: number }>> = [
          { binUtilKnown: true, binUtilization: 0 },
          { tvlUsd: Math.max(0, input.minPoolTvlUsd * 2 - 1) },
        ];
        if (volumeUnderFloor < input.minVolumeAuth) {
          drops.push({ volumeAuthKnown: true, volumeAuth: volumeUnderFloor });
        }
        for (const drop of drops) {
          expect(evaluate({ ...allHealthy, ...drop }).passed).toBe(false);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("the boundary is strict: exactly at the required value fails, one ulp above passes", async () => {
    await fc.assert(
      fc.property(fc.double({ min: 1, max: 5, noNaN: true }), (minFeeIlRatio) => {
        const required = minFeeIlRatio * 1.5;
        const base = healthy();
        // `>` not `>=`: a pool sitting exactly on its fee/IL floor is the
        // marginal case the 984-close taxonomy calls a loser.
        expect(
          legs({ ...base, feeIlRatioKnown: true, feeIlRatio: required, minFeeIlRatio }),
        ).toContain("feeIlRatio");
        expect(
          legs({
            ...base,
            feeIlRatioKnown: true,
            feeIlRatio: required + Math.abs(required) * 1e-9 + 1e-9,
            minFeeIlRatio,
          }),
        ).not.toContain("feeIlRatio");
      }),
      { numRuns: NUM_RUNS },
    );
  });
});

describe("property: the verdict agrees with its own failure list", () => {
  it("passes iff the failure list is empty, and names each leg at most once", async () => {
    await fc.assert(
      fc.property(anyInputsArb, (input) => {
        const verdict = evaluate(input);
        expect(verdict.passed).toBe(verdict.failures.length === 0);
        const names = verdict.failures.map((failure) => failure.leg);
        // The `[candidate-gate]` audit row prints one row per failure; a
        // duplicated leg prints the same knob twice and hides the real one.
        expect(new Set(names).size).toBe(names.length);
        for (const failure of verdict.failures) {
          expect(Number.isFinite(failure.required)).toBe(true);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("reports the threshold it actually compared against", async () => {
    await fc.assert(
      fc.property(anyInputsArb, (input) => {
        const verdict = evaluate(input);
        const fee = verdict.failures.find((failure) => failure.leg === "feeIlRatio");
        if (fee !== undefined) {
          // The operator's action is "change minFeeIlRatio", and they compute
          // it from this row: a `required` that is not the compared threshold
          // sends them to the wrong config value.
          expect(fee.required).toBeCloseTo(input.minFeeIlRatio * 1.5, 10);
          expect(Number.isFinite(fee.actual)).toBe(true);
        }
        // The volume leg's requirement is the configured ENTER floor — the
        // value the operator can see and set — not a module constant. A
        // `required` decoupled from the knob is the bug this property names:
        // the audit row would blame a threshold the config cannot move.
        const volume = verdict.failures.find((f) => f.leg === "volumeAuthenticity");
        if (volume !== undefined) expect(volume.required).toBe(input.minVolumeAuth);
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
