import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import {
  forkOrcaPaperRefreshLoop,
  interruptOrcaPaperRefreshLoop,
  runOrcaPaperRefreshLoop,
} from "../engine/orca-paper-refresh-loop.js";

describe("runOrcaPaperRefreshLoop (lifecycle-owned Orca cadence)", () => {
  it("refreshes at every configured interval and stops once shutting down", async () => {
    const sleeps: number[] = [];
    const refreshes: number[] = [];
    let now = 1_000;
    let shuttingDown = false;
    await Effect.runPromise(
      runOrcaPaperRefreshLoop({
        intervalMs: 60_000,
        isShuttingDown: () => shuttingDown,
        now: () => now,
        sleep: (ms) =>
          Effect.sync(() => {
            sleeps.push(ms);
            now += ms;
          }),
        refresh: (nowMs) =>
          Effect.sync(() => {
            refreshes.push(nowMs);
            if (refreshes.length >= 3) shuttingDown = true;
          }),
      }),
    );
    expect(sleeps).toEqual([60_000, 60_000, 60_000]);
    expect(refreshes).toEqual([61_000, 121_000, 181_000]);
  });

  it("does not refresh when shutdown is requested at start or during the wait", async () => {
    let sleeps = 0;
    let refreshes = 0;
    await Effect.runPromise(
      runOrcaPaperRefreshLoop({
        intervalMs: 10_000,
        isShuttingDown: () => true,
        sleep: () => {
          sleeps += 1;
          return Effect.void;
        },
        refresh: () => {
          refreshes += 1;
          return Effect.void;
        },
      }),
    );
    expect(sleeps).toBe(0);
    expect(refreshes).toBe(0);

    let shuttingDown = false;
    await Effect.runPromise(
      runOrcaPaperRefreshLoop({
        intervalMs: 10_000,
        isShuttingDown: () => shuttingDown,
        sleep: () =>
          Effect.sync(() => {
            sleeps += 1;
            shuttingDown = true;
          }),
        refresh: () =>
          Effect.sync(() => {
            refreshes += 1;
          }),
      }),
    );
    expect(sleeps).toBe(1);
    expect(refreshes).toBe(0);
  });

  it("is interruptible for shutdown cleanup", async () => {
    let cleanedUp = false;
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runOrcaPaperRefreshLoop({
            intervalMs: 10_000,
            isShuttingDown: () => false,
            sleep: () =>
              Effect.never.pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    cleanedUp = true;
                  }),
                ),
              ),
            refresh: () => Effect.void,
          }),
          { startImmediately: true },
        );
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(cleanedUp).toBe(true);
  });

  it("forks only when both paper gates are enabled, and clamps the cadence floor", async () => {
    const sleeps: number[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const disabled = yield* forkOrcaPaperRefreshLoop({
          enabled: false,
          paperTrading: true,
          intervalMs: 60_000,
          isShuttingDown: () => false,
          refresh: () => Effect.void,
        });
        expect(disabled).toBeNull();
        const liveMode = yield* forkOrcaPaperRefreshLoop({
          enabled: true,
          paperTrading: false,
          intervalMs: 60_000,
          isShuttingDown: () => false,
          refresh: () => Effect.void,
        });
        expect(liveMode).toBeNull();
        const enabled = yield* forkOrcaPaperRefreshLoop({
          enabled: true,
          paperTrading: true,
          intervalMs: 1,
          isShuttingDown: () => false,
          sleep: (ms) =>
            Effect.gen(function* () {
              sleeps.push(ms);
              return yield* Effect.never;
            }),
          refresh: () => Effect.void,
        });
        expect(enabled).not.toBeNull();
        yield* Effect.yieldNow;
        yield* interruptOrcaPaperRefreshLoop(enabled);
      }),
    );
    expect(sleeps).toEqual([10_000]);
  });
});
