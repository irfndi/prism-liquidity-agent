import { describe, expect, it } from "vitest";
import {
  capitalExitRequest,
  runBloodEntryBatch,
  tvlThresholdRequest,
  TVL_THRESHOLD_FAILURE_DECISION,
} from "../engine/blood-entry-kernels.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

describe("capital-exit Blood primary", () => {
  it("dispatches the capital kernel with both flags off and returns exact decisions", async () => {
    const request = capitalExitRequest("capital", [
      {
        name: "stop-and-trail",
        currentValueUsd: 80,
        depositedUsd: 100,
        highestValueUsd: 100,
        stopLossPct: 0.15,
        trailingStopPct: 0.1,
      },
      {
        name: "healthy",
        currentValueUsd: 95,
        depositedUsd: 100,
        highestValueUsd: 100,
        stopLossPct: 0.15,
        trailingStopPct: 0.1,
      },
    ]);
    const result = await runBloodEntryBatch([request], { env: FLAGS_OFF_ENV });
    expect(request.read(result)).toEqual({
      "stop-and-trail": { stopFires: true, trailingFires: true },
      healthy: { stopFires: false, trailingFires: false },
    });
  });

  it("applies the per-gate failure policy to out-of-domain rows and returns an empty map on worker absence", () => {
    const request = capitalExitRequest("capital-failed", [
      {
        name: "negative-mark",
        currentValueUsd: -1,
        depositedUsd: 100,
        highestValueUsd: 100,
        stopLossPct: 0.15,
        trailingStopPct: 0.1,
      },
    ]);
    expect(request.task.schema.parse([])).toEqual({
      "negative-mark": { stopFires: true, trailingFires: false },
    });
    expect(request.task.fallback()).toEqual({});
  });
});

describe("tvl-threshold Blood primary", () => {
  it("dispatches the tvl-threshold kernel with both flags off", async () => {
    const request = tvlThresholdRequest("tvl", [
      { name: "below-floor", tvlMicro: 10_000_000n, floorMicro: 50_000_000n },
      {
        name: "above-candidate",
        tvlMicro: 200_000_000n,
        thresholdMicro: 100_000_000n,
      },
    ]);
    const result = await runBloodEntryBatch([request], { env: FLAGS_OFF_ENV });
    const decisions = request.read(result);
    expect(decisions["below-floor"]?.belowFloor).toBe(true);
    expect(decisions["above-candidate"]?.aboveTwoX).toBe(true);
  });

  it("fails closed per row and per worker failure", () => {
    const request = tvlThresholdRequest("tvl-failed", [
      { name: "bad-input", tvlMicro: -1n, floorMicro: 1n },
    ]);
    expect(request.task.schema.parse([])).toEqual({
      "bad-input": TVL_THRESHOLD_FAILURE_DECISION,
    });
    expect(request.task.fallback()).toEqual({});
  });
});
