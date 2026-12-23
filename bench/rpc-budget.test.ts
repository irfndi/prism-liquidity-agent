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
 *    same demand is served with zero refusals;
 *  - a reservation that outlives its caller's cancellation, and a compound read
 *    whose own queue waits expire its attempt.
 */
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAttemptQueueClock,
  createTransportPacer,
  resolveRpcMinIntervalMs,
  withQueueAwareTimeout,
} from "../engine/rpc-budget.js";
import { RPC_REQUEST_TIMEOUT_MS } from "../engine/adapter/types-and-constants.js";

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

/**
 * The assertion this suite relies on, kept as one function so its own negative
 * control can prove it fails on the defect it exists to catch. A span-only
 * check (`max - min`) accepts `[0, 120, 120, 120]` — three dispatches at the
 * same instant — which is exactly the pacing hole being fixed, so every
 * ADJACENT gap is checked instead.
 */
function expectSpacedStartToStart(dispatchedAt: readonly number[], intervalMs: number): void {
  const sorted = [...dispatchedAt].sort((a, b) => a - b);
  expect(sorted).toHaveLength(dispatchedAt.length);
  for (let i = 1; i < sorted.length; i += 1) {
    expect(
      sorted[i]! - sorted[i - 1]!,
      `dispatch ${i - 1} -> ${i} of ${sorted.join(",")}`,
    ).toBeGreaterThanOrEqual(intervalMs - 5);
  }
}

describe("transport pacer gate", () => {
  it("reports the gate it will actually apply, including a live interval widening", async () => {
    // The stored advisory slot is written at dispatch time; selection must rank
    // on the gate the pacer will apply NEXT, or a leg throttled after its last
    // dispatch still looks like it has the old (shorter) spacing.
    let intervalMs = 1_000;
    const slot = { nextRpcStartAt: 0 };
    const pacer = createTransportPacer({ readIntervalMs: () => intervalMs, slot });

    expect(pacer.nextDispatchAtMs()).toBe(0);
    await pacer.reserve();
    const firstGate = pacer.nextDispatchAtMs();
    expect(firstGate).toBeGreaterThanOrEqual(Date.now() + 1_000 - 50);

    intervalMs = 4_000;
    // A 429 widened the leg's spacing: the gate moves out immediately, not at
    // the next dispatch.
    expect(pacer.nextDispatchAtMs()).toBeGreaterThanOrEqual(firstGate + 3_000 - 50);
  });
});

describe("transport pacer reload", () => {
  it("honours a pacing floor raised while a reservation is queued", async () => {
    // A reload that raises RPC_MIN_INTERVAL_MS must reach the dispatch that is
    // already waiting, not only the next one: the floor is a cap, not a
    // snapshot. Pre-fix, `reserve` captured the interval before queueing and
    // slept the old (shorter) gap.
    let intervalMs = 20;
    const slot = { nextRpcStartAt: 0 };
    const pacer = createTransportPacer({ readIntervalMs: () => intervalMs, slot });

    await pacer.reserve();
    const firstDispatchedAt = Date.now();

    // The reload lands while the second reservation is still waiting.
    intervalMs = 200;
    await pacer.reserve();

    expect(Date.now() - firstDispatchedAt).toBeGreaterThanOrEqual(150);
  });
});

describe("transport pacer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks every adjacent dispatch gap, not just the span", () => {
    // Positive control: correctly spaced.
    expectSpacedStartToStart([0, 40, 80, 120], 40);
    // Negative control — the defect this helper exists for. A span assertion
    // accepted this sequence (span 120 >= 3 * 40), so three simultaneous
    // dispatches could pass a "the pacer spaces dispatches" test.
    expect(() => expectSpacedStartToStart([0, 120, 120, 120], 40)).toThrow();
  });

  it("spaces dispatches at the interval even when they arrive together", async () => {
    const pacer = createTransportPacer({ readIntervalMs: () => 40, slot: { nextRpcStartAt: 0 } });
    const dispatchedAt: number[] = [];
    await Promise.all(
      Array.from({ length: 4 }, () =>
        pacer.reserve().then(() => {
          dispatchedAt.push(Date.now());
        }),
      ),
    );
    // The pre-fix bypass dispatched these in the same few milliseconds; the
    // gate must hold them ≥ interval apart, start to start.
    expectSpacedStartToStart(dispatchedAt, 40);
  });

  it("does not slow a healthy stream below the interval", async () => {
    const pacer = createTransportPacer({ readIntervalMs: () => 20, slot: { nextRpcStartAt: 0 } });
    const started = Date.now();
    for (let i = 0; i < 3; i += 1) {
      await pacer.reserve();
    }
    // Three back-to-back reservations cost two intervals, not three: the first
    // slot is available immediately. The bound rejects doubled spacing (~80 ms)
    // while leaving the correct ~40 ms a 30 ms margin under CI load.
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(2 * 20 - 5);
    expect(elapsed).toBeLessThan(2 * 20 + 30);
  });

  it("is inert when pacing is disabled (interval 0)", async () => {
    const pacer = createTransportPacer({ readIntervalMs: () => 0, slot: { nextRpcStartAt: 0 } });
    const started = Date.now();
    await Promise.all([pacer.reserve(), pacer.reserve(), pacer.reserve()]);
    expect(Date.now() - started).toBeLessThan(50);
  });

  it("reads the interval per reservation, so a reload applies to the next dispatch", async () => {
    let intervalMs = 40;
    const pacer = createTransportPacer({
      readIntervalMs: () => intervalMs,
      slot: { nextRpcStartAt: 0 },
    });
    const started = Date.now();
    await pacer.reserve();
    intervalMs = 0;
    await pacer.reserve();
    // The reloaded interval governs the second reservation: no 40 ms wait.
    expect(Date.now() - started).toBeLessThan(20);
  });

  it("re-checks the slot when a stalled loop releases every waiter at once", async () => {
    vi.useFakeTimers();
    const pacer = createTransportPacer({ readIntervalMs: () => 40, slot: { nextRpcStartAt: 0 } });
    const dispatchedAt: number[] = [];
    const dispatch = (): Promise<void> =>
      pacer.reserve().then(() => {
        dispatchedAt.push(Date.now());
      });
    const pending = Promise.all([dispatch(), dispatch(), dispatch()]);
    // A 500 ms event-loop stall: every queued timer comes due in the same turn.
    // Measuring each wait from the previous ACTUAL dispatch is what keeps them
    // apart; a gate that predicts slots on arrival dispatched two at once
    // (measured [0, 501, 501]).
    await vi.advanceTimersByTimeAsync(500);
    for (let i = 0; i < 5 && dispatchedAt.length < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(500);
    }
    await pending;
    expect(dispatchedAt).toHaveLength(3);
    expectSpacedStartToStart(dispatchedAt, 40);
  });

  it("rejects an already-aborted reservation without taking a slot", async () => {
    const pacer = createTransportPacer({ readIntervalMs: () => 40, slot: { nextRpcStartAt: 0 } });
    const controller = new AbortController();
    controller.abort();
    await expect(pacer.reserve(controller.signal)).rejects.toThrow(/aborted/);
    // Nothing was reserved: the slot is still open for the next dispatch.
    const started = Date.now();
    await pacer.reserve();
    expect(Date.now() - started).toBeLessThan(20);
  });

  it("releases a slot cancelled mid-wait, so the next dispatch is not delayed", async () => {
    const pacer = createTransportPacer({ readIntervalMs: () => 60, slot: { nextRpcStartAt: 0 } });
    const claimedAt = Date.now();
    await pacer.reserve();
    const controller = new AbortController();
    const cancelled = pacer.reserve(controller.signal);
    setTimeout(() => controller.abort(), 15);
    await expect(cancelled).rejects.toThrow(/aborted/);
    await pacer.reserve();
    const waitedMs = Date.now() - claimedAt;
    // The cancelled waiter held no claim, so the next dispatch waits its own
    // interval from the previous claim — not a second slot borrowed by the
    // request that never sends.
    expect(waitedMs).toBeGreaterThanOrEqual(60 - 5);
    expect(waitedMs).toBeLessThan(60 + 45);
  });

  it("withdraws a reservation whose dispatch never began", async () => {
    const pacer = createTransportPacer({ readIntervalMs: () => 60, slot: { nextRpcStartAt: 0 } });
    const started = Date.now();
    const abandoned = await pacer.reserve();
    abandoned.release();
    // Releasing the withdrawn slot is what lets this claim take effect at once.
    await pacer.reserve();
    expect(Date.now() - started).toBeLessThan(20);
  });
});

/**
 * One logical operation, several dispatches. At the shipped 250 ms interval a
 * 4-dispatch position read queues 750 ms inside a 15 s attempt (5 % of it), but
 * at the shipped 14,400/day budget spacing (6,000 ms) the same read queues
 * 18,000 ms — longer than the whole attempt. The attempt deadline must therefore
 * charge network time only, or pacing alone turns healthy compound reads into
 * retried timeouts.
 */
describe("compound reads inside one attempt", () => {
  async function pacedCompoundRead(args: {
    readonly intervalMs: number;
    readonly dispatches: number;
    readonly networkMs: number;
  }): Promise<{ readonly elapsedMs: number; readonly dispatchedAt: number[] }> {
    const pacer = createTransportPacer({
      readIntervalMs: () => args.intervalMs,
      slot: { nextRpcStartAt: 0 },
    });
    const queue = createAttemptQueueClock();
    const dispatchedAt: number[] = [];
    const started = Date.now();
    const read = Effect.gen(function* () {
      for (let i = 0; i < args.dispatches; i += 1) {
        const queuedFromMs = Date.now();
        yield* Effect.promise(() => pacer.reserve());
        queue.queuedMs += Date.now() - queuedFromMs;
        dispatchedAt.push(Date.now());
        yield* Effect.sleep(args.networkMs);
      }
      return dispatchedAt.length;
    });
    const outcome = await Effect.runPromise(
      withQueueAwareTimeout(read, { timeoutMs: 1_000, queue }).pipe(
        Effect.match({
          onSuccess: (dispatches: number) => ({ ok: true as const, dispatches }),
          onFailure: (error: Error) => ({ ok: false as const, message: error.message }),
        }),
      ),
    );
    expect(outcome.ok, "a healthy compound read must complete").toBe(true);
    return { elapsedMs: Date.now() - started, dispatchedAt };
  }

  it("bounds the attempt by network time only, never by its own queue", async () => {
    // 3 waits of 120 ms = 360 ms of queue against a 1 s deadline: the read
    // would fail if queue time were charged, and completes because it is not.
    const { dispatchedAt } = await pacedCompoundRead({
      intervalMs: 120,
      dispatches: 4,
      networkMs: 5,
    });
    expect(dispatchedAt).toHaveLength(4);
    expectSpacedStartToStart(dispatchedAt, 120);
  });

  it("still fails an attempt whose own network time exceeds the budget", async () => {
    const queue = createAttemptQueueClock();
    const started = Date.now();
    const outcome = await Effect.runPromise(
      withQueueAwareTimeout(Effect.sleep(2_000).pipe(Effect.as("completed")), {
        timeoutMs: 100,
        queue,
      }).pipe(
        Effect.match({
          onSuccess: (value: string) => ({ ok: true as const, value }),
          onFailure: (error: Error) => ({ ok: false as const, message: error.message }),
        }),
      ),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toBe("RPC request timeout after 0.1s");
    }
    // Queue credit is the only thing that moves the deadline; a hung dispatch
    // gets none, so it fails at the attempt budget.
    expect(Date.now() - started).toBeLessThan(600);
  });

  it("fits a 4-dispatch compound read at the shipped default with headroom to spare", async () => {
    // Shipped default: RPC_REQUESTS_PER_DAY unset (0 = off) and
    // RPC_MIN_INTERVAL_MS 250. Measured, not modelled: 4 dispatches cost 3
    // intervals of queue = ~750 ms.
    const { elapsedMs } = await pacedCompoundRead({
      intervalMs: 250,
      dispatches: 4,
      networkMs: 5,
    });
    const headroomMs = RPC_REQUEST_TIMEOUT_MS - elapsedMs;
    // 15,000 ms attempt - ~750 ms queue = ~14,250 ms of headroom (95 % of the
    // attempt). Asserted at 12 s so a CI stall cannot flake it while a
    // regression that charges queue time (or a 1 s spacing) still fails.
    expect(elapsedMs).toBeLessThan(3_000);
    expect(headroomMs).toBeGreaterThan(12_000);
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
