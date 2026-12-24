/**
 * Per-endpoint RPC budgets (keyless multi-provider resilience).
 *
 * Each case names the failure it catches. Measured on the box (see
 * `docs/rpc-endpoint-budgets.md`, harness `handoffs/rpc-endpoints/`):
 *
 *  - One spacing for the whole profile is charged to EVERY leg, so a
 *    three-endpoint pool runs at 3× the profile's rate and every provider is
 *    overshot by the number of legs.
 *  - Selection preferred the first configured leg, so under a per-provider
 *    limit one host absorbed the profile (429 storm) while the others sat idle.
 *  - A spent allowance had no effect on pacing: the profile kept offering
 *    traffic a provider could only refuse.
 */
import { describe, expect, it } from "vitest";
import {
  chargeEndpointDispatch,
  refreshEndpointBudgetPolicy,
  createEndpointBudget,
  effectiveIntervalMs,
  endpointHasBudget,
  endpointRemainingAllowance,
  pickHealthiestEndpoint,
  poolRemainingBudgetFraction,
  recordEndpointRateLimit,
  recordEndpointSuccess,
  resolveEndpointAllowances,
  type EndpointCandidate,
} from "../engine/rpc-endpoint-budget.js";
import {
  parseCycleHealth,
  recordRpc429Hit,
  recordRpcBudgetExhausted,
  recordRpcFailover,
  serializeCycleHealth,
  takeRpcDegradation,
} from "../engine/cycle-health.js";

const T0 = 1_700_000_000_000;
/** The 24h accounting window, the duty floor and the healthy duty (module consts). */
const DAY_MS = 86_400_000;
const DUTY_FLOOR = 0.25;
const HEALTHY_DUTY = 1;

describe("per-endpoint allowance", () => {
  it("splits one profile total across the read pool without ever exceeding it", () => {
    const split = resolveEndpointAllowances({ totalPerDay: 30_000, endpointCount: 3 });
    expect(split.allowances).toEqual([10_000, 10_000, 10_000]);
    expect(split.scaled).toBe(false);
    // Integer division can only UNDER-spend the profile total.
    const uneven = resolveEndpointAllowances({ totalPerDay: 10_000, endpointCount: 3 });
    expect(uneven.allowances.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10_000);
  });

  it("states a provider's own published limit and scales it when the list outspends the profile", () => {
    const stated = resolveEndpointAllowances({
      totalPerDay: 30_000,
      endpointCount: 3,
      overrides: [15_000, 5_000, 0],
    });
    // The zero entry splits what the stated provider limits left: 30k - 20k.
    expect(stated.allowances).toEqual([15_000, 5_000, 10_000]);
    expect(stated.scaled).toBe(false);

    // 20k + 20k + 20k against a 30k profile: scaled to exactly 30k, not 60k.
    const scaled = resolveEndpointAllowances({
      totalPerDay: 30_000,
      endpointCount: 3,
      overrides: [20_000, 20_000, 20_000],
    });
    expect(scaled.scaled).toBe(true);
    expect(scaled.requestedTotal).toBe(60_000);
    expect(scaled.allowances.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(30_000);
  });

  it("is unlimited only when the caller says null, never because a split produced 0", () => {
    const split = resolveEndpointAllowances({ totalPerDay: 0, endpointCount: 2 });
    expect(split.allowances).toEqual([0, 0]);
    // The profile declares no allowance: the adapter installs null (unlimited)
    // and the leg is still paced at the operator floor.
    const unlimited = createEndpointBudget({ allowancePerDay: null, nominalIntervalMs: 250 });
    expect(effectiveIntervalMs(unlimited)).toBe(250);
    expect(endpointHasBudget(unlimited, T0)).toBe(true);

    // A ZERO share is a cap of zero: not selectable, no dispatch charged, no
    // unpaced traffic. Reading 0 as "unlimited" would hand a leg the split left
    // empty an unmetered 250 ms stream — the exact bug this PR removes.
    const starved = createEndpointBudget({ allowancePerDay: 0, nominalIntervalMs: 250 });
    expect(endpointHasBudget(starved, T0)).toBe(false);
    expect(chargeEndpointDispatch(starved, T0)).toBe(false);
    expect(starved.spent).toBe(0);
  });

  it("starves the unstated legs when the stated limits consume the profile total", () => {
    // One paid key stating its published 1,000/day limit + two unstated legs on
    // a 1,000/day profile: the unstated legs get nothing, and the sum stays at
    // the profile total.
    const split = resolveEndpointAllowances({
      totalPerDay: 1_000,
      endpointCount: 3,
      overrides: [1_000],
    });
    expect(split.allowances).toEqual([1_000, 0, 0]);
    expect(split.allowances.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1_000);
    // Empty entries in the middle of the list keep their POSITION instead of
    // shifting another provider's limit onto the wrong endpoint.
    const positioned = resolveEndpointAllowances({
      totalPerDay: 30_000,
      endpointCount: 3,
      overrides: [Number.NaN, 5_000, 10_000],
    });
    expect(positioned.allowances[0]).toBe(15_000);
    expect(positioned.allowances[1]).toBe(5_000);
    expect(positioned.allowances[2]).toBe(10_000);
  });

  it("re-applies a reloaded policy without handing back spent allowance", () => {
    const budget = createEndpointBudget({ allowancePerDay: 1_000, nominalIntervalMs: 250 });
    for (let charge = 0; charge < 400; charge += 1) chargeEndpointDispatch(budget, T0);
    const windowStart = budget.windowStartedAtMs;
    recordEndpointRateLimit(budget, T0);
    const duty = budget.duty;

    // SIGHUP lowers the allowance and slows the floor.
    expect(
      refreshEndpointBudgetPolicy(budget, { allowancePerDay: 500, nominalIntervalMs: 1_000 }),
    ).toBe(true);
    // The spend, the window and the health state survive the reload ...
    expect(budget.spent).toBe(400);
    expect(budget.windowStartedAtMs).toBe(windowStart);
    expect(budget.duty).toBe(duty);
    // 500/day is a 172.8 s allowance spacing, widened by the throttled duty.
    expect(effectiveIntervalMs(budget)).toBe(Math.round(172_800 / duty));
    // ... so a stricter policy cannot grant a fresh allowance.
    expect(endpointHasBudget(budget, T0)).toBe(true);
    for (let charge = 0; charge < 100; charge += 1) {
      expect(chargeEndpointDispatch(budget, T0)).toBe(true);
    }
    expect(chargeEndpointDispatch(budget, T0)).toBe(false);
    // An unchanged policy is a no-op (no log spam, no state churn).
    expect(
      refreshEndpointBudgetPolicy(budget, { allowancePerDay: 500, nominalIntervalMs: 1_000 }),
    ).toBe(false);
  });
});

describe("dispatch pacing", () => {
  it("keeps the operator floor when it is slower than the allowance", () => {
    const slowFloor = createEndpointBudget({ allowancePerDay: 86_400, nominalIntervalMs: 10_000 });
    expect(effectiveIntervalMs(slowFloor)).toBe(10_000);
    const budgetBound = createEndpointBudget({ allowancePerDay: 14_400, nominalIntervalMs: 250 });
    expect(effectiveIntervalMs(budgetBound)).toBe(6_000);
  });

  it("charges one allowance unit per granted dispatch", () => {
    const budget = createEndpointBudget({ allowancePerDay: 14_400, nominalIntervalMs: 0 });
    // The pacer owns the queue; the budget owns what a granted slot costs.
    expect(chargeEndpointDispatch(budget, T0)).toBe(true);
    expect(chargeEndpointDispatch(budget, T0 + 4)).toBe(true);
    expect(budget.spent).toBe(2);
  });

  it("counts every dispatch against the endpoint's own 24h window", () => {
    const budget = createEndpointBudget({ allowancePerDay: 3, nominalIntervalMs: 0 });
    for (let index = 0; index < 3; index += 1) {
      expect(chargeEndpointDispatch(budget, T0)).toBe(true);
    }
    // Spent: the dispatch is refused rather than sent unpaced.
    expect(chargeEndpointDispatch(budget, T0 + 1_000)).toBe(false);
    expect(endpointHasBudget(budget, T0 + 1_000)).toBe(false);
    // ... and the window rolls, so the allowance is not permanent.
    expect(endpointHasBudget(budget, T0 + DAY_MS + 1)).toBe(true);
    expect(chargeEndpointDispatch(budget, T0 + DAY_MS + 2)).toBe(true);
  });
});

describe("health duty cycle", () => {
  it("a 429 widens the throttled endpoint and only that one", () => {
    const throttled = createEndpointBudget({ allowancePerDay: 14_400, nominalIntervalMs: 0 });
    const healthy = createEndpointBudget({ allowancePerDay: 14_400, nominalIntervalMs: 0 });
    const before = effectiveIntervalMs(throttled);

    recordEndpointRateLimit(throttled, T0);

    // Duty halved, so this leg's spacing doubled: the profile sheds it.
    expect(effectiveIntervalMs(throttled)).toBe(before * 2);
    expect(effectiveIntervalMs(healthy)).toBe(before);
    // The Retry-After park is the RateLimitCooldown's job (selection); the
    // budget only decides the pace the leg resumes at.
    expect(throttled.duty).toBeLessThan(HEALTHY_DUTY);
    expect(healthy.duty).toBe(HEALTHY_DUTY);
  });

  it("punishes repeated throttling without ever silencing the leg", () => {
    const budget = createEndpointBudget({ allowancePerDay: 86_400, nominalIntervalMs: 0 });
    for (let burst = 0; burst < 20; burst += 1) {
      recordEndpointRateLimit(budget, T0);
    }
    expect(budget.duty).toBe(DUTY_FLOOR);
    expect(effectiveIntervalMs(budget)).toBeGreaterThan(0);
  });

  it("recovers the duty cycle only on successful dispatches", () => {
    const budget = createEndpointBudget({ allowancePerDay: 86_400, nominalIntervalMs: 0 });
    recordEndpointRateLimit(budget, T0);
    expect(budget.duty).toBeLessThan(HEALTHY_DUTY);
    for (let success = 0; success < 8; success += 1) recordEndpointSuccess(budget, T0 + 1);
    expect(budget.duty).toBe(HEALTHY_DUTY);
  });

  it("does not let a success that STARTED before the latest 429 forgive the park", () => {
    const budget = createEndpointBudget({ allowancePerDay: 86_400, nominalIntervalMs: 0 });
    recordEndpointRateLimit(budget, T0);
    const throttledDuty = budget.duty;
    // A sibling read that was already in flight when the leg answered 429
    // proves nothing: recovering on it shortens a spacing nobody has honoured.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      recordEndpointSuccess(budget, T0 - 1);
    }
    expect(budget.duty).toBe(throttledDuty);
    // A dispatch that began after the refusal does recover it.
    recordEndpointSuccess(budget, T0 + 1);
    expect(budget.duty).toBeGreaterThan(throttledDuty);
  });
});

describe("healthiest endpoint with budget", () => {
  const candidate = (
    key: string,
    waitMs: number,
    duty: number,
    order: number,
    feasible = true,
  ): EndpointCandidate => ({ key, feasible, waitMs, duty, order });

  it("a throttled endpoint stops being preferred until its window resets", () => {
    const throttled = createEndpointBudget({ allowancePerDay: 14_400, nominalIntervalMs: 0 });
    const healthy = createEndpointBudget({ allowancePerDay: 14_400, nominalIntervalMs: 0 });
    recordEndpointRateLimit(throttled, T0);

    // Both legs have an open gate; the throttled one loses on duty, so "first
    // configured" is not a preference.
    expect(
      pickHealthiestEndpoint([
        candidate("throttled", 0, throttled.duty, 0),
        candidate("healthy", 0, healthy.duty, 1),
      ])?.key,
    ).toBe("healthy");

    // Once the healthy leg cannot serve (parked, breaker open, out of budget),
    // the throttled leg still gets the traffic: a degraded leg is slow, not
    // dead.
    expect(
      pickHealthiestEndpoint([
        candidate("throttled", 12_000, throttled.duty, 0),
        candidate("healthy", 0, healthy.duty, 1, false),
      ])?.key,
    ).toBe("throttled");

    // And a park is a feasibility verdict, not a preference: while the
    // cooldown is running the leg is not a candidate at all.
    expect(
      pickHealthiestEndpoint([
        candidate("throttled", 0, throttled.duty, 0, false),
        candidate("healthy", 4_000, healthy.duty, 1),
      ])?.key,
    ).toBe("healthy");
  });

  it("never picks a leg that cannot serve, even when it is the least-loaded", () => {
    expect(
      pickHealthiestEndpoint([
        candidate("parked", 0, 1, 0, false),
        candidate("exhausted", 0, 1, 1, false),
      ]),
    ).toBeNull();
  });

  it("prefers the higher duty on an equal slot and rotates exact ties", () => {
    expect(pickHealthiestEndpoint([candidate("a", 0, 0.5, 0), candidate("b", 0, 1, 1)])?.key).toBe(
      "b",
    );
    expect(pickHealthiestEndpoint([candidate("a", 0, 1, 2), candidate("b", 0, 1, 1)])?.key).toBe(
      "b",
    );
  });
});

/**
 * The end-to-end invariant the brief requires: across a simulated day of
 * dispatches spread over three endpoints, traffic NEVER exceeds the sum of the
 * per-endpoint budgets, and no endpoint is charged more than its own share.
 */
describe("total traffic stays inside the sum of per-endpoint budgets", () => {
  it("holds for a three-endpoint pool over a full 24h window", () => {
    const totalPerDay = 3_000;
    const split = resolveEndpointAllowances({ totalPerDay, endpointCount: 3 });
    const endpoints = split.allowances.map((allowancePerDay) =>
      createEndpointBudget({ allowancePerDay, nominalIntervalMs: 0 }),
    );

    const served = endpoints.map(() => 0);
    const lastDispatchAt: number[] = endpoints.map(() => Number.NEGATIVE_INFINITY);
    let refused = 0;
    let nowMs = T0;

    // A demand far above the allowance: the pool must still stay inside it.
    const dayEndMs = T0 + DAY_MS;
    let steps = 0;
    while (nowMs < dayEndMs && steps < 100_000) {
      steps += 1;
      const best = pickHealthiestEndpoint(
        endpoints.map((budget, index) => ({
          key: String(index),
          feasible: endpointHasBudget(budget, nowMs),
          // The pacer's advisory gate: one spacing after this leg's last
          // dispatch, read live so a duty change applies to the next one.
          waitMs: Math.max(0, (lastDispatchAt[index] ?? 0) + effectiveIntervalMs(budget) - nowMs),
          duty: budget.duty,
          order: index,
        })),
      );
      if (best === null) {
        refused += 1;
        continue;
      }
      const index = Number(best.key);
      const budget = endpoints[index]!;
      // The transport pacer WAITS for its slot; the simulation advances the
      // clock to it instead of pretending the request left early.
      nowMs += best.waitMs;
      if (!chargeEndpointDispatch(budget, nowMs)) {
        refused += 1;
        continue;
      }
      served[index] = (served[index] ?? 0) + 1;
      // Each endpoint is paced at its OWN spacing: never two dispatches closer
      // than its effective interval (the first one is exempt).
      const previous = lastDispatchAt[index];
      if (previous !== undefined && previous > Number.NEGATIVE_INFINITY) {
        expect(nowMs - previous).toBeGreaterThanOrEqual(Math.floor(effectiveIntervalMs(budget)));
      }
      lastDispatchAt[index] = nowMs;
      recordEndpointSuccess(budget, nowMs);
    }

    const servedTotal = served.reduce((a, b) => a + b, 0);
    expect(servedTotal).toBeLessThanOrEqual(totalPerDay);
    for (let index = 0; index < endpoints.length; index += 1) {
      expect(served[index]!).toBeLessThanOrEqual(split.allowances[index]!);
    }
    // The demand exceeded the budget, so the pool DID fail closed sometimes —
    // it never spent the difference on unpaced traffic.
    expect(refused).toBeGreaterThan(0);
  });
});

describe("remaining-allowance observation (RPC_HELD_RESERVE_PCT basis)", () => {
  it("reports the unspent share of the read pool without mutating the budget", () => {
    const a = createEndpointBudget({ allowancePerDay: 100, nominalIntervalMs: 250, nowMs: T0 });
    const b = createEndpointBudget({ allowancePerDay: 300, nominalIntervalMs: 250, nowMs: T0 });
    expect(poolRemainingBudgetFraction([a, b], T0)).toBe(1);
    for (let i = 0; i < 20; i += 1) chargeEndpointDispatch(a, T0);
    // a: 80/100 left, b: 300/300 -> 380/400
    expect(poolRemainingBudgetFraction([a, b], T0)).toBeCloseTo(380 / 400, 10);
    // Reading is an observation: the charge total is untouched.
    expect(a.spent).toBe(20);
    expect(a.allowancePerDay).toBe(100);
  });

  it("treats a rolled 24h window as unspent and an unlimited leg as unbounded", () => {
    const a = createEndpointBudget({ allowancePerDay: 10, nominalIntervalMs: 250, nowMs: T0 });
    for (let i = 0; i < 10; i += 1) chargeEndpointDispatch(a, T0);
    expect(endpointRemainingAllowance(a, T0)).toBe(0);
    expect(endpointRemainingAllowance(a, T0 + DAY_MS)).toBe(10);
    // The observation must not roll the state itself (dispatch owns mutation).
    expect(a.windowStartedAtMs).toBe(T0);
    expect(a.spent).toBe(10);
    const unlimited = createEndpointBudget({
      allowancePerDay: null,
      nominalIntervalMs: 250,
      nowMs: T0,
    });
    expect(poolRemainingBudgetFraction([a, unlimited], T0)).toBeNull();
  });

  it("a pool with no positive allowance has no reserve share to report", () => {
    const zero = createEndpointBudget({ allowancePerDay: 0, nominalIntervalMs: 250, nowMs: T0 });
    expect(poolRemainingBudgetFraction([zero], T0)).toBeNull();
    expect(poolRemainingBudgetFraction([], T0)).toBeNull();
  });
});

describe("degraded-RPC window is visible to the audit", () => {
  it("marks a cycle whose reads ran with a refuser or a spent leg, and resets", () => {
    recordRpc429Hit();
    recordRpcFailover();
    recordRpcBudgetExhausted();
    const degraded = takeRpcDegradation();
    expect(degraded).toEqual({ rpc429s: 1, failovers: 1, budgetExhausted: 1, degraded: true });
    // A clean cycle afterwards is not tarred with the previous one.
    expect(takeRpcDegradation()).toEqual({
      rpc429s: 0,
      failovers: 0,
      budgetExhausted: 0,
      degraded: false,
    });
  });

  it("persists the counters in the heartbeat and still parses legacy rows", () => {
    const current = parseCycleHealth(
      serializeCycleHealth({
        timestamp: T0,
        budgetSkipped: 0,
        rpc429s: 3,
        rpcFailovers: 2,
        rpcBudgetExhausted: 1,
      }),
    );
    expect(current?.rpcFailovers).toBe(2);
    expect(current?.rpcBudgetExhausted).toBe(1);

    // A heartbeat written before these fields existed must keep parsing.
    const legacy = parseCycleHealth(
      JSON.stringify({ timestamp: T0, budgetSkipped: 4, rpc429s: 1 }),
    );
    expect(legacy?.rpc429s).toBe(1);
    expect(legacy?.rpcFailovers).toBeUndefined();
  });
});
