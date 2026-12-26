import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  readPreviousSnapshots,
  type SnapshotHistorySource,
} from "../engine/cycle/snapshot-history.js";
import type { PoolSnapshot } from "../engine/types.js";

function snapshot(timestamp: number): PoolSnapshot {
  return {
    poolAddress: "Pool1111111111111111111111111111111111111111",
    timestamp,
    activeBinId: 0,
    tvlUsd: 1_000,
    volume24hUsd: 100,
    fees24hUsd: 1,
    apr: 1,
    currentPrice: 1,
    binStep: 10,
    tokenXSymbol: "X",
    tokenYSymbol: "Y",
    binArray: { lowerBinId: 0, upperBinId: 0, bins: [], activeBinId: 0 },
  };
}

const POOL = "Pool1111111111111111111111111111111111111111";

describe("readPreviousSnapshots", () => {
  it("returns the bounded anchor rows when the query succeeds", async () => {
    const rows = [snapshot(1_000), snapshot(2_000)];
    let anchorLimit = 0;
    const db: SnapshotHistorySource = {
      getSnapshotPriceAnchors: (_pool, _start, _end, recentLimit) => {
        anchorLimit = recentLimit ?? 0;
        return Effect.succeed(rows);
      },
      getLightSnapshots: () => Effect.succeed([]),
    };
    const result = await Effect.runPromise(readPreviousSnapshots(db, POOL, 0, 3_000, 2));
    expect(result).toEqual(rows);
    expect(anchorLimit).toBe(2);
  });

  it("degrades a failed anchor read to empty history instead of failing the cycle", async () => {
    const db: SnapshotHistorySource = {
      getSnapshotPriceAnchors: () => Effect.fail(new Error("SQLITE_IOERR: disk I/O error")),
      getLightSnapshots: () => Effect.succeed([snapshot(1)]),
    };
    await expect(Effect.runPromise(readPreviousSnapshots(db, POOL, 0, 3_000, 2))).resolves.toEqual(
      [],
    );
  });

  it("falls back to the light read when the anchor projection is absent", async () => {
    const rows = [snapshot(5)];
    let lightReads = 0;
    const db: SnapshotHistorySource = {
      getLightSnapshots: () => {
        lightReads += 1;
        return Effect.succeed(rows);
      },
    };
    await expect(Effect.runPromise(readPreviousSnapshots(db, POOL, 0, 3_000, 2))).resolves.toEqual(
      rows,
    );
    expect(lightReads).toBe(1);
  });

  it("degrades a failed light read to empty history", async () => {
    const db: SnapshotHistorySource = {
      getLightSnapshots: () => Effect.fail(new Error("SQLITE_CORRUPT")),
    };
    await expect(Effect.runPromise(readPreviousSnapshots(db, POOL, 0, 3_000, 2))).resolves.toEqual(
      [],
    );
  });
});
