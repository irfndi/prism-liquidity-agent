/**
 * PRIS-18 loss-cluster gates (all opt-in, default off):
 *  1. ENTRY_UTC_SESSION_GATE_ENABLED — refuse ENTERs inside a UTC hour window.
 *  2. POOL_LOSS_MEMORY_GATE_ENABLED — refuse ENTER after any PRICED losing close.
 *  3. EXIT_LOSS_CAP_ORDER_GUARD_ENABLED — loss cap preempts drift-volatility.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  checkUtcSessionWindow,
  formatUtcClock,
  formatUtcSessionWindow,
} from "../engine/entry-session-gate.js";
import { exitQuoteVsMark } from "../engine/exit-quote-mark.js";
import { capExitBeforeVolatility } from "../engine/position-loss-cap-replay.js";
import { program } from "../engine/program.js";
import { AuditService, DbService, type AuditApi } from "../engine/services.js";
import type { AppConfig } from "../engine/config/types.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

type PoolLosingClose = {
  readonly positionId: string;
  readonly realizedPnlUsd: number;
  readonly closedAt: number;
} | null;
type AuditDecisionRow = Effect.Success<ReturnType<AuditApi["getRecentDecisions"]>>[number];

// ─── 1. UTC session window (pure) ──────────────────────────────────────────

function utcMs(hour: number, minute = 0): number {
  return Date.UTC(2026, 11, 24, hour, minute);
}

async function isWithinUtcSessionWindow(
  nowMs: number,
  window: Parameters<typeof checkUtcSessionWindow>[1],
  deps?: Parameters<typeof checkUtcSessionWindow>[2],
): Promise<boolean> {
  return (await checkUtcSessionWindow(nowMs, window, deps)).inWindow;
}

describe("UTC session window", () => {
  it("blocks the default 00:00-08:00 UTC window and admits outside hours", async () => {
    const window = { startHourUtc: 0, endHourUtc: 8 };
    expect(await isWithinUtcSessionWindow(utcMs(0, 0), window)).toBe(true);
    expect(await isWithinUtcSessionWindow(utcMs(3, 17), window)).toBe(true);
    expect(await isWithinUtcSessionWindow(utcMs(7, 59), window)).toBe(true);
    expect(await isWithinUtcSessionWindow(utcMs(8, 0), window)).toBe(false);
    expect(await isWithinUtcSessionWindow(utcMs(12, 0), window)).toBe(false);
    expect(await isWithinUtcSessionWindow(utcMs(23, 59), window)).toBe(false);
  });

  it("wraps a midnight-crossing window and treats start == end as empty", async () => {
    const wrapped = { startHourUtc: 22, endHourUtc: 6 };
    expect(await isWithinUtcSessionWindow(utcMs(23), wrapped)).toBe(true);
    expect(await isWithinUtcSessionWindow(utcMs(2), wrapped)).toBe(true);
    expect(await isWithinUtcSessionWindow(utcMs(6), wrapped)).toBe(false);
    expect(await isWithinUtcSessionWindow(utcMs(14), wrapped)).toBe(false);
    const empty = { startHourUtc: 4, endHourUtc: 4 };
    expect(await isWithinUtcSessionWindow(utcMs(4), empty)).toBe(false);
  });

  it("treats end hour 24 as running to midnight and formats the window/clock", async () => {
    const toMidnight = { startHourUtc: 22, endHourUtc: 24 };
    expect(await isWithinUtcSessionWindow(utcMs(23, 30), toMidnight)).toBe(true);
    expect(await isWithinUtcSessionWindow(utcMs(0, 30), toMidnight)).toBe(false);
    expect(formatUtcSessionWindow({ startHourUtc: 0, endHourUtc: 8 })).toBe("00:00-08:00 UTC");
    expect(formatUtcClock(utcMs(3, 17))).toBe("03:17 UTC");
  });
});

// ─── 2. Exit quote vs mark + loss-cap ordering (pure) ──────────────────────

describe("exitQuoteVsMark", () => {
  it("computes the signed gap and percentage, and returns null for an unpriceable side", async () => {
    expect(exitQuoteVsMark(100, 96)).toEqual({
      markUsd: 100,
      exitQuoteUsd: 96,
      gapUsd: -4,
      gapPct: -0.04,
    });
    expect(exitQuoteVsMark(0, 5)?.gapPct).toBe(0);
    expect(exitQuoteVsMark(null, 96)).toBeNull();
    expect(exitQuoteVsMark(100, Number.NaN)).toBeNull();
  });
});

describe("capExitBeforeVolatility (loss-cap ordering guard)", () => {
  const base = {
    depositedUsd: 100,
    currentValueUsd: 88,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    maxLossPct: 0.1,
  };

  it("chooses the loss-cap branch when a usable mark breaches the cap", async () => {
    const verdict = capExitBeforeVolatility({ ...base, markUsable: true });
    expect(verdict.kind).toBe("loss-cap");
    if (verdict.kind === "loss-cap") {
      expect(verdict.reasoning).toContain("[position-loss-cap]");
    }
  });

  it("keeps the volatility verdict when not breached, disabled, or the mark is unusable", async () => {
    expect(capExitBeforeVolatility({ ...base, currentValueUsd: 95, markUsable: true }).kind).toBe(
      "volatility",
    );
    expect(capExitBeforeVolatility({ ...base, maxLossPct: 0, markUsable: true }).kind).toBe(
      "volatility",
    );
    expect(capExitBeforeVolatility({ ...base, markUsable: false }).kind).toBe("volatility");
  });
});

// ─── 3. DB pool loss-memory read: NULL realized never counts ───────────────

describe("getLatestPoolLosingClose (DB)", () => {
  const POOL = "PoolLossMemoryRead1111111111111111111111111";

  it("returns the newest PRICED losing close and ignores NULL-realized rows", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      configOverrides: { watchlistPools: [POOL] },
    });
    const result = await Effect.runPromise(
      asOwner<Effect.Effect<PoolLosingClose, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const read = db.getLatestPoolLosingClose;
            if (read === undefined) throw new Error("getLatestPoolLosingClose missing");
            // Older loss.
            yield* db.savePosition(
              makePosition({ positionId: "loss-old", poolAddress: POOL, realizedPnlUsd: -1 }),
            );
            yield* db.closePosition("loss-old", -1);
            // Newer NULL-realized close — must never count as a loss.
            yield* db.savePosition(
              makePosition({ positionId: "null-close", poolAddress: POOL, realizedPnlUsd: null }),
            );
            yield* db.closePosition("null-close", null);
            // Newer WIN — not a loss.
            yield* db.savePosition(
              makePosition({ positionId: "win", poolAddress: POOL, realizedPnlUsd: 3 }),
            );
            yield* db.closePosition("win", 3);
            // Newest loss.
            yield* db.savePosition(
              makePosition({ positionId: "loss-new", poolAddress: POOL, realizedPnlUsd: -5 }),
            );
            yield* db.closePosition("loss-new", -5);
            // Open position must be ignored.
            yield* db.savePosition(
              makePosition({ positionId: "open", poolAddress: POOL, realizedPnlUsd: null }),
            );
            return yield* read(POOL);
          }),
          layer,
        ),
      ),
    );
    expect(result).not.toBeNull();
    expect(result!.positionId).toBe("loss-new");
    expect(result!.realizedPnlUsd).toBe(-5);
  });

  it("returns null when the pool has only NULL-realized and winning closes", async () => {
    const POOL_NULL = "PoolLossMemoryNull1111111111111111111111111";
    const layer = makeTestLayer({
      adapter: makeAdapter({}),
      configOverrides: { watchlistPools: [POOL_NULL] },
    });
    const result = await Effect.runPromise(
      asOwner<Effect.Effect<PoolLosingClose, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            const read = db.getLatestPoolLosingClose;
            if (read === undefined) throw new Error("getLatestPoolLosingClose missing");
            yield* db.savePosition(
              makePosition({
                positionId: "null-only",
                poolAddress: POOL_NULL,
                realizedPnlUsd: null,
              }),
            );
            yield* db.closePosition("null-only", null);
            yield* db.savePosition(
              makePosition({ positionId: "win-only", poolAddress: POOL_NULL, realizedPnlUsd: 2 }),
            );
            yield* db.closePosition("win-only", 2);
            return yield* read(POOL_NULL);
          }),
          layer,
        ),
      ),
    );
    expect(result).toBeNull();
  });
});

// ─── 4. E2E paper cycle: gates off-by-default and gate-on audit rows ───────

const POOL = "PoolLossCluster1111111111111111111111111111";

async function runOneCycle(configOverrides: Partial<AppConfig>, seedLoss = false) {
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tvlUsd: 200_000,
        volume24hUsd: 40_000,
        fees24hUsd: 400,
      }),
    }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: 200_000,
            volume24hUsd: 40_000,
            fees24hUsd: 400,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      maxPositionsPerPool: 2,
      ...configOverrides,
    },
  });
  const test = Effect.gen(function* () {
    if (seedLoss) {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ positionId: "prior-loss", poolAddress: POOL, realizedPnlUsd: -4 }),
      );
      yield* db.closePosition("prior-loss", -4);
    }
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(50);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<AuditDecisionRow>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

function currentUtcHour(): number {
  return Math.floor(Date.now() / 3_600_000) % 24;
}

describe("UTC session gate (E2E)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 11, 24, 12, 0, 0));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is off by default — no [utc-session-gate] row", async () => {
    const decisions = await runOneCycle({});
    expect(decisions.some((d) => d.reasoning.includes("[utc-session-gate]"))).toBe(false);
  }, 15_000);

  it("blocks ENTER inside the enabled window with an audit row naming the window and pool", async () => {
    const hour = currentUtcHour();
    const decisions = await runOneCycle({
      entryUtcSessionGateEnabled: true,
      entryUtcSessionStartHour: hour,
      entryUtcSessionEndHour: hour + 1,
    });
    const rows = decisions.filter((d) => d.reasoning.includes("[utc-session-gate]"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain(POOL);
    expect(rows[0]!.reasoning).toContain("UTC");
    expect(rows[0]!.riskResult.approved).toBe(false);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("admits ENTER when the enabled window excludes the current hour", async () => {
    const hour = currentUtcHour();
    const decisions = await runOneCycle({
      entryUtcSessionGateEnabled: true,
      entryUtcSessionStartHour: (hour + 1) % 24,
      entryUtcSessionEndHour: hour === 22 ? 24 : (hour + 2) % 24,
    });
    expect(decisions.some((d) => d.reasoning.includes("[utc-session-gate]"))).toBe(false);
  }, 15_000);
});

describe("pool loss memory gate (E2E)", () => {
  it("is off by default — a prior losing close does not block ENTER", async () => {
    const decisions = await runOneCycle({}, true);
    expect(decisions.some((d) => d.reasoning.includes("[pool-loss-memory]"))).toBe(false);
  }, 15_000);

  it("blocks ENTER after a prior priced losing close and cites the prior loss row id", async () => {
    const decisions = await runOneCycle({ poolLossMemoryGateEnabled: true }, true);
    const rows = decisions.filter((d) => d.reasoning.includes("[pool-loss-memory]"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasoning).toContain("prior-loss");
    expect(rows[0]!.riskResult.approved).toBe(false);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("admits ENTER when the pool's only prior close is a win", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          tvlUsd: 200_000,
          volume24hUsd: 40_000,
          fees24hUsd: 400,
        }),
      }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: POOL,
              tvlUsd: 200_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        maxPositionsPerPool: 2,
        poolLossMemoryGateEnabled: true,
      },
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<AuditDecisionRow>, Error, never>>(
        Effect.provide(
          Effect.gen(function* () {
            const db = yield* DbService;
            yield* db.savePosition(
              makePosition({ positionId: "prior-win", poolAddress: POOL, realizedPnlUsd: 2 }),
            );
            yield* db.closePosition("prior-win", 2);
            yield* runProgramCycle(program);
            const audit = yield* AuditService;
            return yield* audit.getRecentDecisions(50);
          }),
          layer,
        ),
      ),
    );
    expect(decisions.some((d) => d.reasoning.includes("[pool-loss-memory]"))).toBe(false);
  }, 15_000);
});
