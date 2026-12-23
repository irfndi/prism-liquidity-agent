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
  createEndpointBudget,
  effectiveIntervalMs,
  endpointHasBudget,
  pickHealthiestEndpoint,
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

  it("is unlimited (but still paced) when no profile budget is declared", () => {
    const split = resolveEndpointAllowances({ totalPerDay: 0, endpointCount: 2 });
    expect(split.allowances).toEqual([0, 0]);
    const budget = createEndpointBudget({ allowancePerDay: 0, nominalIntervalMs: 250 });
    expect(effectiveIntervalMs(budget)).toBe(250);
    expect(endpointHasBudget(budget, T0)).toBe(true);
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

    recordEndpointRateLimit(throttled);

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
      recordEndpointRateLimit(budget);
    }
    expect(budget.duty).toBe(DUTY_FLOOR);
    expect(effectiveIntervalMs(budget)).toBeGreaterThan(0);
  });

  it("recovers the duty cycle only on successful dispatches", () => {
    const budget = createEndpointBudget({ allowancePerDay: 86_400, nominalIntervalMs: 0 });
    recordEndpointRateLimit(budget);
    expect(budget.duty).toBeLessThan(HEALTHY_DUTY);
    for (let success = 0; success < 8; success += 1) recordEndpointSuccess(budget);
    expect(budget.duty).toBe(HEALTHY_DUTY);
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
    recordEndpointRateLimit(throttled);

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
      recordEndpointSuccess(budget);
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
