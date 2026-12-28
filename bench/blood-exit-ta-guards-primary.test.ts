/**
 * Phase 4 batch 27 — exit-ta-guards Blood-primary wiring.
 *
 * Every non-`ta_enter_blocked` subkernel dispatches through the shared primary
 * batch path regardless of `PRISM_BLOOD_KERNEL_WORKER` / `SHADOW`, with no
 * production TypeScript twin. These tests pin the quantization edges and the
 * per-gate failure policies (TA/dust fail safe, loss-magnitude fail closed,
 * capital EXIT precedence fail open toward approval).
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
  evaluateCapitalExitKernel,
  evaluateDustExitKernel,
  evaluateEconomicExitMaturityKernel,
  evaluateLossMagnitudeKernel,
  evaluateTaExhaustionGateKernel,
  evaluateTaExhaustionVoteKernel,
  evaluateTaMaturityFloorKernel,
  projectTaExhaustionNetPnlKernel,
} from "../engine/blood-exit-ta-guard-kernels.js";
import { BloodKernelWorker, BloodKernelWorkerError } from "../engine/blood-kernels-worker.js";
import { maybeTaExhaustionExitKernel } from "../engine/cycle/ta-profit-floor-kernels.js";
import {
  resolveTaExhaustionPolicy,
  TA_EXHAUSTION_DEFAULT_POLICY,
} from "../engine/ta-exhaustion.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-exit-ta-guards-bin"),
};

// 39 flat closes + one uptick: RSI(2) = 100, %B = 1.59, above BB-upper and
// first MACD green (same trigger series as bench/ta-exhaustion.test.ts).
const TRIGGER_CLOSES: readonly number[] = [...Array<number>(39).fill(90), 90.9];
const FLAT_CLOSES: readonly number[] = [...Array<number>(40).fill(90)];

class ScriptedWorker extends BloodKernelWorker {
  constructor() {
    super({ binary: null });
  }

  override request(): Promise<string> {
    return Promise.reject(new BloodKernelWorkerError("worker_crashed", "exit-ta-guards", "exited"));
  }
}

describe("exit-ta-guards Blood primary dispatch", () => {
  it("evaluates the TA vote through the kernels with flags off", async () => {
    const vote = await evaluateTaExhaustionVoteKernel(
      { closes: TRIGGER_CLOSES, ageMs: 3_600_000, policy: TA_EXHAUSTION_DEFAULT_POLICY },
      { env: FLAGS_OFF_ENV },
    );
    expect(vote).not.toBeNull();
    expect(vote?.confluent).toBe(true);
    expect(vote?.holdOk).toBe(true);

    const flat = await evaluateTaExhaustionVoteKernel(
      { closes: FLAT_CLOSES, ageMs: 3_600_000, policy: TA_EXHAUSTION_DEFAULT_POLICY },
      { env: FLAGS_OFF_ENV },
    );
    expect(flat).toBeNull();

    const immature = await evaluateTaExhaustionVoteKernel(
      {
        closes: TRIGGER_CLOSES,
        ageMs: 500,
        policy: { ...TA_EXHAUSTION_DEFAULT_POLICY, minHoldMs: 1_000 },
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(immature).toBeNull();
  });

  it("projects the TA net P&L through the accounting kernels", async () => {
    const input = {
      depositedUsd: 100,
      currentValueUsd: 110,
      cumulativeFeesClaimedUsd: 1,
      cumulativeRewardsClaimedUsd: 0,
      pendingFeesUsd: 0,
      pendingRewardsUsd: 0,
      rebalanceCostsUsd: 0,
      markKnown: true,
      entryOverheadKnown: true,
      transferFeeKnown: true,
      ageMs: 3_600_000,
      paperTrading: true,
      closeCostsUsd: 2,
    };
    const known = await projectTaExhaustionNetPnlKernel(input, { env: FLAGS_OFF_ENV });
    expect(known.known).toBe(true);
    expect(known.netPnlUsd).toBeCloseTo(9, 6);

    const unknownMark = await projectTaExhaustionNetPnlKernel(
      { ...input, markKnown: false },
      { env: FLAGS_OFF_ENV },
    );
    expect(unknownMark.known).toBe(false);
    expect(Number.isNaN(unknownMark.netPnlUsd)).toBe(true);
  });

  it("evaluates the profit-only P&L gate and label through the kernels", async () => {
    const profit = await evaluateTaExhaustionGateKernel(
      {
        known: true,
        netPnlUsd: 5,
        effectiveMinNetUsd: 1,
        enabled: true,
        holdOk: true,
        confluent: true,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(profit).toEqual({ passes: true, label: 2 });

    const loss = await evaluateTaExhaustionGateKernel(
      {
        known: true,
        netPnlUsd: -1,
        effectiveMinNetUsd: 0,
        enabled: true,
        holdOk: true,
        confluent: true,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(loss).toEqual({ passes: false, label: 1 });

    const unknown = await evaluateTaExhaustionGateKernel(
      {
        known: false,
        netPnlUsd: 5,
        effectiveMinNetUsd: 0,
        enabled: true,
        holdOk: true,
        confluent: true,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(unknown).toEqual({ passes: false, label: 0 });
  });

  it("evaluates the TA maturity floor and generic economic maturity", async () => {
    const disabled = await evaluateTaMaturityFloorKernel(
      {
        enabled: false,
        ageMs: 3_600_000,
        accruedFeesUsd: 1,
        roundTripCostUsd: 3,
        fallbackMs: 43_200_000,
        staticMinHoldMs: 7_200_000,
      },
      { env: FLAGS_OFF_ENV },
    );
    expect(disabled).toEqual({ available: true, minHoldMs: 7_200_000 });

    const uncovered = await evaluateTaMaturityFloorKernel(
      {
        enabled: true,
        ageMs: 3_600_000,
        accruedFeesUsd: 1,
        roundTripCostUsd: 3,
        fallbackMs: 43_200_000,
        staticMinHoldMs: 7_200_000,
      },
      { env: FLAGS_OFF_ENV },
    );
    // accrued < round trip → the static fallback governs: max(static, fallback).
    expect(uncovered).toEqual({ available: true, minHoldMs: 43_200_000 });

    const coveredStaticWins = await evaluateTaMaturityFloorKernel(
      {
        enabled: true,
        ageMs: 3_600_000,
        accruedFeesUsd: 4,
        roundTripCostUsd: 3,
        fallbackMs: 43_200_000,
        staticMinHoldMs: 7_200_000,
      },
      { env: FLAGS_OFF_ENV },
    );
    // covered → max(static 2h, dynamic 45min) = static.
    expect(coveredStaticWins).toEqual({ available: true, minHoldMs: 7_200_000 });

    const economic = await evaluateEconomicExitMaturityKernel(
      { ageMs: 3_600_000, accruedFeesUsd: 4, roundTripCostUsd: 3, fallbackMs: 43_200_000 },
      { env: FLAGS_OFF_ENV },
    );
    expect(economic).toEqual({ available: true, maturityMs: 2_700_000 });

    const economicFallback = await evaluateEconomicExitMaturityKernel(
      { ageMs: 3_600_000, accruedFeesUsd: 0, roundTripCostUsd: 3, fallbackMs: 43_200_000 },
      { env: FLAGS_OFF_ENV },
    );
    expect(economicFallback).toEqual({ available: true, maturityMs: 43_200_000 });
  });

  it("evaluates the loss-magnitude floor at the exact boundary", async () => {
    const base = {
      depositedUsd: 100,
      cumulativeFeesClaimedUsd: 0,
      cumulativeRewardsClaimedUsd: 0,
      maxLossPct: 0.35,
    };
    expect(
      await evaluateLossMagnitudeKernel({ ...base, currentValueUsd: 65 }, { env: FLAGS_OFF_ENV }),
    ).toBe(true);
    expect(
      await evaluateLossMagnitudeKernel(
        { ...base, currentValueUsd: 65.01 },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(false);
    expect(
      await evaluateLossMagnitudeKernel(
        { ...base, currentValueUsd: 64, maxLossPct: 0 },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(false);
  });

  it("evaluates the strict dust threshold", async () => {
    expect(await evaluateDustExitKernel(5, 4.99, { env: FLAGS_OFF_ENV })).toBe(true);
    expect(await evaluateDustExitKernel(5, 5, { env: FLAGS_OFF_ENV })).toBe(false);
    expect(await evaluateDustExitKernel(undefined, 1, { env: FLAGS_OFF_ENV })).toBe(false);
  });

  it("evaluates capital EXIT precedence independent of confidence", async () => {
    expect(
      await evaluateCapitalExitKernel({ danger: true, confidencePct: 10 }, { env: FLAGS_OFF_ENV }),
    ).toBe(true);
    expect(
      await evaluateCapitalExitKernel({ danger: false, confidencePct: 99 }, { env: FLAGS_OFF_ENV }),
    ).toBe(false);
  });

  it("drives the live TA-exhaustion exit decision through the primary kernels", async () => {
    const decision = await Effect.runPromise(
      maybeTaExhaustionExitKernel(
        {
          poolAddress: "TaPool111111111111111111111111111111111111",
          positionId: "paper-ta-pos",
          closes: TRIGGER_CLOSES,
          ageMs: 3_600_000,
          netPnlUsd: 5,
          depositedUsd: 100,
          policy: resolveTaExhaustionPolicy({ minNetPct: 0.01 }),
        },
        { env: FLAGS_OFF_ENV },
      ),
    );
    expect(decision?.action).toBe("EXIT");
    expect(decision?.reasoning).toContain("profit-exhaustion");
    expect(decision?.reasoning).toContain("projected +$5.00");

    const belowFloor = await Effect.runPromise(
      maybeTaExhaustionExitKernel(
        {
          poolAddress: "TaPool111111111111111111111111111111111111",
          positionId: "paper-ta-pos",
          closes: TRIGGER_CLOSES,
          ageMs: 3_600_000,
          netPnlUsd: 0.5,
          depositedUsd: 100,
          policy: resolveTaExhaustionPolicy({ minNetPct: 0.01 }),
        },
        { env: FLAGS_OFF_ENV },
      ),
    );
    expect(belowFloor).toBeNull();
  });
});

describe("exit-ta-guards Blood failure policies", () => {
  it("fails SAFE for TA gates, dust and unknown-input loss cap when the binary is missing", async () => {
    const deps = { env: MISSING_BIN_ENV };
    expect(
      await evaluateTaExhaustionVoteKernel(
        { closes: TRIGGER_CLOSES, ageMs: 3_600_000, policy: TA_EXHAUSTION_DEFAULT_POLICY },
        deps,
      ),
    ).toBeNull();
    const projection = await projectTaExhaustionNetPnlKernel(
      {
        depositedUsd: 100,
        currentValueUsd: 110,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        markKnown: true,
        entryOverheadKnown: true,
        transferFeeKnown: true,
        ageMs: 3_600_000,
        paperTrading: true,
        closeCostsUsd: 2,
      },
      deps,
    );
    expect(projection.known).toBe(false);
    expect(Number.isNaN(projection.netPnlUsd)).toBe(true);
    expect(
      await evaluateTaExhaustionGateKernel(
        {
          known: true,
          netPnlUsd: 5,
          effectiveMinNetUsd: 0,
          enabled: true,
          holdOk: true,
          confluent: true,
        },
        deps,
      ),
    ).toEqual({ passes: false, label: 0 });
    expect(
      await evaluateTaMaturityFloorKernel(
        {
          enabled: true,
          ageMs: 3_600_000,
          accruedFeesUsd: 1,
          roundTripCostUsd: 3,
          fallbackMs: 43_200_000,
          staticMinHoldMs: 7_200_000,
        },
        deps,
      ),
    ).toEqual({ available: false, minHoldMs: 0 });
    expect(await evaluateDustExitKernel(5, 4, deps)).toBe(false);
    const decision = await Effect.runPromise(
      maybeTaExhaustionExitKernel(
        {
          poolAddress: "TaPool111111111111111111111111111111111111",
          positionId: "paper-ta-pos",
          closes: TRIGGER_CLOSES,
          ageMs: 3_600_000,
          netPnlUsd: 5,
          depositedUsd: 100,
        },
        deps,
      ),
    );
    expect(decision).toBeNull();
  });

  it("fails CLOSED for the loss-magnitude floor and OPEN for capital EXIT on kernel failure", async () => {
    const worker = new ScriptedWorker();
    expect(
      await evaluateLossMagnitudeKernel(
        {
          depositedUsd: 100,
          currentValueUsd: 80,
          cumulativeFeesClaimedUsd: 0,
          cumulativeRewardsClaimedUsd: 0,
          maxLossPct: 0.35,
        },
        { worker, env: {} },
      ),
    ).toBe(true);
    expect(
      await evaluateCapitalExitKernel({ danger: true, confidencePct: 50 }, { worker, env: {} }),
    ).toBe(true);
    expect(
      await evaluateCapitalExitKernel({ danger: false, confidencePct: 50 }, { worker, env: {} }),
    ).toBe(false);
  });
});
