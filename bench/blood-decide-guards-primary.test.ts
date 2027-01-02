import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  buildQuantizedPositionFacts,
  type QuantizedPoolContext,
} from "../engine/cycle/quantized-pool-context.js";
import { evaluateFeeIlExit, evaluateYieldRegressionExit } from "../engine/cycle/decide-pool.js";
import {
  evaluateHoldBiasSuppressionKernel,
  evaluateYieldRegressionDecisionKernel,
  hotWindowExitCodeKernel,
  nextTrailingBreachCountKernel,
  trailingConfirmFiresKernel,
} from "../engine/cycle/decide-guards-kernels.js";
import {
  holdBiasInRangeNonUnderwaterFrozen,
  hotWindowExitCodeFrozen,
  trailingConfirmFiresFrozen,
} from "../scripts/blood/oracle-decide-guards.js";
import { evaluateLiveTrailingStopExit } from "../engine/cycle/capital-exit-kernels.js";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import type { JsonValue, PoolMetrics, PoolState } from "../engine/types.js";
import { makeBinArray, makePool } from "./helpers.js";

const POOL = "PoolDecideGuards11111111111111111111111111111";
const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-decide-guards-bin"),
};

function scenarioPool(overrides: Partial<PoolState> = {}): PoolState {
  return makePool({
    address: POOL,
    tvlUsd: 200_000,
    volume24hUsd: 120_000,
    fees24hUsd: 1_200,
    statsSource: "datapi",
    ...overrides,
  });
}

function metricsFixture(pool: PoolState): PoolMetrics {
  return {
    pool,
    binArray: makeBinArray(pool.activeBinId),
    tvlVelocity: 0,
    feeIlRatio: 3,
    volumeAuthenticity: 0.9,
    volumeAuthenticityMilli: 900,
    binUtilization: 0.8,
    binUtilizationActive: 32,
    binUtilizationTotal: 40,
    provenance: "datapi",
    binUtilizationKnown: true,
    farmAprPct: null,
    netDriftBins: 0,
  };
}

function yieldContext(input: {
  readonly currentAprPct: number;
  readonly entryAprPct: number;
  readonly currentValueUsd: number;
  readonly statsSource?: PoolState["statsSource"];
  readonly positionMode?: "normal" | "launch";
  readonly holdBiasEnabled?: boolean;
  readonly outOfRange?: boolean;
  readonly ageMs?: number;
}): QuantizedPoolContext {
  const pool = scenarioPool({ statsSource: input.statsSource ?? "datapi" });
  return buildQuantizedPoolContext({
    pool: buildQuantizedPoolFacts({
      poolAddress: POOL,
      pool,
      metrics: metricsFixture(pool),
      feeAprPct: input.currentAprPct,
    }),
    position: buildQuantizedPositionFacts({
      positionId: "pos-1",
      positionMode: input.positionMode ?? "normal",
      depositedUsd: 1_000,
      currentValueUsd: input.currentValueUsd,
      cumulativeFeesClaimedUsd: 100,
      ageMs: input.ageMs ?? 2 * 86_400_000,
      entryAprPct: input.entryAprPct,
      outOfRange: input.outOfRange ?? false,
    }),
    policy: buildQuantizedDecisionPolicy({
      ilProtectionEnabled: true,
      holdBiasEnabled: input.holdBiasEnabled ?? true,
      yieldRegressionPct: 0.5,
      yieldMature: true,
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: 2,
    }),
  });
}

function trailingContext(trailingBreachCount: number): QuantizedPoolContext {
  const pool = scenarioPool();
  return buildQuantizedPoolContext({
    pool: buildQuantizedPoolFacts({
      poolAddress: POOL,
      pool,
      metrics: metricsFixture(pool),
      feeAprPct: 300,
    }),
    position: buildQuantizedPositionFacts({
      positionId: "pos-trail",
      depositedUsd: 1_000,
      currentValueUsd: 800,
      highestValueUsd: 1_000,
      ageMs: 1_000,
      trailingBreachCount,
    }),
    policy: buildQuantizedDecisionPolicy({
      trailingStopPct: 0.1,
      trailingStopConfirmCycles: 2,
    }),
  });
}

class ConfirmFailingTrailingWorker extends BloodKernelWorker {
  constructor() {
    super({ binary: null });
  }

  override request(family: string, args: JsonValue): Promise<string> {
    if (family === "decide-guards") {
      const text = JSON.stringify(args);
      if (text.includes("trailing_breach_next")) {
        return Promise.resolve(
          JSON.stringify([{ family: "trailing_breach_next", name: "trailing-breach", next: 2 }]),
        );
      }
      return Promise.reject(new Error("simulated confirm timeout"));
    }
    return Promise.reject(new Error("unexpected family"));
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(
      items.map((item) =>
        item.family === "capital"
          ? {
              family: "capital",
              ok: true as const,
              result: JSON.stringify([
                {
                  name: "trailing-drawdown",
                  stop_fires: false,
                  trailing_fires: true,
                },
              ]),
            }
          : {
              family: item.family,
              ok: false as const,
              error: { code: "timeout", message: "simulated" },
            },
      ),
    );
  }
}

class CounterFailingTrailingWorker extends BloodKernelWorker {
  private readonly trailingFires: boolean;

  constructor(trailingFires: boolean) {
    super({ binary: null });
    this.trailingFires = trailingFires;
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    return Promise.resolve(
      items.map((item) =>
        item.family === "capital"
          ? {
              family: "capital",
              ok: true as const,
              result: JSON.stringify([
                {
                  name: "trailing-drawdown",
                  stop_fires: false,
                  trailing_fires: this.trailingFires,
                },
              ]),
            }
          : {
              family: item.family,
              ok: false as const,
              error: { code: "timeout", message: "simulated" },
            },
      ),
    );
  }

  override request(): Promise<string> {
    return Promise.reject(new Error("simulated counter timeout"));
  }
}

describe("decide-guards Blood primary", () => {
  it("dispatches the yield-regression decision through Blood", async () => {
    const firing = await evaluateYieldRegressionDecisionKernel(
      yieldContext({
        currentAprPct: 183,
        entryAprPct: 500,
        currentValueUsd: 900,
        holdBiasEnabled: false,
      }),
    );
    expect(firing).toEqual({ fires: true, suppressedByHoldBias: false });

    const suppressed = await evaluateYieldRegressionDecisionKernel(
      yieldContext({
        currentAprPct: 183,
        entryAprPct: 500,
        currentValueUsd: 1_000,
        holdBiasEnabled: true,
      }),
    );
    expect(suppressed).toEqual({ fires: false, suppressedByHoldBias: true });

    const nonDatapi = await evaluateYieldRegressionDecisionKernel(
      yieldContext({
        currentAprPct: 183,
        entryAprPct: 500,
        currentValueUsd: 900,
        statsSource: "geckoterminal",
        holdBiasEnabled: false,
      }),
    );
    expect(nonDatapi.fires).toBe(false);

    const launch = await evaluateYieldRegressionDecisionKernel(
      yieldContext({
        currentAprPct: 183,
        entryAprPct: 500,
        currentValueUsd: 900,
        positionMode: "launch",
        holdBiasEnabled: false,
      }),
    );
    expect(launch.fires).toBe(false);
  });

  it("renders the shared yield-regression gate from the kernel decision", () => {
    const context = yieldContext({
      currentAprPct: 183,
      entryAprPct: 500,
      currentValueUsd: 900,
      holdBiasEnabled: false,
    });
    const fires = evaluateYieldRegressionExit(context, {
      fires: true,
      suppressedByHoldBias: false,
    });
    expect(fires.fires).toBe(true);
    expect(fires.reasoning).toContain("[yield-regression] APR 183% < 50% of entry 500%");
    const suppressed = evaluateYieldRegressionExit(context, {
      fires: false,
      suppressedByHoldBias: true,
    });
    expect(suppressed.fires).toBe(false);
    expect(suppressed.suppressedByHoldBias).toBe(true);
  });

  it("dispatches the trailing breach counter transition through Blood", async () => {
    expect(
      await nextTrailingBreachCountKernel({ isLaunch: false, breached: true, previous: 0 }),
    ).toBe(1);
    expect(
      await nextTrailingBreachCountKernel({ isLaunch: false, breached: true, previous: 2 }),
    ).toBe(3);
    expect(
      await nextTrailingBreachCountKernel({ isLaunch: false, breached: false, previous: 2 }),
    ).toBe(0);
    expect(
      await nextTrailingBreachCountKernel({ isLaunch: true, breached: true, previous: 4 }),
    ).toBe(4);
  });

  it("applies the fail-safe worker-absent policy", async () => {
    const context = yieldContext({
      currentAprPct: 183,
      entryAprPct: 500,
      currentValueUsd: 900,
      holdBiasEnabled: false,
    });
    expect(await evaluateYieldRegressionDecisionKernel(context, { env: MISSING_BIN_ENV })).toEqual({
      fires: false,
      suppressedByHoldBias: false,
    });
    expect(
      await nextTrailingBreachCountKernel(
        { isLaunch: false, breached: true, previous: 1 },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();
  });

  it("resets the trailing counter on a known recovery even when the counter kernel fails", async () => {
    const context = trailingContext(1);
    const recovery = await Effect.runPromise(
      evaluateLiveTrailingStopExit(context, POOL, {
        worker: new CounterFailingTrailingWorker(false),
      }),
    );
    expect(recovery.fires).toBe(false);
    expect(recovery.breachCount).toBe(0);

    const stillBreached = await Effect.runPromise(
      evaluateLiveTrailingStopExit(context, POOL, {
        worker: new CounterFailingTrailingWorker(true),
      }),
    );
    expect(stillBreached.fires).toBe(false);
    expect(stillBreached.breachCount).toBe(1);
  });

  it("matches the frozen hold-bias oracle and drives the live fee-il EXIT gate", async () => {
    const cases = [
      { enabled: true, outOfRange: false, currentValueUsd: 900, expected: true },
      { enabled: true, outOfRange: false, currentValueUsd: 899, expected: false },
      { enabled: false, outOfRange: false, currentValueUsd: 1_000, expected: false },
      { enabled: true, outOfRange: true, currentValueUsd: 1_000, expected: false },
    ] as const;
    for (const c of cases) {
      const context = yieldContext({
        currentAprPct: 183,
        entryAprPct: 500,
        currentValueUsd: c.currentValueUsd,
        holdBiasEnabled: c.enabled,
        outOfRange: c.outOfRange,
      });
      const expected = holdBiasInRangeNonUnderwaterFrozen({
        enabled: c.enabled,
        outOfRange: c.outOfRange,
        known: true,
        currentMicro: BigInt(Math.round(c.currentValueUsd * 1_000_000)),
        depositedMicro: 1_000_000_000n,
      });
      expect(expected).toBe(c.expected);
      expect(await evaluateHoldBiasSuppressionKernel(context)).toBe(expected);
    }
    const baseContext = yieldContext({
      currentAprPct: 183,
      entryAprPct: 500,
      currentValueUsd: 900,
      holdBiasEnabled: true,
    });
    expect(await evaluateHoldBiasSuppressionKernel(baseContext, { env: MISSING_BIN_ENV })).toBe(
      true,
    );

    const suppressed = evaluateFeeIlExit(baseContext, {
      fires: true,
      holdBiasSuppressed: true,
    });
    expect(suppressed.fires).toBe(false);
    expect(suppressed.suppressedByHoldBias).toBe(true);
    expect(evaluateFeeIlExit(baseContext, { fires: true, holdBiasSuppressed: false }).fires).toBe(
      true,
    );
    expect(evaluateFeeIlExit(baseContext, { fires: false, holdBiasSuppressed: false }).fires).toBe(
      false,
    );
  });

  it("names a numeric-grid domain rejection instead of a below-floor ratio", () => {
    const context = yieldContext({
      currentAprPct: 183,
      entryAprPct: 500,
      currentValueUsd: 900,
      holdBiasEnabled: false,
    });
    // The fixture ratio is 3.00 (well ABOVE the 0.5 floor), so a protective
    // off-grid fire must not be described as "ratio below 0.5".
    const domain = evaluateFeeIlExit(context, {
      fires: true,
      holdBiasSuppressed: false,
      domainRejected: true,
    });
    expect(domain.fires).toBe(true);
    expect(domain.reasoning).toContain("numeric-grid domain rejection");
    expect(domain.reasoning).toContain("protective EXIT");
    expect(domain.reasoning).not.toContain("below 0.5");
    const measured = evaluateFeeIlExit(context, {
      fires: true,
      holdBiasSuppressed: false,
      domainRejected: false,
    });
    expect(measured.reasoning).toContain("Fee/IL ratio 3.00 below 0.5");
  });

  it("matches the frozen trailing confirm oracle and fails safe on the live call site", async () => {
    const cases = [
      { isLaunch: false, breached: true, breachCount: 2, requiredCycles: 2, expected: true },
      { isLaunch: false, breached: true, breachCount: 1, requiredCycles: 2, expected: false },
      { isLaunch: false, breached: false, breachCount: 2, requiredCycles: 2, expected: false },
      { isLaunch: true, breached: true, breachCount: 3, requiredCycles: 2, expected: false },
    ] as const;
    for (const c of cases) {
      expect(
        await trailingConfirmFiresKernel({
          isLaunch: c.isLaunch,
          breached: c.breached,
          breachCount: c.breachCount,
          requiredCycles: c.requiredCycles,
        }),
      ).toBe(trailingConfirmFiresFrozen(c.isLaunch, c.breached, c.breachCount, c.requiredCycles));
    }
    expect(
      await trailingConfirmFiresKernel(
        { isLaunch: false, breached: true, breachCount: 2, requiredCycles: 2 },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();

    const confirmed = await Effect.runPromise(
      evaluateLiveTrailingStopExit(trailingContext(1), POOL),
    );
    expect(confirmed.fires).toBe(true);
    expect(confirmed.breachCount).toBe(2);

    const confirmUnavailable = await Effect.runPromise(
      evaluateLiveTrailingStopExit(trailingContext(1), POOL, {
        worker: new ConfirmFailingTrailingWorker(),
      }),
    );
    expect(confirmUnavailable.fires).toBe(false);
    expect(confirmUnavailable.breachCount).toBe(2);
  });

  it("matches the frozen hot-window exit code oracle and fails safe when unavailable", async () => {
    const cases = [
      {
        modeHot: false,
        halted: true,
        outOfRange: true,
        ageKnown: true,
        ageMs: 9,
        holdMaxKnown: true,
        holdMaxMs: 1,
      },
      {
        modeHot: true,
        halted: true,
        outOfRange: true,
        ageKnown: true,
        ageMs: 9,
        holdMaxKnown: true,
        holdMaxMs: 1,
      },
      {
        modeHot: true,
        halted: false,
        outOfRange: true,
        ageKnown: true,
        ageMs: 9,
        holdMaxKnown: true,
        holdMaxMs: 1,
      },
      {
        modeHot: true,
        halted: false,
        outOfRange: false,
        ageKnown: false,
        ageMs: 0,
        holdMaxKnown: true,
        holdMaxMs: 1,
      },
      {
        modeHot: true,
        halted: false,
        outOfRange: false,
        ageKnown: true,
        ageMs: 5,
        holdMaxKnown: true,
        holdMaxMs: 5,
      },
      {
        modeHot: true,
        halted: false,
        outOfRange: false,
        ageKnown: true,
        ageMs: 4,
        holdMaxKnown: true,
        holdMaxMs: 5,
      },
    ] as const;
    for (const c of cases) {
      const expected = hotWindowExitCodeFrozen(c);
      expect(await hotWindowExitCodeKernel(c)).toBe(expected);
    }
    expect(await hotWindowExitCodeKernel(cases[1], { env: MISSING_BIN_ENV })).toBeNull();
  });
});
