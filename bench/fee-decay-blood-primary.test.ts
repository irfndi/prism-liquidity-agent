import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { feeDecayRequest, runBloodEntryBatch } from "../engine/blood-entry-kernels.js";
import { evaluateLiveFeeDecayExit } from "../engine/cycle/fee-decay-kernels.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const row = {
  enabled: true,
  normalLane: true,
  measured: true,
  holdBias: false,
  inRangeNonUnderwater: true,
  ageMs: 900_000,
  minAgeMs: 900_000,
  prevPeakCents: 10_000,
  currentCents: 2_499,
  decayBps: 2_500,
};

function liveInput(patch: {
  readonly holdBiasEnabled?: boolean;
  readonly ageMs?: number | null;
  readonly currentFees1hUsd?: number | null;
  readonly peaks?: Map<string, number>;
}) {
  return {
    poolAddress: "pool",
    positionId: "pos",
    currentFees1hUsd: 24.99,
    decayPct: 0.25,
    holdBiasEnabled: false,
    minAgeMs: 900_000,
    ageMs: 900_000,
    outOfRange: false,
    currentValueMicro: 1_000_000_000n,
    depositedMicro: 1_000_000_000n,
    peaks: new Map<string, number>([["pos", 10_000]]),
    maxTracked: 100,
    ...patch,
  };
}

describe("fee-decay Blood primary", () => {
  it("dispatches the fee-decay kernel with both flags off", async () => {
    const request = feeDecayRequest("fee-decay", [
      { name: "below-threshold", ...row },
      { name: "at-threshold", ...row, currentCents: 2_500 },
      { name: "peak-raise", ...row, currentCents: 20_000 },
      { name: "unmeasured", ...row, measured: false },
    ]);
    const result = await runBloodEntryBatch([request], { env: FLAGS_OFF_ENV });
    expect(request.read(result)).toEqual({
      "below-threshold": { peakCents: 10_000, fires: true },
      "at-threshold": { peakCents: 10_000, fires: false },
      "peak-raise": { peakCents: 20_000, fires: false },
      unmeasured: { peakCents: 10_000, fires: false },
    });
  });

  it("projects the live kernel inputs and applies the fail-safe policy", async () => {
    const fires = await Effect.runPromise(
      evaluateLiveFeeDecayExit(liveInput({}), { env: FLAGS_OFF_ENV }),
    );
    expect(fires?.action).toBe("EXIT");
    expect(fires?.confidence).toBe(0.8);
    expect(fires?.reasoning).toContain("[fee-decay]");

    const held = await Effect.runPromise(
      evaluateLiveFeeDecayExit(liveInput({ holdBiasEnabled: true }), { env: FLAGS_OFF_ENV }),
    );
    expect(held).toBeNull();

    const peaks = new Map<string, number>([["pos", 10_000]]);
    const unavailable = await Effect.runPromise(
      evaluateLiveFeeDecayExit(liveInput({ peaks }), {
        env: { ...FLAGS_OFF_ENV, PRISM_BLOOD_BIN: "/nonexistent/prism-blood-kernels" },
      }),
    );
    expect(unavailable).toBeNull();
    expect(peaks.get("pos")).toBe(10_000);
  });

  it("keeps the peak moving even when the age gate is invalid", async () => {
    const peaks = new Map<string, number>([["pos", 1_000]]);
    const held = await Effect.runPromise(
      evaluateLiveFeeDecayExit(liveInput({ ageMs: Number.NaN, currentFees1hUsd: 20, peaks }), {
        env: FLAGS_OFF_ENV,
      }),
    );
    expect(held).toBeNull();
    expect(peaks.get("pos")).toBe(2_000);
  });

  it("rejects duplicate, unexpected, or missing response rows", () => {
    const request = feeDecayRequest("fee-decay", [{ name: "dup", ...row }]);
    const valid = [{ name: "dup", peakCents: 10_000, fires: false }];
    expect(request.task.schema.parse(valid)).toEqual({
      dup: { peakCents: 10_000, fires: false },
    });
    expect(() => request.task.schema.parse([...valid, valid[0]])).toThrow();
    expect(() =>
      request.task.schema.parse([{ name: "other", peakCents: 1, fires: true }]),
    ).toThrow();
    expect(() => request.task.schema.parse([])).toThrow();
  });

  it("treats an oversized fee observation as unmeasured and keeps the previous peak", async () => {
    const peaks = new Map<string, number>([["pos", 10_000]]);
    const oversized = await Effect.runPromise(
      evaluateLiveFeeDecayExit(liveInput({ currentFees1hUsd: 1e20, peaks }), {
        env: FLAGS_OFF_ENV,
      }),
    );
    expect(oversized).toBeNull();
    expect(peaks.get("pos")).toBe(10_000);

    const freshPeaks = new Map<string, number>();
    const first = await Effect.runPromise(
      evaluateLiveFeeDecayExit(liveInput({ currentFees1hUsd: 1e20, peaks: freshPeaks }), {
        env: FLAGS_OFF_ENV,
      }),
    );
    expect(first).toBeNull();
    expect(freshPeaks.has("pos")).toBe(false);
  });
});
