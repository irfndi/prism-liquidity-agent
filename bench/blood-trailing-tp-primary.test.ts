/**
 * Phase 4 batch 26 — trailing-tp Blood-primary wiring.
 *
 * The family dispatches through the shared primary batch path regardless of
 * `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no
 * TypeScript twin. These tests pin the primary dispatch (flags off), the
 * cents/bps quantization at the 10 bps floor, and the fail-safe policy.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateTrailingTakeProfit,
  resetTrailingTpKernelCooldownForTest,
} from "../engine/blood-trailing-tp-kernels.js";
import { BloodKernelWorker, BloodKernelWorkerError } from "../engine/blood-kernels-worker.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-trailing-tp-bin"),
};

describe("trailing-tp Blood primary", () => {
  afterEach(() => resetTrailingTpKernelCooldownForTest());

  it("dispatches with both flags off and returns the armed/exit verdict", async () => {
    const verdict = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 1_000,
        currentEquityUsd: 1_120,
        peakEquityUsd: 1_200,
        activationPct: 0.05,
        dropPct: 0.02,
        minNetUsd: 0,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(verdict.armed).toBe(true);
    expect(verdict.exit).toBe(true);
    expect(verdict.reasoning).toContain("[trailing-tp]");
    expect(verdict.reasoning).toContain("hard floor +0.1%");
    expect(verdict.currentPnlPct).toBeCloseTo(0.12, 8);
    expect(verdict.peakPnlPct).toBeCloseTo(0.2, 8);
    expect(verdict.trailTriggerPnlPct).toBeCloseTo(0.18, 8);
  });

  it("evaluates the 10 bps profit floor on quantized cents without a below-floor exit", async () => {
    const input = {
      depositedUsd: 1_000,
      peakEquityUsd: 1_200,
      activationPct: 0.05,
      dropPct: 0.02,
      minNetUsd: 0,
    };
    const belowFloor = await evaluateTrailingTakeProfit(
      { ...input, currentEquityUsd: 1_000.99 },
      { env: FLAGS_OFF_ENV },
    );
    expect(belowFloor.armed).toBe(true);
    expect(belowFloor.exit).toBe(false);

    const atFloor = await evaluateTrailingTakeProfit(
      { ...input, currentEquityUsd: 1_001 },
      { env: FLAGS_OFF_ENV },
    );
    expect(atFloor.armed).toBe(true);
    expect(atFloor.exit).toBe(true);
  });

  it("preserves fractional-cent profit thresholds across projection", async () => {
    const belowFloor = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 5.0049,
        currentEquityUsd: 5.0051,
        peakEquityUsd: 6,
        activationPct: 0.05,
        dropPct: 0.02,
        minNetUsd: 0,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(belowFloor.exit).toBe(false);

    const belowMinNet = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 5.004,
        currentEquityUsd: 5.0451,
        peakEquityUsd: 5.3,
        activationPct: 0.05,
        dropPct: 0.02,
        minNetUsd: 0.05,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(belowMinNet.exit).toBe(false);

    const validExit = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 1,
        currentEquityUsd: 1.004,
        peakEquityUsd: 1.2,
        activationPct: 0.05,
        dropPct: 0.02,
        minNetUsd: 0,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(validExit.exit).toBe(true);
  });

  it("keeps configuration-valid non-grid trail bands active", async () => {
    const fractionalActivation = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 1_000,
        currentEquityUsd: 1_100,
        peakEquityUsd: 1_200,
        activationPct: 0.05004,
        dropPct: 0.05,
        minNetUsd: 0,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(fractionalActivation.armed).toBe(true);
    expect(fractionalActivation.exit).toBe(true);

    const subBpDrop = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 1_000,
        currentEquityUsd: 1_100,
        peakEquityUsd: 1_200,
        activationPct: 0.05,
        dropPct: 0.00004,
        minNetUsd: 0,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(subBpDrop.exit).toBe(true);
  });

  it("skips dispatch during the post-timeout cooldown", async () => {
    const worker = new BloodKernelWorker({ binary: null, env: {} });
    let calls = 0;
    worker.requestBatch = () => {
      calls += 1;
      return Promise.reject(new BloodKernelWorkerError("timeout", "trailing-tp", "timed out"));
    };
    const input = {
      depositedUsd: 1_000,
      currentEquityUsd: 1_120,
      peakEquityUsd: 1_200,
      activationPct: 0.05,
      dropPct: 0.02,
    };
    const first = await evaluateTrailingTakeProfit(input, { worker });
    expect(first.exit).toBe(false);
    expect(calls).toBe(1);
    const second = await evaluateTrailingTakeProfit(input, { worker });
    expect(second.exit).toBe(false);
    expect(calls).toBe(1);
  });

  it("never fires at or below break-even after a gap-down", async () => {
    const verdict = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 1_000,
        currentEquityUsd: 900,
        peakEquityUsd: 1_500,
        activationPct: 0.05,
        dropPct: 0.02,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(verdict.armed).toBe(true);
    expect(verdict.exit).toBe(false);
    expect(verdict.reasoning).toBeNull();
  });

  it("fails SAFE (inert, no exit) when the kernel is unavailable", async () => {
    const verdict = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 1_000,
        currentEquityUsd: 1_120,
        peakEquityUsd: 1_200,
        activationPct: 0.05,
        dropPct: 0.02,
      },
      { env: MISSING_BIN_ENV },
    );
    expect(verdict.exit).toBe(false);
    expect(verdict.armed).toBe(false);
    expect(verdict.reasoning).toBeNull();
  });
});
