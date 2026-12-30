import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  opsRiskGuardsKernel,
  resolveDyadicSaleProbeKernel,
  rollingPnlHaltKernel,
  rwaMarketHoursKernel,
  settlementRetryStateKernel,
  volumeAuthFeeBandForPoolKernel,
} from "../engine/blood-ops-market-guards-kernels.js";
import { resolveNormalBelowSpotBidAskPlanKernel } from "../engine/blood-normal-bidask-kernels.js";
import { replayResolveNormalBelowSpotBidAskPlan } from "../scripts/blood/oracle-replay-normal-bidask.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-ops-market-guards-bin"),
};

const FEE_POOL = {
  tvlUsd: 1_000_000,
  volume24hUsd: 10_000,
  fees24hUsd: 500,
  baseFeeRate: 0.02,
  dynamicFeePct: 1.69,
  statsSource: "datapi",
};

describe("normal-bidask Blood primary", () => {
  it("dispatches with both flags off and matches the frozen plan", async () => {
    const input = {
      activeBinId: 5_000,
      binStep: 100,
      halfWidthBins: 34,
      dipOffsetPct: 0.08,
      maxBins: 70,
      minBandBins: 60,
      isMajor: false,
      enabled: true,
    };
    const plan = await resolveNormalBelowSpotBidAskPlanKernel(input, { env: FLAGS_OFF_ENV });
    expect(plan).toEqual(replayResolveNormalBelowSpotBidAskPlan(input));
    expect(plan?.bandBins).toBe(60);
  });

  it("fails safe to centered planning when disabled, invalid or unavailable", async () => {
    const base = {
      activeBinId: 5_000,
      binStep: 100,
      halfWidthBins: 20,
      dipOffsetPct: 0.03,
      maxBins: 70,
      minBandBins: 60,
      isMajor: false,
      enabled: true,
    };
    expect(await resolveNormalBelowSpotBidAskPlanKernel({ ...base, enabled: false })).toBeNull();
    expect(await resolveNormalBelowSpotBidAskPlanKernel({ ...base, isMajor: true })).toBeNull();
    expect(
      await resolveNormalBelowSpotBidAskPlanKernel({ ...base, activeBinId: 5_000.5 }),
    ).toBeNull();
    expect(await resolveNormalBelowSpotBidAskPlanKernel(base, { env: MISSING_BIN_ENV })).toBeNull();
  });
});

describe("ops-market-guards Blood primary", () => {
  it("dispatches risk, halt, RWA, fee-rate, probe and retry kernels with flags off", async () => {
    expect(
      await opsRiskGuardsKernel(
        { isEnter: true, halted: true, poolPresent: true, openInPool: 2, maxPerPool: 2 },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ haltBlocks: true, poolCapBlocks: true });
    expect(
      await opsRiskGuardsKernel(
        { isEnter: true, halted: false, poolPresent: true, openInPool: 1, maxPerPool: 2 },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ haltBlocks: false, poolCapBlocks: false });

    expect(
      await rollingPnlHaltKernel({ sum: -1.2, threshold: -1, scale: 100 }, { env: FLAGS_OFF_ENV }),
    ).toBe(true);
    expect(
      await rollingPnlHaltKernel({ sum: -1, threshold: -1, scale: 100 }, { env: FLAGS_OFF_ENV }),
    ).toBe(false);
    expect(
      await rollingPnlHaltKernel({ sum: null, threshold: -1, scale: 100 }, { env: FLAGS_OFF_ENV }),
    ).toBe(false);

    expect(
      await rwaMarketHoursKernel(
        { enabled: true, isRwa: true, marketOpen: false, hasOpenPosition: true },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ blockEnter: true, recommendExit: true });
    expect(
      await rwaMarketHoursKernel(
        { enabled: true, isRwa: true, marketOpen: true, hasOpenPosition: true },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ blockEnter: false, recommendExit: false });

    // SAFETY: the kernel projection reads only these pool scalars.
    expect(await volumeAuthFeeBandForPoolKernel(FEE_POOL as never, { env: FLAGS_OFF_ENV })).toEqual(
      {
        ceilingBps: 469,
        outlier: true,
      },
    );
    // SAFETY: the kernel projection reads only these pool scalars.
    const plainPool = {
      tvlUsd: 1_000_000,
      volume24hUsd: 10_000,
      fees24hUsd: 100,
      baseFeeRate: null,
      dynamicFeePct: null,
      statsSource: "datapi",
    };
    expect(
      // SAFETY: the kernel projection reads only the pool scalars on plainPool.
      await volumeAuthFeeBandForPoolKernel(plainPool as never, { env: FLAGS_OFF_ENV }),
    ).toEqual({
      ceilingBps: 200,
      outlier: false,
    });

    expect(
      await resolveDyadicSaleProbeKernel(
        [
          { chunk: 500, outcome: 0 },
          { chunk: 250, outcome: 1 },
          { chunk: 125, outcome: 2 },
        ],
        null,
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(125);
    expect(
      await resolveDyadicSaleProbeKernel([{ chunk: 250, outcome: 1 }], null, {
        env: FLAGS_OFF_ENV,
      }),
    ).toBe(250);

    expect(
      await settlementRetryStateKernel(
        { preparedNoSig: false, transient: true, expired: false },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(1);
    expect(
      await settlementRetryStateKernel(
        { preparedNoSig: true, transient: true, expired: false },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(2);
    expect(
      await settlementRetryStateKernel(
        { preparedNoSig: false, transient: true, expired: true },
        { env: FLAGS_OFF_ENV },
      ),
    ).toBe(0);
  });

  it("returns null (caller failure policy) when the kernel is unavailable", async () => {
    expect(
      await opsRiskGuardsKernel(
        { isEnter: true, halted: true, poolPresent: true, openInPool: 2, maxPerPool: 2 },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();
    expect(
      await rollingPnlHaltKernel(
        { sum: -1.2, threshold: -1, scale: 100 },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();
    expect(
      await rwaMarketHoursKernel(
        { enabled: true, isRwa: true, marketOpen: false, hasOpenPosition: true },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();
    expect(
      // SAFETY: the kernel projection reads only the pool scalars on FEE_POOL.
      await volumeAuthFeeBandForPoolKernel(FEE_POOL as never, { env: MISSING_BIN_ENV }),
    ).toBeNull();
    expect(
      await resolveDyadicSaleProbeKernel([{ chunk: 250, outcome: 2 }], null, {
        env: MISSING_BIN_ENV,
      }),
    ).toBeNull();
    expect(
      await settlementRetryStateKernel(
        { preparedNoSig: false, transient: true, expired: false },
        { env: MISSING_BIN_ENV },
      ),
    ).toBeNull();
  });
});
