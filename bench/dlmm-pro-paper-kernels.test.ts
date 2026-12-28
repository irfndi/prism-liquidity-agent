// Blood-primary wiring for DLMM Pro paper admission + max-hold predicates.
// The fake worker proves the kernel verdict drives the lane (including a
// verdict that contradicts the local TS projection) and the failing worker
// proves the documented TS fallback preserves #1193 fail-closed behavior.
// oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- fake worker payloads are JSON documents.
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  BloodKernelWorker,
  type BloodKernelBatchItem,
  type BloodKernelBatchOutcome,
} from "../engine/blood-kernels-worker.js";
import {
  evaluateDlmmProPaperLaneWithKernelsEffect,
  projectDlmmProCandidateKernel,
} from "../engine/dlmm-pro-paper-service.js";
import type { DlmmProPaperPositionRecord } from "../engine/types.js";
import {
  DLMM_PRO_NOW,
  dlmmProConfig,
  dlmmProObservation,
} from "../scripts/blood/clmm-paper-dlmm-pro-vectors.js";

const docSchema = z.object({
  dlmm_pro_candidates: z.array(z.object({ name: z.string() })).default([]),
  dlmm_pro_max_holds: z.array(z.object({ name: z.string() })).default([]),
});

class VerdictWorker extends BloodKernelWorker {
  readonly batches: Array<ReadonlyArray<BloodKernelBatchItem>> = [];
  private readonly admission: boolean;
  private readonly maxHold: boolean;

  constructor(admission: boolean, maxHold: boolean) {
    super({ binary: null });
    this.admission = admission;
    this.maxHold = maxHold;
  }

  override requestBatch(
    items: readonly BloodKernelBatchItem[],
  ): Promise<BloodKernelBatchOutcome[]> {
    this.batches.push(items);
    return Promise.resolve(
      items.map((item): BloodKernelBatchOutcome => {
        const doc = docSchema.parse(item.args);
        const candidate = doc.dlmm_pro_candidates[0];
        if (candidate !== undefined) {
          return {
            family: item.family,
            ok: true,
            result: JSON.stringify([
              {
                family: "dlmm_pro_candidates",
                name: candidate.name,
                verdict: this.admission,
              },
            ]),
          };
        }
        const maxHold = doc.dlmm_pro_max_holds[0];
        if (maxHold !== undefined) {
          return {
            family: item.family,
            ok: true,
            result: JSON.stringify([
              { family: "dlmm_pro_max_hold", name: maxHold.name, verdict: this.maxHold },
            ]),
          };
        }
        return {
          family: item.family,
          ok: false,
          error: { code: "unknown_family", message: "unexpected empty document" },
        };
      }),
    );
  }
}

class FailingWorker extends BloodKernelWorker {
  constructor() {
    super({ binary: null });
  }
  override requestBatch(): Promise<BloodKernelBatchOutcome[]> {
    return Promise.reject(new Error("simulated worker failure"));
  }
}

function position(overrides: Partial<DlmmProPaperPositionRecord> = {}): DlmmProPaperPositionRecord {
  return {
    positionId: "dlmm-pro-paper-kernel-1",
    poolAddress: "DlmmProParityPool111111111111111111111111",
    venue: "meteora-dlmm-pro",
    pairName: "BONK/USDC",
    tokenXMint: "paper-mint-x",
    tokenXSymbol: "BONK",
    tokenXDecimals: 6,
    tokenYMint: "paper-mint-y",
    tokenYSymbol: "USDC",
    tokenYDecimals: 6,
    entryPriceNative: 100,
    entryQuotePriceUsd: 1,
    entryTick: 0,
    lowerTick: -1_628,
    upperTick: 1_400,
    tickSpacing: 4,
    lowerPrice: 85,
    upperPrice: 115,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesUsd: 0,
    entryFeeAprPct: 73,
    entryTvlUsd: 500_000,
    entryFeeRatePpm: 10_000,
    entryPoolAgeHours: 96,
    openedAt: DLMM_PRO_NOW - 60_000,
    lastAccruedAt: DLMM_PRO_NOW - 60_000,
    closedAt: null,
    closeReason: null,
    realizedPnlUsd: null,
    ...overrides,
  };
}

function runWithKernels(
  input: Parameters<typeof evaluateDlmmProPaperLaneWithKernelsEffect>[0],
  deps: Parameters<typeof evaluateDlmmProPaperLaneWithKernelsEffect>[1] = {},
) {
  return Effect.runPromise(evaluateDlmmProPaperLaneWithKernelsEffect(input, deps));
}

describe("DLMM Pro paper Blood-primary predicates", () => {
  it("uses the Blood admission verdict ahead of the local TS predicate", async () => {
    const worker = new VerdictWorker(true, false);
    const changes = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig(),
        positions: [],
        observations: [dlmmProObservation({ tvlUsd: null })],
        makePositionId: (pool) => `kernel-${pool}`,
      },
      { worker },
    );
    expect(changes.openedPositions).toHaveLength(1);
    expect(worker.batches[0]?.[0]?.family).toBe("clmm-paper");
  });

  it("uses the Blood max-hold verdict ahead of the local timebox comparison", async () => {
    const worker = new VerdictWorker(false, true);
    const changes = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig(),
        positions: [position()],
        observations: [],
      },
      { worker },
    );
    expect(changes.closed).toHaveLength(1);
    expect(changes.closed[0]?.reason).toBe("timebox");
  });

  it("falls back to the local TS predicates when the worker is unavailable", async () => {
    const healthy = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig(),
        positions: [],
        observations: [dlmmProObservation()],
      },
      { worker: new FailingWorker() },
    );
    expect(healthy.openedPositions).toHaveLength(1);

    const unknownFloor = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig({ minVolume30mUsd: 20_000 }),
        positions: [],
        observations: [dlmmProObservation({ volume30mUsd: null })],
      },
      { worker: new FailingWorker() },
    );
    expect(unknownFloor.openedPositions).toEqual([]);

    const lane = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig(),
        positions: [position({ openedAt: DLMM_PRO_NOW - 13 * 3_600_000 })],
        observations: [],
      },
      { worker: new FailingWorker() },
    );
    expect(lane.closed[0]?.reason).toBe("timebox");
  });

  it("preserves exact float boundary comparisons over the kernel projection", async () => {
    const worker = new VerdictWorker(true, true);
    const belowVolumeFloor = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig({ minVolume30mUsd: 20_000 }),
        positions: [],
        observations: [dlmmProObservation({ volume30mUsd: 19_999.999 })],
      },
      { worker },
    );
    expect(belowVolumeFloor.openedPositions).toEqual([]);

    const shortOfMaxHold = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig({ maxHoldMs: 1_800_000.36 }),
        positions: [position({ openedAt: DLMM_PRO_NOW - 1_800_000 })],
        observations: [],
      },
      { worker },
    );
    expect(shortOfMaxHold.closed).toEqual([]);
  });

  it("uses the last duplicate observation for both admission and position creation", async () => {
    const healthy = dlmmProObservation();
    const inactive = dlmmProObservation({ isActive: false });
    const rejectedLast = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig(),
        positions: [],
        observations: [healthy, inactive],
      },
      { worker: new FailingWorker() },
    );
    expect(rejectedLast.openedPositions).toEqual([]);
    const healthyLast = await runWithKernels(
      {
        now: DLMM_PRO_NOW,
        config: dlmmProConfig(),
        positions: [],
        observations: [inactive, healthy],
      },
      { worker: new FailingWorker() },
    );
    expect(healthyLast.openedPositions).toHaveLength(1);
  });

  it("projects unknown optional fields to __known=false so armed floors fail closed", () => {
    const projection = projectDlmmProCandidateKernel(
      dlmmProObservation({ volume30mUsd: null, feeTvlRatio30mPct: null, baseFeePct: null }),
      dlmmProConfig({
        minVolume30mUsd: 20_000,
        minFeeTvl30mPct: 10,
        minBaseFeePct: 2,
      }),
      DLMM_PRO_NOW,
    );
    expect(projection.volume30m_known).toBe(false);
    expect(projection.fee_tvl30m_known).toBe(false);
    expect(projection.base_fee_known).toBe(false);
    expect(projection.min_volume30m_cents).toBe(2_000_000);
    expect(projection.min_fee_tvl30m_ppm).toBe(100_000);
    expect(projection.min_base_fee_ppm).toBe(20_000);
  });
});
