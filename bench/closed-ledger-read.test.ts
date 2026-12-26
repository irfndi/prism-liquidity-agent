import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { readClosedLedgerForCycle } from "../engine/cycle/closed-ledger-read.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";
import type { DbApi } from "../engine/contracts/db.js";
import { makeDb } from "./helpers.js";

interface LedgerRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd: number;
  readonly closedAt: number;
}

function row(id: string, pnl: number | null, closedAt: number): LedgerRow {
  return { positionId: id, poolAddress: "A", realizedPnlUsd: pnl, depositedUsd: 100, closedAt };
}

function run(config: Partial<LiveProgramRuntime["config"]>, rows: ReadonlyArray<LedgerRow>) {
  const limits: number[] = [];
  const db: DbApi = makeDb({
    getClosedPnlObservations: (query) => {
      const perPoolLimit = query?.perPoolLimit ?? 0;
      const poolAddresses = query?.poolAddresses ?? [];
      limits.push(perPoolLimit);
      return Effect.succeed(
        rows.filter((r) => poolAddresses.includes(r.poolAddress)).slice(0, perPoolLimit),
      );
    },
  });
  return Effect.runPromise(
    readClosedLedgerForCycle({
      db,
      // SAFETY: each test supplies the subset of config flags the read plan reads.
      config: config as LiveProgramRuntime["config"],
      poolsToScan: ["A"],
    }),
  ).then((res) => ({ res, limits }));
}

describe("closed-ledger bounded read", () => {
  it("starts at the small streak window when the newest rows contain a win", async () => {
    const rows = [row("r1", 5, 5), row("r2", -3, 4), row("r3", -2, 3), row("r4", -1, 2)];
    const { limits } = await run({ poolPnlKillSwitchMaxConsecLosses: 2 }, rows);
    expect(limits).toEqual([4]);
  });

  it("extends the window when every row is a loss", async () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(`r${i}`, -1, 10 - i));
    const { limits } = await run({ poolPnlKillSwitchMaxConsecLosses: 2 }, rows);
    expect(limits).toEqual([4, 8, 16]);
  });

  it("asks for the configured trailing window when only the trailing kill switch is armed", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`r${i}`, 1, 12 - i));
    const { limits } = await run(
      { poolPnlKillSwitchEnabled: true, poolPnlKillSwitchMinClosedPositions: 10 },
      rows,
    );
    expect(limits).toEqual([10]);
  });

  it("skips the read when no consumer is armed", async () => {
    const { limits, res } = await run({}, [row("r1", 1, 1)]);
    expect(limits).toEqual([]);
    expect(res.available).toBe(false);
  });
});
