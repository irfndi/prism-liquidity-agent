import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import type { PoolMetrics } from "../engine/types.js";
import { evaluateReplayPool, type ReplayPosition } from "../ops/backtest/replay/evaluate-pool.js";
import { bloodReplayDecideGuards } from "../ops/backtest/replay/decide-guards-blood.js";
import { ReplayKernelSession } from "../ops/backtest/replay/kernel-batch.js";
import {
  exitLadderWinnerFrozen,
  holdBiasInRangeNonUnderwaterFrozen,
  ilDominanceFiresFrozen,
  lossCapBreachedFrozen,
  nextTrailingBreachCountFrozen,
  preCandidateRejectCodeFrozen,
  trailingConfirmFiresFrozen,
  yieldRegressionDecisionFrozen,
} from "../scripts/blood/oracle-decide-guards.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-replay-kernel-bin"),
};

const metrics: PoolMetrics = {
  // SAFETY: minimal PoolState projection consumed by the metrics view.
  pool: { address: "pool-a", tvlUsd: 200_000, binStep: 10 } as PoolMetrics["pool"],
  // SAFETY: the replay metrics view never touches the bin array here.
  binArray: {} as PoolMetrics["binArray"],
  tvlVelocity: 0,
  feeIlRatio: 3,
  feeIlModel: feeIlModelForRatio(3),
  volumeAuthenticity: 0.9,
  binUtilization: 0.8,
  provenance: "datapi",
  binUtilizationKnown: true,
  farmAprPct: null,
};

const heldPosition: ReplayPosition = {
  positionPubKey: "pos-1",
  poolAddress: "pool-a",
  lowerBinId: 95,
  upperBinId: 105,
  depositedUsd: 1_000,
  currentValueUsd: 800,
  highestValueUsd: 1_000,
  outOfRange: true,
  hodlValueUsd: 1_500,
  cumulativeFeesClaimedUsd: 0,
};

const replayInput = {
  poolAddress: "pool-a",
  activeBinId: 100,
  metrics,
  position: heldPosition,
  openPositions: [heldPosition],
  portfolioValueUsd: 10_000,
  recentPnlUsd: 0,
  trailingStopPct: 0.1,
  proposedSizeUsd: 1_000,
  ilProtectionEnabled: true,
  ilDominanceExitFactor: 2,
  ilDominanceMinUsd: 5,
  risk: {
    confidenceThreshold: 0.65,
    maxRebalanceRangeBins: 50,
    stopLossPct: 0.15,
    maxPerPoolAllocationPct: 0.4,
    maxPositionsPerPool: 2,
  },
} as const;

class RecordingFailingWorker extends BloodKernelWorker {
  readonly batchSizes: number[] = [];

  constructor() {
    super({ binary: null });
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.batchSizes.push(items.length);
    return Promise.resolve(
      items.map((item) => ({
        family: item.family,
        ok: false as const,
        error: { code: "timeout", message: "simulated kernel outage" },
      })),
    );
  }
}

describe("batched Blood replay seam", () => {
  it("collects every kernel request of one tick and dispatches them in one batch", async () => {
    const worker = new RecordingFailingWorker();
    const session = new ReplayKernelSession({ worker });
    await evaluateReplayPool(replayInput, session);
    expect(worker.batchSizes.length).toBeGreaterThanOrEqual(1);
    // hold_bias + il_dominance + yield_regression + trailing breach/confirm +
    // exit_ladder + pre_candidate all come from the single tick's pass.
    expect(worker.batchSizes[0]).toBeGreaterThanOrEqual(4);
    expect(session.requestCount).toBe(worker.batchSizes.reduce((sum, n) => sum + n, 0));
  });

  it("reuses resolved kernel inputs across ticks without another worker round trip", async () => {
    const worker = new RecordingFailingWorker();
    const session = new ReplayKernelSession({ worker });
    await evaluateReplayPool(replayInput, session);
    const batchesAfterFirst = worker.batchSizes.length;
    await evaluateReplayPool(replayInput, session);
    expect(worker.batchSizes.length).toBe(batchesAfterFirst);
  });

  it("matches the frozen oracle verdicts row for row", async () => {
    const holdBias = {
      enabled: true,
      outOfRange: false,
      known: true,
      currentMicro: 900_000_000n,
      depositedMicro: 1_000_000_000n,
    };
    const yieldInput = {
      mature: true,
      isLaunch: false,
      datapi: true,
      currentAprBps: 18_300,
      entryAprBps: 50_000,
      regressionPpm: 500_000,
      holdBias,
    };
    const lossCap = {
      valid: true,
      depositedMicro: 1_000_000_000n,
      currentMicro: 650_000_000n,
      feesMicro: 0n,
      rewardsMicro: 0n,
      floorBps: 3_500,
    };
    const il = {
      enabled: true,
      outOfRange: true,
      known: true,
      hodlMicro: 1_000_000_000n,
      currentMicro: 850_000_000n,
      feesMicro: 50_000_000n,
      factorPpm: 2_000_000,
      minMicro: 5_000_000n,
    };
    const flags = {
      lossCap: false,
      ta: false,
      ilDominance: false,
      yieldRegression: true,
      feeDecay: false,
      feeIl: false,
      volumeAuth: false,
      trailing: false,
    };
    const session = new ReplayKernelSession();
    const verdicts = await session.run((resolver) => {
      const guards = bloodReplayDecideGuards(resolver);
      return {
        holdBias: guards.holdBiasSuppressed(holdBias),
        yieldRegression: guards.yieldRegression(yieldInput),
        breachNext: guards.nextTrailingBreachCount(false, true, 1),
        confirm: guards.trailingConfirmFires(false, true, 2, 2),
        lossCap: guards.lossCapBreached(lossCap),
        ilDominance: guards.ilDominanceFires(il),
        exitLadder: guards.exitLadderWinner(flags),
        preCandidate: guards.preCandidateRejectCode(false, true, false),
      };
    });
    expect(verdicts.holdBias).toBe(holdBiasInRangeNonUnderwaterFrozen(holdBias));
    expect(verdicts.yieldRegression).toEqual(yieldRegressionDecisionFrozen(yieldInput));
    expect(verdicts.breachNext).toBe(nextTrailingBreachCountFrozen(false, true, 1));
    expect(verdicts.confirm).toBe(trailingConfirmFiresFrozen(false, true, 2, 2));
    expect(verdicts.lossCap).toBe(lossCapBreachedFrozen(lossCap));
    expect(verdicts.ilDominance).toBe(ilDominanceFiresFrozen(il));
    expect(verdicts.exitLadder).toEqual(exitLadderWinnerFrozen(flags));
    expect(verdicts.preCandidate).toBe(preCandidateRejectCodeFrozen(false, true, false));
  });

  it("applies the documented fail-safe verdicts when no Blood worker resolves", async () => {
    const session = new ReplayKernelSession({ env: MISSING_BIN_ENV });
    const verdicts = await session.run((resolver) => {
      const guards = bloodReplayDecideGuards(resolver);
      return {
        holdBias: guards.holdBiasSuppressed({
          enabled: true,
          outOfRange: false,
          known: true,
          currentMicro: 1_000n,
          depositedMicro: 1_000n,
        }),
        yieldRegression: guards.yieldRegression({
          mature: true,
          isLaunch: false,
          datapi: true,
          currentAprBps: 1,
          entryAprBps: 100,
          regressionPpm: 500_000,
          holdBias: {
            enabled: true,
            outOfRange: false,
            known: true,
            currentMicro: 1_000_000n,
            depositedMicro: 1_000_000n,
          },
        }),
        breachNext: guards.nextTrailingBreachCount(false, true, 2),
        confirm: guards.trailingConfirmFires(false, true, 5, 2),
        lossCap: guards.lossCapBreached({
          valid: true,
          depositedMicro: 1_000n,
          currentMicro: 100n,
          feesMicro: 0n,
          rewardsMicro: 0n,
          floorBps: 3_500,
        }),
        ilDominance: guards.ilDominanceFires({
          enabled: true,
          outOfRange: true,
          known: true,
          hodlMicro: 1_000n,
          currentMicro: 500n,
          feesMicro: 0n,
          factorPpm: 1,
          minMicro: 1n,
        }),
        exitLadder: guards.exitLadderWinner({
          lossCap: false,
          ta: false,
          ilDominance: false,
          yieldRegression: false,
          feeDecay: false,
          feeIl: false,
          volumeAuth: false,
          trailing: false,
        }),
        preCandidate: guards.preCandidateRejectCode(false, false, false),
      };
    });
    expect(verdicts.holdBias).toBe(true);
    expect(verdicts.yieldRegression).toEqual({ fires: false, suppressedByHoldBias: false });
    expect(verdicts.breachNext).toBe(2);
    expect(verdicts.confirm).toBe(false);
    expect(verdicts.lossCap).toBe(true);
    expect(verdicts.ilDominance).toBe(false);
    expect(verdicts.exitLadder).toEqual({ code: 0, confidencePpm: 0 });
    expect(verdicts.preCandidate).toBe(1);
  });
});
