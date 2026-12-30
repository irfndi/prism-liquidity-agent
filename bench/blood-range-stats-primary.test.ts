import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  advancePositionRangeStatsPrimary,
  resolvePositionRealizedTimeInRangePrimary,
  resolveRealizedTimeInRangeMinTrackedMsPrimary,
  timeInRangeFractionFromStatsPrimary,
} from "../engine/blood-range-stats-kernels.js";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import {
  advancePositionRangeStats,
  resolveRealizedTimeInRangeMinTrackedMs,
  timeInRangeFractionFromStats,
  type PositionRangeStats,
} from "../engine/range-stats.js";

class ScriptedWorker extends BloodKernelWorker {
  constructor(
    private readonly responder: (
      items: readonly BloodKernelBatchItem[],
    ) => BloodKernelBatchOutcome[],
  ) {
    super({ binary: null });
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(this.responder(items));
  }
}

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-range-stats-bin"),
};

describe("range-stats Blood primary", () => {
  it("dispatches min-tracked, advance and trusted decisions with both flags off", async () => {
    const minTrackedCases = [
      { scanIntervalMs: 60_000, defaultFloorMs: 900_000, overrideMs: 0 },
      { scanIntervalMs: 120_000, defaultFloorMs: 900_000, overrideMs: 86_400_000 },
      { scanIntervalMs: Number.NaN, defaultFloorMs: undefined, overrideMs: -1 },
      { scanIntervalMs: 0, defaultFloorMs: 0, overrideMs: 60_000 },
    ];
    for (const input of minTrackedCases) {
      expect(
        await resolveRealizedTimeInRangeMinTrackedMsPrimary(input, { env: FLAGS_OFF_ENV }),
      ).toBe(resolveRealizedTimeInRangeMinTrackedMs(input));
    }

    const previousCases: ReadonlyArray<PositionRangeStats | null> = [
      null,
      { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 0 },
      { inRangeMs: 1_000, trackedRangeMs: 2_000, lastObservedAtMs: 10_000 },
    ];
    for (const previous of previousCases) {
      for (const observation of [
        { nowMs: 5_000, inRange: true },
        { nowMs: 120_000, inRange: false },
        { nowMs: 9_999, inRange: true },
        { nowMs: Number.NaN, inRange: true },
      ]) {
        expect(
          await advancePositionRangeStatsPrimary(previous, observation, { env: FLAGS_OFF_ENV }),
        ).toEqual(advancePositionRangeStats(previous, observation));
      }
    }

    const statsCases: ReadonlyArray<PositionRangeStats | null> = [
      null,
      { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 0 },
      { inRangeMs: 30_000, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 },
      { inRangeMs: -1, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 },
    ];
    for (const stats of statsCases) {
      for (const minTrackedMs of [0, 60_000, 900_000]) {
        expect(
          await timeInRangeFractionFromStatsPrimary(stats, minTrackedMs, { env: FLAGS_OFF_ENV }),
        ).toBe(timeInRangeFractionFromStats(stats, minTrackedMs));
      }
    }
  });

  it("resolves the live runtime realized time-in-range seam in one family request shape", async () => {
    const stats = { inRangeMs: 45_000, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 };
    const input = {
      scanIntervalMs: 60_000,
      defaultFloorMs: 900_000,
      overrideMs: 60_000,
    };
    const resolved = await resolvePositionRealizedTimeInRangePrimary(input, stats, {
      env: FLAGS_OFF_ENV,
    });
    const minTrackedMs = resolveRealizedTimeInRangeMinTrackedMs(input);
    expect(resolved).toEqual({
      minTrackedMs,
      fraction: timeInRangeFractionFromStats(stats, minTrackedMs),
    });
    expect(resolved.fraction).toBeCloseTo(0.75, 12);

    const immature = { inRangeMs: 0, trackedRangeMs: 30_000, lastObservedAtMs: 30_000 };
    const resolvedImmature = await resolvePositionRealizedTimeInRangePrimary(input, immature, {
      env: FLAGS_OFF_ENV,
    });
    expect(resolvedImmature.fraction).toBeNull();
  });

  it("falls back to the retained TypeScript oracles when the kernel is unavailable", async () => {
    const input = { scanIntervalMs: 60_000, defaultFloorMs: 900_000, overrideMs: 0 };
    expect(
      await resolveRealizedTimeInRangeMinTrackedMsPrimary(input, { env: MISSING_BIN_ENV }),
    ).toBe(resolveRealizedTimeInRangeMinTrackedMs(input));

    const previous = { inRangeMs: 5_000, trackedRangeMs: 10_000, lastObservedAtMs: 100_000 };
    const observation = { nowMs: 160_000, inRange: true };
    expect(
      await advancePositionRangeStatsPrimary(previous, observation, { env: MISSING_BIN_ENV }),
    ).toEqual(advancePositionRangeStats(previous, observation));

    const stats = { inRangeMs: 30_000, trackedRangeMs: 60_000, lastObservedAtMs: 60_000 };
    expect(await timeInRangeFractionFromStatsPrimary(stats, 60_000, { env: MISSING_BIN_ENV })).toBe(
      timeInRangeFractionFromStats(stats, 60_000),
    );

    const resolved = await resolvePositionRealizedTimeInRangePrimary(input, stats, {
      env: MISSING_BIN_ENV,
    });
    expect(resolved).toEqual({
      minTrackedMs: resolveRealizedTimeInRangeMinTrackedMs(input),
      fraction: timeInRangeFractionFromStats(stats, resolveRealizedTimeInRangeMinTrackedMs(input)),
    });
  });

  it("falls back to the oracle on an off-grid input or a malformed kernel result", async () => {
    // Fractional millisecond input is off the integer grid: no dispatch, oracle answer.
    const input = { scanIntervalMs: 60_000.5, defaultFloorMs: 900_000, overrideMs: undefined };
    expect(await resolveRealizedTimeInRangeMinTrackedMsPrimary(input, { env: FLAGS_OFF_ENV })).toBe(
      resolveRealizedTimeInRangeMinTrackedMs(input),
    );

    const emptyWorker = new ScriptedWorker(() => [
      { family: "range-stats", ok: true, result: "[]" },
    ]);
    expect(
      await advancePositionRangeStatsPrimary(
        null,
        { nowMs: 1_000, inRange: true },
        {
          worker: emptyWorker,
        },
      ),
    ).toEqual(advancePositionRangeStats(null, { nowMs: 1_000, inRange: true }));

    const malformedWorker = new ScriptedWorker(() => [
      {
        family: "range-stats",
        ok: true,
        result: JSON.stringify([
          {
            family: "range_stats_min_tracked",
            name: "min-0",
            ms: -5,
          },
        ]),
      },
    ]);
    const minInput = { scanIntervalMs: 60_000, defaultFloorMs: 900_000, overrideMs: undefined };
    expect(
      await resolveRealizedTimeInRangeMinTrackedMsPrimary(minInput, { worker: malformedWorker }),
    ).toBe(resolveRealizedTimeInRangeMinTrackedMs(minInput));
  });
});
