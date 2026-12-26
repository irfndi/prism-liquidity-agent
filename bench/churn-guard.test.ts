/** Churn circuit breaker tests: per-pool same-day re-entry cap. */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { countEntriesOnUtcDay, evaluateChurnGuard, utcDayStart } from "../engine/churn-guard.js";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { makePosition } from "./helpers.js";

const DAY = 86_400_000;
const day0 = utcDayStart(Date.UTC(2026, 7, 22, 10, 0, 0));

describe("utcDayStart", () => {
  it("floors to UTC midnight", () => {
    expect(day0).toBe(Date.UTC(2026, 7, 22, 0, 0, 0));
    expect(utcDayStart(day0 + 1)).toBe(day0);
    expect(utcDayStart(day0 - 1)).toBe(day0 - DAY);
  });
});

describe("countEntriesOnUtcDay", () => {
  it("counts only entries within the day window", () => {
    const entries = [
      { openedAt: day0 - 1000, closed: true }, // yesterday — out
      { openedAt: day0 + 1000, closed: true },
      { openedAt: day0 + DAY / 2, closed: true },
      { openedAt: day0 + DAY, closed: false }, // next day — out
    ];
    expect(countEntriesOnUtcDay(entries, day0)).toBe(2);
  });

  it("counts open and closed rows alike", () => {
    const entries = [
      { openedAt: day0 + 1000, closed: true },
      { openedAt: day0 + 2000, closed: false },
    ];
    expect(countEntriesOnUtcDay(entries, day0)).toBe(2);
  });
});

describe("evaluateChurnGuard", () => {
  it("never blocks when the cap is 0 (operator opt-out)", () => {
    const history = Array.from({ length: 50 }, (_, i) => ({
      openedAt: day0 + i * 1000,
      closed: true,
    }));
    expect(
      evaluateChurnGuard({ history, maxEntriesPerPoolPerDay: 0, nowMs: day0 + DAY }).blocked,
    ).toBe(false);
  });

  it("blocks when today's entries reach the cap", () => {
    const history = [
      { openedAt: day0 + 1000, closed: true },
      { openedAt: day0 + 2000, closed: true },
      { openedAt: day0 + 3000, closed: false },
      { openedAt: day0 + 4000, closed: true },
      { openedAt: day0 - DAY, closed: true }, // yesterday — free
    ];
    const v = evaluateChurnGuard({ history, maxEntriesPerPoolPerDay: 4, nowMs: day0 + 5000 });
    expect(v.blocked).toBe(true);
    expect(v.todayCount).toBe(4);
  });

  it("passes under the cap and resets next day", () => {
    const history = [
      { openedAt: day0 + 1000, closed: true },
      { openedAt: day0 + 2000, closed: true },
    ];
    expect(
      evaluateChurnGuard({ history, maxEntriesPerPoolPerDay: 4, nowMs: day0 + 3000 }).blocked,
    ).toBe(false);
    expect(
      evaluateChurnGuard({ history, maxEntriesPerPoolPerDay: 4, nowMs: day0 + DAY }).blocked,
    ).toBe(false);
  });

  it("fails open on empty history", () => {
    const v = evaluateChurnGuard({ history: [], maxEntriesPerPoolPerDay: 4, nowMs: Date.now() });
    expect(v.blocked).toBe(false);
    expect(v.todayCount).toBe(0);
  });
});

describe("churn-guard hot-window exemption (DB count + gate)", () => {
  const POOL = "PoolChurnHot11111111111111111111111111111111";

  function closedAt(positionId: string, positionMode: string | null, timestamp: number) {
    return makePosition({
      positionId,
      poolAddress: POOL,
      positionPubKey: null,
      timestamp,
      closedAt: timestamp + 1_000,
      positionMode,
    });
  }

  it("excludes hot-window closes but keeps NULL and other modes counted", async () => {
    const dayStartMs = utcDayStart(Date.UTC(2026, 11, 18, 10, 0, 0));
    const program = Effect.gen(function* () {
      const db = yield* DbService;
      for (const row of [
        closedAt("hot-1", "hot-window", dayStartMs + 1_000),
        closedAt("hot-2", "hot-window", dayStartMs + 2_000),
        closedAt("normal-1", null, dayStartMs + 3_000),
        closedAt("launch-1", "launch", dayStartMs + 4_000),
        closedAt("angel-1", "fallen-angel", dayStartMs + 5_000),
        // Yesterday — outside the day window.
        closedAt("normal-old", null, dayStartMs - 1_000),
      ]) {
        yield* db.savePosition(row);
      }
      return yield* db.countPoolClosedEntriesOpenedOnDay(POOL, dayStartMs);
    });
    const count = await Effect.runPromise(Effect.provide(program, DbLive(":memory:")));
    expect(count).toBe(3);
  });

  it("hot-window closes do NOT trigger [churn-guard] for normal/launch entries on the same pool", async () => {
    const dayStartMs = utcDayStart(Date.UTC(2026, 11, 18, 10, 0, 0));
    const program = Effect.gen(function* () {
      const db = yield* DbService;
      for (let i = 0; i < 4; i++) {
        yield* db.savePosition(closedAt(`hot-${i}`, "hot-window", dayStartMs + 1_000 + i * 100));
      }
      const closedTodayCount = yield* db.countPoolClosedEntriesOpenedOnDay(POOL, dayStartMs);
      // Exactly the churn-guard history assembly from program.ts: closed
      // count + currently-open non-hot positions.
      const open = [
        makePosition({
          positionId: "open-normal",
          poolAddress: POOL,
          timestamp: dayStartMs + 10_000,
          positionMode: null,
        }),
        makePosition({
          positionId: "open-hot",
          poolAddress: POOL,
          timestamp: dayStartMs + 11_000,
          positionMode: "hot-window",
        }),
      ];
      const history = [
        ...Array.from({ length: closedTodayCount }, () => ({
          openedAt: dayStartMs,
          closed: true,
        })),
        ...open
          .filter((p) => p.positionMode !== "hot-window")
          .map((p) => ({ openedAt: p.timestamp, closed: false })),
      ];
      return evaluateChurnGuard({
        history,
        maxEntriesPerPoolPerDay: 2,
        nowMs: dayStartMs + 20_000,
      });
    });
    const verdict = await Effect.runPromise(Effect.provide(program, DbLive(":memory:")));
    // One open normal entry counts; four hot-window closes are exempt.
    expect(verdict.todayCount).toBe(1);
    expect(verdict.blocked).toBe(false);
  });
});
