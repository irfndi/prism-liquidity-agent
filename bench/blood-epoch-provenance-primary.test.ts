import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  configEpochBucketBatch,
  epochCandidatePrecedesBatch,
  epochLookbackStartBatch,
  epochSampleComparableKernel,
  epochWindowContainsBatch,
} from "../engine/blood-epoch-kernels.js";
import { evaluateStatsSourceComparableKernel } from "../engine/blood-provenance-kernels.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-epoch-provenance-bin"),
};

describe("epoch Blood primary", () => {
  it("dispatches with both flags off and returns the integer comparator decisions", async () => {
    const contains = await epochWindowContainsBatch(
      [
        { closedAtMs: 999, startedAtMs: 1_000, endedAtMs: 2_000 },
        { closedAtMs: 1_000, startedAtMs: 1_000, endedAtMs: 2_000 },
        { closedAtMs: 2_000, startedAtMs: 1_000, endedAtMs: 2_000 },
        { closedAtMs: 9_999, startedAtMs: 1_000, endedAtMs: null },
      ],
      { env: FLAGS_OFF_ENV },
    );
    expect(contains).toEqual([false, true, false, true]);

    const buckets = await configEpochBucketBatch(
      [
        { appliedAts: [100, 300, 500], openedAtMs: 99 },
        { appliedAts: [100, 300, 500], openedAtMs: 350 },
        { appliedAts: [], openedAtMs: 500 },
      ],
      { env: FLAGS_OFF_ENV },
    );
    expect(buckets).toEqual([-1, 1, -1]);

    const precedes = await epochCandidatePrecedesBatch(
      [
        { flaggedA: true, startedAMs: 10, flaggedB: false, startedBMs: 20 },
        { flaggedA: false, startedAMs: 200, flaggedB: false, startedBMs: 300 },
        { flaggedA: false, startedAMs: 200, flaggedB: false, startedBMs: 200 },
      ],
      { env: FLAGS_OFF_ENV },
    );
    expect(precedes).toEqual([true, false, false]);

    const lookback = await epochLookbackStartBatch(
      [
        { markerStartsMs: [1_000, 3_000], appliedStartsMs: [500, 700] },
        { markerStartsMs: [], appliedStartsMs: [] },
        { markerStartsMs: [1_000, 3_000], appliedStartsMs: [] },
      ],
      { env: FLAGS_OFF_ENV },
    );
    expect(lookback).toEqual([500, null, 1_000]);

    expect(await epochSampleComparableKernel(5, 5, 5, { env: FLAGS_OFF_ENV })).toBe(true);
    expect(await epochSampleComparableKernel(4, 5, 5, { env: FLAGS_OFF_ENV })).toBe(false);
  });

  it("fails safe to the no-signal policy when the kernel is unavailable", async () => {
    expect(
      await epochWindowContainsBatch(
        [{ closedAtMs: 1_500, startedAtMs: 1_000, endedAtMs: 2_000 }],
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual([false]);
    expect(
      await configEpochBucketBatch([{ appliedAts: [100, 300], openedAtMs: 350 }], {
        env: MISSING_BIN_ENV,
      }),
    ).toEqual([-1]);
    expect(
      await epochCandidatePrecedesBatch(
        [{ flaggedA: true, startedAMs: 10, flaggedB: false, startedBMs: 20 }],
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual([false]);
    expect(
      await epochLookbackStartBatch([{ markerStartsMs: [1_000, 3_000], appliedStartsMs: [500] }], {
        env: MISSING_BIN_ENV,
      }),
    ).toEqual([null]);
    expect(await epochSampleComparableKernel(5, 5, 5, { env: MISSING_BIN_ENV })).toBe(false);
  });

  it("keeps out-of-domain operands on the fail-safe values without dispatch", async () => {
    expect(
      await epochWindowContainsBatch([{ closedAtMs: 1.5, startedAtMs: 1_000, endedAtMs: 2_000 }], {
        env: FLAGS_OFF_ENV,
      }),
    ).toEqual([false]);
    expect(
      await configEpochBucketBatch([{ appliedAts: [-1], openedAtMs: 350 }], {
        env: FLAGS_OFF_ENV,
      }),
    ).toEqual([-1]);
    expect(
      await epochCandidatePrecedesBatch(
        [{ flaggedA: true, startedAMs: Number.NaN, flaggedB: false, startedBMs: 20 }],
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual([false]);
    expect(
      await epochLookbackStartBatch([{ markerStartsMs: [-5], appliedStartsMs: [] }], {
        env: FLAGS_OFF_ENV,
      }),
    ).toEqual([null]);
    expect(await epochSampleComparableKernel(5, 5, -1, { env: FLAGS_OFF_ENV })).toBe(false);
  });
});

describe("provenance Blood primary", () => {
  it("dispatches with both flags off and matches measured/comparable semantics", async () => {
    const datapi = { source: "datapi" as const, provider: "datapi" as const };
    const gecko = { source: "geckoterminal" as const, provider: "geckoterminal" as const };
    const dex = { source: "geckoterminal" as const, provider: "dexscreener" as const };
    const legacyGecko = { source: "geckoterminal" as const, provider: undefined };
    const heuristic = { source: "heuristic" as const, provider: undefined };
    expect(await evaluateStatsSourceComparableKernel(datapi, datapi, { env: FLAGS_OFF_ENV })).toBe(
      true,
    );
    expect(await evaluateStatsSourceComparableKernel(gecko, gecko, { env: FLAGS_OFF_ENV })).toBe(
      true,
    );
    expect(await evaluateStatsSourceComparableKernel(gecko, dex, { env: FLAGS_OFF_ENV })).toBe(
      false,
    );
    expect(
      await evaluateStatsSourceComparableKernel(legacyGecko, gecko, { env: FLAGS_OFF_ENV }),
    ).toBe(true);
    expect(
      await evaluateStatsSourceComparableKernel(heuristic, heuristic, { env: FLAGS_OFF_ENV }),
    ).toBe(false);
    expect(await evaluateStatsSourceComparableKernel(datapi, gecko, { env: FLAGS_OFF_ENV })).toBe(
      false,
    );
  });

  it("fails closed to not-comparable when the kernel is unavailable", async () => {
    expect(
      await evaluateStatsSourceComparableKernel(
        { source: "datapi", provider: undefined },
        { source: "datapi", provider: undefined },
        { env: MISSING_BIN_ENV },
      ),
    ).toBe(false);
  });
});
