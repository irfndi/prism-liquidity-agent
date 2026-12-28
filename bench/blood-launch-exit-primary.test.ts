/**
 * Phase 4 batch 27 — launch-exit Blood-primary wiring.
 *
 * The family dispatches through the shared primary batch path regardless of
 * `PRISM_BLOOD_KERNEL_WORKER` / `PRISM_BLOOD_KERNEL_SHADOW`, with no
 * TypeScript twin. These tests pin the primary dispatch (flags off), the
 * cents/bps/ms quantization boundaries, and the fail-safe policy.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD,
  launchPositionExit,
  type LaunchPositionExitInput,
} from "../engine/blood-launch-exit-kernels.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-launch-exit-bin"),
};

const NOW = 1_800_000_000_000;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

function baseInput(overrides: Partial<LaunchPositionExitInput> = {}): LaunchPositionExitInput {
  return {
    createdAtMs: NOW - HOUR_MS,
    now: NOW,
    timeboxHours: 6,
    volumeDecayExitPct: 0.1,
    drawdownPct: 0.25,
    currentFees1hUsd: 20,
    peakFees1hUsd: 100,
    currentValueUsd: 100,
    peakValueUsd: 100,
    feeIlExitFires: false,
    staleExitMinutes: 20,
    outOfRangeSinceMs: null,
    feesMeasuredFresh: true,
    ...overrides,
  };
}

describe("launch-exit Blood primary", () => {
  it("dispatches with both flags off and returns the kernel reason", async () => {
    const verdict = await launchPositionExit(baseInput(), { env: FLAGS_OFF_ENV });
    expect(verdict).toEqual({ exit: false, reason: null });

    const timebox = await launchPositionExit(baseInput({ createdAtMs: NOW - 6 * HOUR_MS }), {
      env: FLAGS_OFF_ENV,
    });
    expect(timebox).toEqual({ exit: true, reason: "timebox" });
  });

  it("keeps rule priority: timebox > volume-decay > drawdown > fee-il > stale-no-fee", async () => {
    const allFiring = await launchPositionExit(
      baseInput({
        createdAtMs: NOW - 10 * HOUR_MS,
        currentFees1hUsd: 1,
        currentValueUsd: 10,
        feeIlExitFires: true,
      }),
      { env: FLAGS_OFF_ENV },
    );
    expect(allFiring.reason).toBe("timebox");

    const decay = await launchPositionExit(
      baseInput({ currentFees1hUsd: 9.99, currentValueUsd: 10, feeIlExitFires: true }),
      { env: FLAGS_OFF_ENV },
    );
    expect(decay.reason).toBe("volume-decay");

    const drawdown = await launchPositionExit(
      baseInput({ currentValueUsd: 75, feeIlExitFires: true }),
      { env: FLAGS_OFF_ENV },
    );
    expect(drawdown.reason).toBe("drawdown");

    const feeIl = await launchPositionExit(baseInput({ feeIlExitFires: true }), {
      env: FLAGS_OFF_ENV,
    });
    expect(feeIl.reason).toBe("fee-il");
  });

  it("quantizes cents at the volume-decay and drawdown boundaries", async () => {
    const decay = await launchPositionExit(baseInput({ currentFees1hUsd: 9.99 }), {
      env: FLAGS_OFF_ENV,
    });
    expect(decay).toEqual({ exit: true, reason: "volume-decay" });
    const atDecayEdge = await launchPositionExit(baseInput({ currentFees1hUsd: 10 }), {
      env: FLAGS_OFF_ENV,
    });
    expect(atDecayEdge).toEqual({ exit: false, reason: null });

    const atDrawdown = await launchPositionExit(baseInput({ currentValueUsd: 75 }), {
      env: FLAGS_OFF_ENV,
    });
    expect(atDrawdown).toEqual({ exit: true, reason: "drawdown" });
    const aboveDrawdown = await launchPositionExit(baseInput({ currentValueUsd: 75.01 }), {
      env: FLAGS_OFF_ENV,
    });
    expect(aboveDrawdown).toEqual({ exit: false, reason: null });
  });

  it("keeps the sub-cent dust floor and the whole-minute stale threshold", async () => {
    const stale = baseInput({
      currentFees1hUsd: 0,
      peakFees1hUsd: null,
      outOfRangeSinceMs: NOW - 20 * MINUTE_MS,
    });
    expect(await launchPositionExit(stale, { env: FLAGS_OFF_ENV })).toEqual({
      exit: true,
      reason: "stale-no-fee",
    });
    const dustFloor = await launchPositionExit(
      { ...stale, currentFees1hUsd: LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD },
      { env: FLAGS_OFF_ENV },
    );
    expect(dustFloor).toEqual({ exit: true, reason: "stale-no-fee" });
    const aboveDust = await launchPositionExit(
      { ...stale, currentFees1hUsd: LAUNCH_STALE_NO_FEE_MAX_FEES_1H_USD + 0.0001 },
      { env: FLAGS_OFF_ENV },
    );
    expect(aboveDust).toEqual({ exit: false, reason: null });
    const oneMsShort = await launchPositionExit(
      { ...stale, outOfRangeSinceMs: NOW - 20 * MINUTE_MS + 1 },
      { env: FLAGS_OFF_ENV },
    );
    expect(oneMsShort).toEqual({ exit: false, reason: null });
  });

  it("fails SAFE (inert, no exit) when the kernel is unavailable", async () => {
    const verdict = await launchPositionExit(baseInput({ createdAtMs: NOW - 10 * HOUR_MS }), {
      env: MISSING_BIN_ENV,
    });
    expect(verdict).toEqual({ exit: false, reason: null });
  });

  it("fails SAFE on out-of-grid projections", async () => {
    expect(
      await launchPositionExit(baseInput({ currentValueUsd: Number.NaN }), {
        env: FLAGS_OFF_ENV,
      }),
    ).toEqual({ exit: false, reason: null });
    expect(
      await launchPositionExit(baseInput({ currentFees1hUsd: -0.01 }), { env: FLAGS_OFF_ENV }),
    ).toEqual({ exit: false, reason: null });
    expect(
      await launchPositionExit(baseInput({ staleExitMinutes: 0.5 }), { env: FLAGS_OFF_ENV }),
    ).toEqual({ exit: false, reason: null });
  });
});
