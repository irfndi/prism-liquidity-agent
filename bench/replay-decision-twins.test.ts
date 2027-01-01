// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- the committed Blood fixture tables are read as loose JSON rows and projected onto the minimal tick/config/context inputs the replay seam consumes.
/** Replay decision twins routed through the batched Blood seam stay identical to
 *  the frozen TypeScript oracles kept under `scripts/blood/`:
 *  - `normal-bidask` band planning (replay twin deleted)
 *  - the `volume-auth` exit compare (replay twin deleted)
 *  Each assertion runs the real kernel through `ReplayKernelSession`; the
 *  committed fixture tables and the `verify:blood` parity gate pin the oracles
 *  themselves against Blood.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SOL_MINT } from "../engine/constants.js";
import { MIN_ENTRY_EMPTY_BIN_MARGIN } from "../engine/entry-range-guard.js";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "../engine/strategy-service.js";
import {
  buildQuantizedAccountFacts,
  buildQuantizedDecisionPolicy,
  buildQuantizedPoolContext,
  buildQuantizedPoolFacts,
  buildQuantizedPositionFacts,
} from "../engine/cycle/quantized-pool-context.js";
import type { PoolMetrics } from "../engine/types.js";
import type { BacktestConfig, HistoryTick } from "../ops/backtest/types.js";
import { evaluateReplayVolumeAuthExit } from "../ops/backtest/replay/decide-pool.js";
import { ReplayKernelSession } from "../ops/backtest/replay/kernel-batch.js";
import { replayNormalBidAskPlan } from "../ops/backtest/replay/normal-bidask.js";
import { bloodReplayKernels } from "../ops/backtest/replay/replay-kernels.js";
import { replayResolveNormalBelowSpotBidAskPlan } from "../scripts/blood/oracle-replay-normal-bidask.js";
import { makeBinArray, makePool } from "./helpers.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function fixtureRows<T>(name: string): readonly T[] {
  const raw = JSON.parse(readFileSync(join(REPO_ROOT, "native/blood/fixtures", name), "utf8")) as {
    readonly cases: readonly T[];
  };
  return raw.cases;
}

interface NormalBidAskRow {
  readonly name: string;
  readonly enabled: boolean;
  readonly is_major: boolean;
  readonly active_bin_id: number;
  readonly bin_step_milli: number;
  readonly dip_offset_pct_micros: number;
  readonly half_width_bins: number;
  readonly max_bins: number;
  readonly min_band_bins: number;
  readonly empty_margin_bins: number;
  readonly dip_offset_bins: number;
}

function bidaskTick(row: NormalBidAskRow): HistoryTick {
  // SAFETY: the replay planner reads only the pool token/bin geometry fields of a HistoryTick.
  return {
    pool: {
      address: "PoolBidAskReplay1111111111111111111111111111",
      tokenX: "MemeToken1111111111111111111111111111111111",
      tokenXSymbol: "MEME",
      tokenY: SOL_MINT,
      tokenYSymbol: "SOL",
      binStep: row.bin_step_milli / 1_000,
      activeBinId: row.active_bin_id,
    },
  } as unknown as HistoryTick;
}

function bidaskConfig(row: NormalBidAskRow): BacktestConfig {
  // SAFETY: the replay planner reads only the normal-bidask lane knobs of a BacktestConfig.
  return {
    normalEntryBelowSpotBidaskEnabled: row.enabled,
    normalBidaskTopOffsetPct: row.dip_offset_pct_micros / 1_000_000,
    normalBidaskMinBandBins: row.min_band_bins,
  } as unknown as BacktestConfig;
}

const bidaskRows = fixtureRows<NormalBidAskRow>("normal-bidask-cases.json").filter(
  (row) =>
    !row.is_major &&
    row.max_bins === MAX_SINGLE_POSITION_WIDTH_BINS &&
    row.empty_margin_bins === MIN_ENTRY_EMPTY_BIN_MARGIN,
);

describe("replay normal-bidask plan through the batched Blood seam", () => {
  it("matches the frozen oracle on the committed normal-bidask fixture rows", async () => {
    const session = new ReplayKernelSession();
    expect(bidaskRows.length).toBeGreaterThan(50);
    for (const row of bidaskRows) {
      const tick = bidaskTick(row);
      const cfg = bidaskConfig(row);
      const routed = await session.run((resolver) =>
        replayNormalBidAskPlan(tick, cfg, row.half_width_bins, resolver),
      );
      const oracle = replayResolveNormalBelowSpotBidAskPlan({
        activeBinId: row.active_bin_id,
        binStep: row.bin_step_milli / 1_000,
        halfWidthBins: row.half_width_bins,
        dipOffsetPct: row.dip_offset_pct_micros / 1_000_000,
        maxBins: row.max_bins,
        minBandBins: row.min_band_bins,
        isMajor: row.is_major,
        enabled: row.enabled,
      });
      if (oracle === null) {
        expect(routed, row.name).toBeNull();
      } else {
        expect(routed, row.name).toEqual({
          lowerBinId: oracle.lowerBinId,
          upperBinId: oracle.upperBinId,
          bandBins: oracle.bandBins,
          dipOffsetBins: oracle.dipOffsetBins,
        });
      }
    }
  });

  it("fails safe to the centered plan when the kernel is unavailable", async () => {
    const session = new ReplayKernelSession({
      env: { ...process.env, PRISM_BLOOD_BIN: join(REPO_ROOT, "no-such-blood-binary") },
    });
    const row = bidaskRows.find((candidate) => candidate.enabled && candidate.bin_step_milli > 0);
    expect(row).toBeDefined();
    const routed = await session.run((resolver) =>
      replayNormalBidAskPlan(bidaskTick(row!), bidaskConfig(row!), row!.half_width_bins, resolver),
    );
    expect(routed).toBeNull();
  });
});

interface VolumeAuthRow {
  readonly name: string;
  readonly measured: boolean;
  readonly auth_milli: number;
  readonly threshold: number;
  readonly floor_milli: number;
  readonly expected_fires: boolean;
}

function volumeAuthContext(
  authMilli: number,
  threshold: number,
  provenance: "datapi" | "unknown" = "datapi",
) {
  const pool = makePool({
    address: "PoolVolumeAuthReplay1111111111111111111111111",
    statsSource: "datapi",
  });
  const metrics: PoolMetrics = {
    pool,
    binArray: makeBinArray(pool.activeBinId),
    tvlVelocity: 0,
    feeIlRatio: 3,
    volumeAuthenticity: authMilli / 1_000,
    volumeAuthenticityMilli: authMilli,
    binUtilization: 0.8,
    binUtilizationKnown: true,
    provenance,
    farmAprPct: null,
    netDriftBins: 0,
    feeIlModel: feeIlModelForRatio(3),
  };
  const poolFacts = buildQuantizedPoolFacts({
    poolAddress: pool.address,
    pool: metrics.pool,
    metrics,
    netDriftBins: 0,
    activeBinId: pool.activeBinId,
  });
  const position = buildQuantizedPositionFacts({
    positionId: "replay-volume-auth",
    positionPubKey: "replay-volume-auth",
    positionMode: "normal",
    lowerBinId: pool.activeBinId - 10,
    upperBinId: pool.activeBinId + 10,
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    highestValueUsd: 1_000,
  });
  const policy = buildQuantizedDecisionPolicy({
    volumeAuthThreshold: threshold,
    holdBiasEnabled: false,
  });
  const account = buildQuantizedAccountFacts(
    {
      portfolioValueUsd: 10_000,
      proposedSizeUsd: 500,
      openPositions: [],
      activeBinId: pool.activeBinId,
    },
    pool.address,
  );
  return buildQuantizedPoolContext({ pool: poolFacts, position, account, policy });
}

describe("replay volume-auth exit through the batched Blood seam", () => {
  it("matches the integer milli floor oracle on the committed volume-auth fixture rows", async () => {
    const session = new ReplayKernelSession();
    const rows = fixtureRows<VolumeAuthRow>("volume-auth-cases.json").filter(
      (row) => row.measured && row.auth_milli >= 0 && row.auth_milli <= 1_000,
    );
    expect(rows.length).toBeGreaterThan(50);
    for (const row of rows) {
      const context = volumeAuthContext(row.auth_milli, row.threshold);
      const floorMilli = context.policy.volumeAuthThresholdMilli;
      expect(floorMilli, row.name).toBe(row.floor_milli);
      const verdict = await session.run((resolver) =>
        evaluateReplayVolumeAuthExit(context, bloodReplayKernels(resolver)),
      );
      expect(verdict.fires, row.name).toBe(row.expected_fires);
      expect(verdict.fires, row.name).toBe(row.auth_milli < row.floor_milli);
    }
  });

  it("fires nothing when the volume print is unmeasured", async () => {
    const session = new ReplayKernelSession();
    const context = volumeAuthContext(0, 0.9, "unknown");
    expect(context.pool.known.volumeMeasured).toBe(false);
    const verdict = await session.run((resolver) =>
      evaluateReplayVolumeAuthExit(context, bloodReplayKernels(resolver)),
    );
    expect(verdict.fires).toBe(false);
  });
});

interface TaExhaustedRow {
  readonly name: string;
  readonly rsi_overbought: boolean;
  readonly above_bb_upper: boolean;
  readonly macd_first_green: boolean;
  readonly expected_fires: boolean;
}

function taExhaustedRows(): readonly TaExhaustedRow[] {
  const raw = JSON.parse(
    readFileSync(join(REPO_ROOT, "native/blood/fixtures/exit-ta-guard-cases.json"), "utf8"),
  ) as { readonly ta_exhausted: readonly TaExhaustedRow[] };
  return raw.ta_exhausted;
}

describe("replay ta_exhausted confluence through the batched Blood seam", () => {
  it("matches the committed exit-ta-guards fixture rows", async () => {
    const session = new ReplayKernelSession();
    const rows = taExhaustedRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      const fires = await session.run((resolver) =>
        bloodReplayKernels(resolver).taExhaustedFires({
          rsiOverbought: row.rsi_overbought,
          aboveBbUpper: row.above_bb_upper,
          macdFirstGreen: row.macd_first_green,
        }),
      );
      expect(fires, row.name).toBe(row.expected_fires);
    }
  });
});
