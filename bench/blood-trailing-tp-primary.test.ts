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
import { describe, expect, it } from "vitest";
import { evaluateTrailingTakeProfit } from "../engine/blood-trailing-tp-kernels.js";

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
