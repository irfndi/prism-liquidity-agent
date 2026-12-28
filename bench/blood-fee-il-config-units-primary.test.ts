import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  evaluateFeeIlCandidateLegKernel,
  evaluateFeeIlEnterBlockedKernel,
  evaluateFeeIlExitKernel,
  type FeeIlKernelInput,
} from "../engine/blood-fee-il-kernels.js";
import {
  effectiveCyclesForDurationKernel,
  isHighVolatilityPriceBpsMilliKernel,
  volatilityPriceBpsMilliKernel,
} from "../engine/blood-config-units-kernels.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-fee-il-config-units-bin"),
};

function feeIlInput(ratio: number, patch: Partial<FeeIlKernelInput> = {}): FeeIlKernelInput {
  return {
    model: feeIlModelForRatio(ratio),
    feesMeasured: true,
    mature: true,
    binUtilizationKnown: true,
    ilProtectionEnabled: true,
    minFeeIlRatioPpb: 1_200_000_000n,
    candidateThresholdPpb: 1_800_000_000n,
    ...patch,
  };
}

describe("fee-il Blood primary", () => {
  it("dispatches with both flags off and returns exact verdicts", async () => {
    expect(await evaluateFeeIlExitKernel(feeIlInput(0.9), { env: FLAGS_OFF_ENV })).toBe(false);
    expect(await evaluateFeeIlExitKernel(feeIlInput(0.4), { env: FLAGS_OFF_ENV })).toBe(true);
    expect(await evaluateFeeIlEnterBlockedKernel(feeIlInput(2.5), { env: FLAGS_OFF_ENV })).toBe(
      false,
    );
    expect(await evaluateFeeIlCandidateLegKernel(feeIlInput(2.5), { env: FLAGS_OFF_ENV })).toBe(
      true,
    );
  });

  it("applies the documented per-gate failure policy when the kernel is unavailable", async () => {
    // EXIT fails SAFE (no exit).
    expect(await evaluateFeeIlExitKernel(feeIlInput(0.4), { env: MISSING_BIN_ENV })).toBe(false);
    // ENTER floor fails CLOSED (blocks); disabled protection / unknown fees get no vote.
    expect(await evaluateFeeIlEnterBlockedKernel(feeIlInput(2.5), { env: MISSING_BIN_ENV })).toBe(
      true,
    );
    expect(
      await evaluateFeeIlEnterBlockedKernel(feeIlInput(2.5, { ilProtectionEnabled: false }), {
        env: MISSING_BIN_ENV,
      }),
    ).toBe(false);
    expect(
      await evaluateFeeIlEnterBlockedKernel(feeIlInput(2.5, { feesMeasured: false }), {
        env: MISSING_BIN_ENV,
      }),
    ).toBe(false);
    // Candidate leg fails CLOSED when measured, passes when the ratio is unknown.
    expect(await evaluateFeeIlCandidateLegKernel(feeIlInput(2.5), { env: MISSING_BIN_ENV })).toBe(
      false,
    );
    expect(
      await evaluateFeeIlCandidateLegKernel(feeIlInput(2.5, { feesMeasured: false }), {
        env: MISSING_BIN_ENV,
      }),
    ).toBe(true);
  });

  it("treats a missing model as out of domain (no TS twin)", async () => {
    const noModel = feeIlInput(0.4, { model: null });
    expect(await evaluateFeeIlExitKernel(noModel, { env: FLAGS_OFF_ENV })).toBe(false);
    expect(await evaluateFeeIlEnterBlockedKernel(noModel, { env: FLAGS_OFF_ENV })).toBe(true);
    expect(await evaluateFeeIlCandidateLegKernel(noModel, { env: FLAGS_OFF_ENV })).toBe(false);
  });
});

describe("config-units Blood primary", () => {
  it("dispatches with both flags off and returns the unit conversions", async () => {
    expect(await volatilityPriceBpsMilliKernel(100_000, 1, { env: FLAGS_OFF_ENV })).toBe(100_000);
    expect(await volatilityPriceBpsMilliKernel(1_000, 100, { env: FLAGS_OFF_ENV })).toBe(100_000);
    expect(await isHighVolatilityPriceBpsMilliKernel(50_000, 1, 50, { env: FLAGS_OFF_ENV })).toBe(
      true,
    );
    expect(await isHighVolatilityPriceBpsMilliKernel(49_999, 1, 50, { env: FLAGS_OFF_ENV })).toBe(
      false,
    );
    expect(await effectiveCyclesForDurationKernel(1_800_000, 600_000, { env: FLAGS_OFF_ENV })).toBe(
      3,
    );
    expect(await effectiveCyclesForDurationKernel(0, 600_000, { env: FLAGS_OFF_ENV })).toBe(0);
  });

  it("applies the documented per-gate failure policy and host guards", async () => {
    // Price conversion fails closed to null; high-vol fails closed to false;
    // cycle derivation fails safe to the 2-cycle floor.
    expect(await volatilityPriceBpsMilliKernel(100, 10, { env: MISSING_BIN_ENV })).toBeNull();
    expect(
      await isHighVolatilityPriceBpsMilliKernel(100_000, 1, 100, { env: MISSING_BIN_ENV }),
    ).toBe(false);
    expect(
      await effectiveCyclesForDurationKernel(1_200_000, 600_000, { env: MISSING_BIN_ENV }),
    ).toBe(2);
    // Host guards keep exact semantics without dispatching.
    expect(await volatilityPriceBpsMilliKernel(-1, 1, { env: FLAGS_OFF_ENV })).toBeNull();
    expect(await volatilityPriceBpsMilliKernel(1, Number.NaN, { env: FLAGS_OFF_ENV })).toBeNull();
    expect(await isHighVolatilityPriceBpsMilliKernel(1, 0, 50, { env: FLAGS_OFF_ENV })).toBe(false);
    expect(await isHighVolatilityPriceBpsMilliKernel(1, 100, -1, { env: FLAGS_OFF_ENV })).toBe(
      false,
    );
    expect(
      await effectiveCyclesForDurationKernel(Number.NaN, 600_000, { env: FLAGS_OFF_ENV }),
    ).toBe(0);
    expect(await effectiveCyclesForDurationKernel(1_200_000, 0, { env: FLAGS_OFF_ENV })).toBe(2);
  });
});
