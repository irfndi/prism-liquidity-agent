/**
 * Phase 4 batch 20 — falling-knife and ta-profit-floor Blood-primary wiring.
 *
 * Both families dispatch through the shared primary entry batch regardless of
 * `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no
 * TypeScript twin. These tests pin the primary dispatch (flags off), the
 * kernel verdicts, and the per-gate failure policies.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { evaluateFallingKnifeHysteresisKernel } from "../engine/cycle/falling-knife-kernels.js";
import { evaluateTaProfitFloorKernel } from "../engine/blood-ta-profit-floor-kernels.js";
import { maybeTaExhaustionExitKernel } from "../engine/cycle/ta-profit-floor-kernels.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-falling-knife-ta-floor-bin"),
};

const TRIGGER_CLOSES = [...Array<number>(39).fill(90), 90.9];

describe("falling-knife Blood primary", () => {
  it("dispatches with both flags off and returns the hysteresis verdict", async () => {
    const T0 = 1_000_000_000;
    const outcome = await Effect.runPromise(
      evaluateFallingKnifeHysteresisKernel(
        {
          driftKnown: false,
          changePct: -0.265,
          hasNonMajorLeg: true,
          dropFloorPct: 0.25,
          hysteresisPct: 0.05,
          cooldownMs: 1_800_000,
          nowMs: T0,
        },
        { env: FLAGS_OFF_ENV },
      ),
    );
    expect(outcome.available).toBe(true);
    expect(outcome.verdict).toEqual({
      blocked: true,
      trippedAtMs: T0,
      mode: "fresh",
      recovered: false,
    });
  });

  it("fails CLOSED with the trip memory untouched when the kernel is unavailable", async () => {
    const outcome = await Effect.runPromise(
      evaluateFallingKnifeHysteresisKernel(
        {
          driftKnown: false,
          changePct: -0.265,
          hasNonMajorLeg: true,
          nowMs: 1_000_000_000,
        },
        { env: MISSING_BIN_ENV },
      ),
    );
    expect(outcome.available).toBe(false);
    expect(outcome.verdict.blocked).toBe(true);
    expect(outcome.verdict.trippedAtMs).toBeNull();
  });

  it("applies the failure policy for out-of-domain millisecond inputs", async () => {
    const outcome = await Effect.runPromise(
      evaluateFallingKnifeHysteresisKernel(
        {
          driftKnown: false,
          changePct: -0.265,
          hasNonMajorLeg: true,
          nowMs: Number.NaN,
        },
        { env: FLAGS_OFF_ENV },
      ),
    );
    expect(outcome.available).toBe(false);
    expect(outcome.verdict.blocked).toBe(true);
  });
});

describe("ta-profit-floor Blood primary", () => {
  it("dispatches with both flags off and returns both floor and gate outputs", async () => {
    const decision = await evaluateTaProfitFloorKernel(
      { netPnlUsd: 0.65, minNetUsd: 0, minNetPct: 0.01, depositedUsd: 50 },
      { env: FLAGS_OFF_ENV },
    );
    expect(decision).toEqual({
      available: true,
      minNetPctCents: 50,
      effectiveMinNetCents: 50,
      passes: true,
    });
    const blocked = await evaluateTaProfitFloorKernel(
      { netPnlUsd: 0.15, minNetUsd: 0, minNetPct: 0.01, depositedUsd: 50 },
      { env: FLAGS_OFF_ENV },
    );
    expect(blocked.available).toBe(true);
    expect(blocked.effectiveMinNetCents).toBe(50);
    expect(blocked.passes).toBe(false);
  });

  it("fails SAFE (no exit) when the kernel is unavailable", async () => {
    const decision = await evaluateTaProfitFloorKernel(
      { netPnlUsd: 2.5, minNetUsd: 0, minNetPct: 0.01, depositedUsd: 50 },
      { env: MISSING_BIN_ENV },
    );
    expect(decision.available).toBe(false);
    expect(decision.passes).toBe(false);
    const exit = await Effect.runPromise(
      maybeTaExhaustionExitKernel(
        {
          poolAddress: "TaPool111111111111111111111111111111111111",
          positionId: "paper-ta-pos",
          closes: TRIGGER_CLOSES,
          ageMs: 3_600_000,
          netPnlUsd: 2.5,
          depositedUsd: 50,
        },
        { env: MISSING_BIN_ENV },
      ),
    );
    expect(exit).toBeNull();
  });

  it("a negative projected P&L never passes the kernel gate", async () => {
    const decision = await evaluateTaProfitFloorKernel(
      { netPnlUsd: -0.001, minNetUsd: 0, minNetPct: 0, depositedUsd: 50 },
      { env: FLAGS_OFF_ENV },
    );
    expect(decision.available).toBe(true);
    expect(decision.passes).toBe(false);
  });
});
