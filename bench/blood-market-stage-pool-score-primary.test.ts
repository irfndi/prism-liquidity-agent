import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { resolveMarketStageEntryPolicyKernel } from "../engine/blood-market-stage-kernels.js";
import { computePoolScore } from "../engine/pool-score.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-market-stage-pool-score-bin"),
};

const NOW_MS = Date.UTC(2026, 11, 21, 12, 0, 0);

describe("market-stage Blood primary", () => {
  it("dispatches with both flags off and returns the posture decisions", async () => {
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: true, stage: "crash" },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ action: "block", blockEnter: true, feeFloorMult: 1, sizeMult: 1 });
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: true, stage: "thin", feeFloorMult: 2, sizeMult: 0.5 },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ action: "throttle", blockEnter: false, feeFloorMult: 2, sizeMult: 0.5 });
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: true, stage: "thin", feeFloorMult: 99, sizeMult: 0.001 },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ action: "throttle", blockEnter: false, feeFloorMult: 10, sizeMult: 0.05 });
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: false, stage: "crash" },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ action: "none", blockEnter: false, feeFloorMult: 1, sizeMult: 1 });
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: true, stage: "unknown" },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ action: "none", blockEnter: false, feeFloorMult: 1, sizeMult: 1 });
  });

  it("fails OPEN to the no-opinion posture when the kernel is unavailable", async () => {
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: true, stage: "crash" },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ action: "none", blockEnter: false, feeFloorMult: 1, sizeMult: 1 });
    expect(
      await resolveMarketStageEntryPolicyKernel(
        { enabled: true, stage: "thin", feeFloorMult: 99, sizeMult: 0.001 },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ action: "none", blockEnter: false, feeFloorMult: 1, sizeMult: 1 });
  });
});

describe("pool-score Blood primary", () => {
  const healthyInput = {
    poolAddress: "Healthy1111111111111111111111111111111111",
    tvlUsd: 1_000_000,
    volume24hUsd: 1_000_000,
    fees24hUsd: 5_000,
    statsSource: "datapi",
    baseFeePct: 0.2,
    dynamicFeePct: 0,
    createdAtMs: NOW_MS - 7 * 24 * 60 * 60 * 1000,
    nowMs: NOW_MS,
  };

  it("dispatches with both flags off and returns kernel penalty and final score", async () => {
    const healthy = await computePoolScore(healthyInput, { env: FLAGS_OFF_ENV });
    expect(healthy.penaltyBps).toBe(10_000);
    expect(healthy.penalties).toEqual([]);
    expect(healthy.status).toBe("provisional");
    expect(healthy.score).not.toBeNull();

    const thin = await computePoolScore(
      {
        tvlUsd: 43,
        volume24hUsd: 200_000,
        fees24hUsd: 4_000,
        statsSource: "datapi",
        createdAtMs: NOW_MS - 30 * 24 * 60 * 60 * 1000,
        nowMs: NOW_MS,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(thin.penaltyBps).toBe(2_500);
    expect(thin.penalties).toContain("thin-tvl");
    expect(thin.penalties).toContain("volume-turnover-outlier");
    expect(thin.penalties).toContain("low-tvl-high-volume");
  });

  it("fails CLOSED to an unscored result when the kernel is unavailable", async () => {
    const unscored = await computePoolScore(healthyInput, { env: MISSING_BIN_ENV });
    expect(unscored.score).toBeNull();
    expect(unscored.status).toBe("insufficient_data");
    expect(unscored.penaltyBps).toBe(10_000);
  });
});
