/**
 * Per-arm RPC request budget and the transport pacer it relies on (#609/#610).
 *
 * Catches, in order:
 *  - a budget that computes a spacing from the wrong unit (per cycle instead of
 *    per dispatch), so a declared daily allowance is exceeded;
 *  - a budget that speeds an explicitly slower interval back up;
 *  - the measured bypass (2026-12-23): DLMM SDK-internal `Connection` reads never
 *    passed the adapter's Effect-level pacer, so a 6000 ms interval still put
 *    requests on the wire 20-30 ms apart and nothing could bound the rate;
 *  - two profiles on one per-IP quota with no budget: measured 23 % of attempts
 *    refused, 2.6x provider-visible demand. With each arm's derived spacing the
 *    same demand is served with zero refusals.
 */
import { describe, expect, it } from "vitest";
import { createTransportPacer, resolveRpcMinIntervalMs } from "../engine/rpc-budget.js";

describe("rpc request budget", () => {
  it("derives the dispatch spacing a daily allowance implies", () => {
    // 14_400 requests/day is 10/min, i.e. one dispatch every 6 s.
    expect(resolveRpcMinIntervalMs({ configuredIntervalMs: 250, budgetPerDay: 14_400 })).toEqual({
      intervalMs: 6_000,
      derivedFromBudgetMs: 6_000,
    });
    // 86_400/day is exactly one per second.
    expect(
      resolveRpcMinIntervalMs({ configuredIntervalMs: 0, budgetPerDay: 86_400 }).intervalMs,
    ).toBe(1_000);
  });

  it("never speeds up an explicitly slower interval, and no budget is no change", () => {
    // A conservative operator interval outruns the budget's spacing.
    const slower = resolveRpcMinIntervalMs({ configuredIntervalMs: 10_000, budgetPerDay: 14_400 });
    expect(slower.intervalMs).toBe(10_000);
    expect(slower.derivedFromBudgetMs).toBe(6_000);
    // 0 (off), negative and non-finite budgets leave the configured interval alone.
    for (const budgetPerDay of [0, -1, Number.NaN]) {
      expect(resolveRpcMinIntervalMs({ configuredIntervalMs: 250, budgetPerDay })).toEqual({
        intervalMs: 250,
        derivedFromBudgetMs: 0,
      });
    }
  });
});

describe("transport pacer", () => {
  it("spaces dispatches at the interval even when they arrive together", async () => {
    const pacer = createTransportPacer({ intervalMs: 40, slot: { nextRpcStartAt: 0 } });
    const dispatchedAt: number[] = [];
    await Promise.all(
      Array.from({ length: 4 }, () =>
        pacer.reserve().then(() => {
          dispatchedAt.push(Date.now());
        }),
      ),
    );
    expect(dispatchedAt).toHaveLength(4);
    // The pre-fix bypass dispatched these in the same few milliseconds; the
    // gate must hold them ≥ interval apart, start to start.
    const span = Math.max(...dispatchedAt) - Math.min(...dispatchedAt);
    expect(span).toBeGreaterThanOrEqual(3 * 40 - 5);
  });

  it("does not slow a healthy stream below the interval", async () => {
    const pacer = createTransportPacer({ intervalMs: 20, slot: { nextRpcStartAt: 0 } });
    const started = Date.now();
    for (let i = 0; i < 3; i += 1) {
      await pacer.reserve();
    }
    // Three back-to-back reservations cost two intervals, not three: the first
    // slot is available immediately.
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2 * 20 - 5);
    expect(elapsed).toBeLessThan(2 * 20 + 200);
  });

  it("is inert when pacing is disabled (interval 0)", async () => {
    const pacer = createTransportPacer({ intervalMs: 0, slot: { nextRpcStartAt: 0 } });
    const started = Date.now();
    await Promise.all([pacer.reserve(), pacer.reserve(), pacer.reserve()]);
    expect(Date.now() - started).toBeLessThan(50);
  });
});

/**
 * Two profiles, one provider quota: the provider admits 30 requests per rolling
 * 60 s per IP and refuses the rest with 429. This is the shape measured on the
 * box (one arm 12.3 %, two arms 23 % of attempts refused).
 */
describe("shared per-IP quota contention", () => {
  const PROVIDER_BUDGET_PER_MIN = 30;
  const POOLS_PER_CYCLE = 12;
  const CYCLES = 4;
  const CYCLE_MS = 30_000;

  interface ContentionResult {
    readonly refusals: number;
    readonly attempts: number;
  }

  /**
   * Each arm dispatches `POOLS_PER_CYCLE` reads per cycle, spaced by its
   * effective interval; the provider refuses whatever lands on a full window.
   */
  function runTwoArms(intervalMs: number): ContentionResult {
    const arms = ["arm-a", "arm-b"].map(() => ({ nextSlotMs: 0 }));
    const window: number[] = [];
    let refusals = 0;
    let attempts = 0;

    for (let cycle = 0; cycle < CYCLES; cycle += 1) {
      const cycleStartMs = cycle * CYCLE_MS;
      for (const arm of arms) {
        for (let pool = 0; pool < POOLS_PER_CYCLE; pool += 1) {
          // One dispatch: reserve the arm's next slot, then hit the provider.
          const slotMs = Math.max(cycleStartMs, arm.nextSlotMs);
          arm.nextSlotMs = slotMs + intervalMs;
          attempts += 1;
          while (window.length > 0 && slotMs - window[0]! > 60_000) window.shift();
          if (window.length >= PROVIDER_BUDGET_PER_MIN) {
            refusals += 1;
          } else {
            window.push(slotMs);
          }
        }
      }
    }
    return { refusals, attempts };
  }

  it("unbudgeted, two arms oversubscribe the shared quota (the bug this guards)", () => {
    const unbudgeted = runTwoArms(250);
    expect(unbudgeted.refusals).toBeGreaterThan(0);
    expect(unbudgeted.attempts).toBe(2 * CYCLES * POOLS_PER_CYCLE);
  });

  it("one derived spacing per arm keeps the shared quota clean", () => {
    // 14_400 requests/day per arm = one dispatch every 6 s: two arms demand
    // 20 requests/min against a 30/min window.
    const { intervalMs } = resolveRpcMinIntervalMs({
      configuredIntervalMs: 250,
      budgetPerDay: 14_400,
    });
    const budgeted = runTwoArms(intervalMs);
    expect(budgeted.refusals, "a request budget must keep both arms inside the quota").toBe(0);
    // No evaluation is given up for it: every pool read still happens.
    expect(budgeted.attempts).toBe(2 * CYCLES * POOLS_PER_CYCLE);
  });
});
