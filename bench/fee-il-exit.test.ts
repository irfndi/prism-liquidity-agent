/**
 * The fee/IL EXIT floor is ONE rule: the Blood `fee-il` kernel family (primary
 * on live paths; frozen `scripts/blood/oracle-replay-fee-il.ts` copy for the synchronous
 * replay core), and every lane that can fire it must agree with it.
 *
 * Background (architecture review, item 1): the floor used to be written three
 * times — `ops/backtest/replay/evaluate-pool.ts` (replay),
 * `engine/cycle/live-exit-evaluation.ts` (live) and
 * `engine/launch-position.ts` (launch lifecycle) — and the launch copy silently
 * dropped the `binUtilizationKnown` veto the other two carry. With the bin
 * reserves unknown the IL concentration multiplier falls back to its 1×
 * minimum, which inflates the ratio, so a "fired" fee/IL exit there reads a
 * number the engine itself calls untrustworthy.
 *
 * This file pins three things:
 *  1. the shared predicate's truth table (including the floor exclusivity the
 *     Lean kernel `fee_exit_fires` states),
 *  2. that the replay and launch lanes return exactly the predicate's verdict
 *     across the same grid — no lane may keep a private copy,
 *  3. a source scan that fails if a fee/IL floor comparison reappears outside
 *     `engine/fee-il-exit.ts` (with a negative control, like
 *     `bench/effect-promise-boundary.test.ts`).
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { evaluateReplayPool, type ReplayPosition } from "../ops/backtest/replay/evaluate-pool.js";
import {
  FEE_IL_EXIT_FLOOR,
  feeIlExactExitFires,
  feeIlExitFires,
} from "../scripts/blood/oracle-fee-il.js";
import { launchPositionExit } from "../engine/blood-launch-exit-kernels.js";
import type { PoolMetrics } from "../engine/types.js";
import { feeIlModelForRatio } from "./fixtures/fee-il-model.js";

const NOW = 1_800_000_000_000;
const HOUR_MS = 3.6e6;

function metricsWith(
  feeIlRatio: number,
  provenance: PoolMetrics["provenance"],
  binUtilizationKnown: boolean,
): PoolMetrics {
  return {
    // SAFETY: fixture carrying only the fields the replay kernel reads.
    pool: { tvlUsd: 200_000, binStep: 10 } as PoolMetrics["pool"],
    // SAFETY: fixture carrying only the fields the replay kernel reads.
    binArray: {} as PoolMetrics["binArray"],
    tvlVelocity: 0,
    feeIlRatio,
    feeIlModel: feeIlModelForRatio(feeIlRatio),
    volumeAuthenticity: 0.9,
    binUtilization: 0.8,
    provenance,
    binUtilizationKnown,
    farmAprPct: null,
  };
}

const POSITION: ReplayPosition = {
  poolAddress: "pool-a",
  positionPubKey: "position-1",
  lowerBinId: 95,
  upperBinId: 105,
  depositedUsd: 1_000,
  currentValueUsd: 1_000,
  highestValueUsd: 1_000,
};

/** Replay lane verdict: did the replay EXIT path tag `[fee-il]`? */
async function replayFeeIlFires(input: {
  readonly feeIlRatio: number;
  readonly feesMeasured: boolean;
  readonly binUtilizationKnown: boolean;
  readonly mature: boolean;
}): Promise<boolean> {
  const result = await evaluateReplayPool({
    poolAddress: "pool-a",
    activeBinId: 100,
    metrics: metricsWith(
      input.feeIlRatio,
      input.feesMeasured ? "datapi" : "geckoterminal",
      input.binUtilizationKnown,
    ),
    position: POSITION,
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    // Above any real drawdown so the trailing stop cannot preempt fee/IL.
    trailingStopPct: 0.9,
    proposedSizeUsd: 1_000,
    risk: {
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
    },
    // Above the volume-authenticity EXIT threshold, so volume auth is silent.
    volumeAuthThreshold: 0.7,
    yieldMature: input.mature,
  });
  return result.decision.action === "EXIT" && result.decision.reasoning.includes("[fee-il]");
}

/** Launch lane verdict: did the launch lifecycle report the `fee-il` reason? */
async function launchFeeIlFires(input: {
  readonly feeIlRatio: number;
  readonly feesMeasured: boolean;
  readonly binUtilizationKnown: boolean;
}): Promise<boolean> {
  const model = feeIlModelForRatio(input.feeIlRatio);
  const feeIlExitFires = feeIlExactExitFires(model, {
    feesMeasured: input.feesMeasured,
    mature: true,
    binUtilizationKnown: input.binUtilizationKnown,
  });
  const result = await launchPositionExit({
    createdAtMs: NOW - HOUR_MS,
    now: NOW,
    timeboxHours: 6,
    volumeDecayExitPct: 0.1,
    drawdownPct: 0.25,
    currentFees1hUsd: 20,
    peakFees1hUsd: 100,
    currentValueUsd: 100,
    peakValueUsd: 100,
    feeIlExitFires,
    staleExitMinutes: 20,
    outOfRangeSinceMs: null,
    feesMeasuredFresh: input.feesMeasured,
  });
  return result.reason === "fee-il";
}

const RATIOS = [0.1, 0.49, FEE_IL_EXIT_FLOOR - 0.001, FEE_IL_EXIT_FLOOR, 0.5001, 0.9, 3] as const;
const BOOLS = [true, false] as const;

describe("feeIlExitFires — the shared rule", () => {
  it("fires iff measured AND mature AND bins known AND ratio below the floor", async () => {
    for (const feesMeasured of BOOLS) {
      for (const mature of BOOLS) {
        for (const binUtilizationKnown of BOOLS) {
          for (const feeIlRatio of RATIOS) {
            const expected =
              feesMeasured && mature && binUtilizationKnown && feeIlRatio < FEE_IL_EXIT_FLOOR;
            expect(
              feeIlExitFires({ feeIlRatio, feesMeasured, mature, binUtilizationKnown }),
              `feesMeasured=${feesMeasured} mature=${mature} binsKnown=${binUtilizationKnown} ratio=${feeIlRatio}`,
            ).toBe(expected);
          }
        }
      }
    }
  });

  it("excludes an unknown/non-finite ratio", async () => {
    for (const feeIlRatio of [null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        feeIlExitFires({
          feeIlRatio,
          feesMeasured: true,
          mature: true,
          binUtilizationKnown: true,
        }),
      ).toBe(false);
    }
  });

  it("is exclusive at the floor (the Lean kernel's ratio < floor, not <=)", async () => {
    const at = { feesMeasured: true, mature: true, binUtilizationKnown: true };
    expect(feeIlExitFires({ ...at, feeIlRatio: FEE_IL_EXIT_FLOOR })).toBe(false);
    expect(feeIlExitFires({ ...at, feeIlRatio: FEE_IL_EXIT_FLOOR - 0.001 })).toBe(true);
  });
});

/** Close-cost knobs a production profile prices: $1000 deposit → one round
 *  trip of ~$5.00 swap + $0.002 tx + the per-day harvest rate. */
const CLOSE_COSTS = { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 } as const;

async function replayFeeIlFiresWithCosts(input: {
  readonly accruedFeesUsd: number;
  readonly yieldMature?: boolean;
  readonly closeCosts?: typeof CLOSE_COSTS | undefined;
  readonly minYieldExitAgeMs?: number;
  readonly ageMs?: number;
}): Promise<boolean> {
  const result = await evaluateReplayPool({
    poolAddress: "pool-a",
    activeBinId: 100,
    metrics: metricsWith(0.1, "datapi", true),
    position: { ...POSITION, cumulativeFeesClaimedUsd: input.accruedFeesUsd },
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    trailingStopPct: 0.9,
    proposedSizeUsd: 1_000,
    risk: {
      confidenceThreshold: 0.65,
      maxRebalanceRangeBins: 50,
      stopLossPct: 0.15,
      maxPerPoolAllocationPct: 0.4,
      maxPositionsPerPool: 2,
    },
    volumeAuthThreshold: 0.7,
    ...(input.closeCosts !== undefined ? { closeCosts: input.closeCosts } : undefined),
    positionAgeMs: input.ageMs ?? HOUR_MS * 24 * 2,
    ...(input.minYieldExitAgeMs !== undefined
      ? { minYieldExitAgeMs: input.minYieldExitAgeMs }
      : undefined),
    ...(input.yieldMature !== undefined ? { yieldMature: input.yieldMature } : undefined),
  });
  return result.decision.action === "EXIT" && result.decision.reasoning.includes("[fee-il]");
}

describe("economic maturity is cost-aware on the replay side too (live parity)", () => {
  // Two days old, $1000 deployed: one round trip at the knobs above is ~$5.02,
  // so the break-even hold is $5.02 × 2d / accruedFees.
  it("holds an immature position even when the caller asserted mature", async () => {
    // $5 accrued over 2d → break-even ≈ 2.0d+, i.e. not yet covered.
    expect(
      await replayFeeIlFiresWithCosts({
        accruedFeesUsd: 5,
        yieldMature: true,
        closeCosts: CLOSE_COSTS,
        minYieldExitAgeMs: 0,
      }),
    ).toBe(false);
  });

  it("exits once accrued fees cover one round trip well inside the position's age", async () => {
    expect(
      await replayFeeIlFiresWithCosts({
        accruedFeesUsd: 100,
        yieldMature: false,
        closeCosts: CLOSE_COSTS,
        minYieldExitAgeMs: 0,
      }),
    ).toBe(true);
  });

  it("treats a non-finite maturity setting as the 12 h default, not as zero", async () => {
    // A programmatic `runBacktestFromTicks` caller can hand over NaN/Infinity.
    // `resolveExitMaturityMs` sanitizes a non-finite fallback to zero, which
    // would make a fee-free position mature at once; the kernel normalizes to
    // the live default instead (mirrors `validatedNumber`).
    // One hour old, no fees: below the 12 h default, so not mature.
    for (const minYieldExitAgeMs of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        await replayFeeIlFiresWithCosts({
          accruedFeesUsd: 0,
          closeCosts: CLOSE_COSTS,
          minYieldExitAgeMs,
          ageMs: HOUR_MS,
        }),
        `minYieldExitAgeMs=${minYieldExitAgeMs}`,
      ).toBe(false);
    }
    // Past the default: mature, so the same position exits.
    expect(
      await replayFeeIlFiresWithCosts({
        accruedFeesUsd: 0,
        closeCosts: CLOSE_COSTS,
        minYieldExitAgeMs: Number.NaN,
        ageMs: HOUR_MS * 24 * 2,
      }),
    ).toBe(true);
  });

  it("keeps the caller's verdict when no close-cost model is supplied", async () => {
    expect(await replayFeeIlFiresWithCosts({ accruedFeesUsd: 5, yieldMature: true })).toBe(true);
    expect(await replayFeeIlFiresWithCosts({ accruedFeesUsd: 5, yieldMature: false })).toBe(false);
  });
});

describe("fee/IL EXIT — the replay and launch lanes agree with the shared rule", () => {
  it("replay lane matches the predicate across the (measured × bins-known × ratio) grid", async () => {
    for (const feesMeasured of BOOLS) {
      for (const binUtilizationKnown of BOOLS) {
        for (const feeIlRatio of RATIOS) {
          const expected = feeIlExactExitFires(feeIlModelForRatio(feeIlRatio), {
            feesMeasured,
            mature: true,
            binUtilizationKnown,
          });
          expect(
            await replayFeeIlFires({ feeIlRatio, feesMeasured, binUtilizationKnown, mature: true }),
            `replay feesMeasured=${feesMeasured} binsKnown=${binUtilizationKnown} ratio=${feeIlRatio}`,
          ).toBe(expected);
        }
      }
    }
  });

  it("launch lane matches the predicate across the same grid", async () => {
    for (const feesMeasured of BOOLS) {
      for (const binUtilizationKnown of BOOLS) {
        for (const feeIlRatio of RATIOS) {
          const expected = feeIlExactExitFires(feeIlModelForRatio(feeIlRatio), {
            feesMeasured,
            mature: true,
            binUtilizationKnown,
          });
          expect(
            await launchFeeIlFires({ feeIlRatio, feesMeasured, binUtilizationKnown }),
            `launch feesMeasured=${feesMeasured} binsKnown=${binUtilizationKnown} ratio=${feeIlRatio}`,
          ).toBe(expected);
        }
      }
    }
  });

  it("replay lane additionally holds the exit until the position is mature; launch has no maturity warmup", async () => {
    const immature = { feeIlRatio: 0.1, feesMeasured: true, binUtilizationKnown: true };
    expect(await replayFeeIlFires({ ...immature, mature: false })).toBe(false);
    expect(await replayFeeIlFires({ ...immature, mature: true })).toBe(true);
    // The launch lane's downside is owned by its timebox from cycle one, so it
    // passes `mature: true` by construction (see engine/blood-launch-exit-kernels.ts).
    expect(await launchFeeIlFires(immature)).toBe(true);
  });
});

describe("fee/IL EXIT — no lane may restate the floor", () => {
  const ROOT = path.resolve(import.meta.dirname, "..");
  const OWNER = path.join("ops", "backtest", "replay", "fee-il.ts");
  /** A fee/IL floor comparison written outside the shared module. */
  const PRIVATE_FLOOR = /\bfeeIlRatio\s*<\s*(?:0?\.5\b|FEE_IL_EXIT_FLOOR\b)/;

  function sourceFiles(dir: string): string[] {
    return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(rel);
      return entry.name.endsWith(".ts") ? [rel] : [];
    });
  }

  function offenders(relPath: string): string[] {
    return readFileSync(path.join(ROOT, relPath), "utf8")
      .split("\n")
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => PRIVATE_FLOOR.test(line))
      .map(({ line, index }) => `${relPath}:${index + 1}: ${line.trim()}`);
  }

  it("flags a private floor comparison (negative control)", async () => {
    expect(PRIVATE_FLOOR.test("if (frame.feeIlRatio < 0.5) {")).toBe(true);
    expect(PRIVATE_FLOOR.test("if (isFeeIlBreached(input.feeIlRatio)) {")).toBe(false);
  });

  it("finds no fee/IL floor comparison anywhere under engine/ except the shared module", async () => {
    const found = [...sourceFiles("engine"), ...sourceFiles("cli")].flatMap(offenders);
    expect(found.filter((hit) => !hit.startsWith(`${OWNER}:`))).toEqual([]);
  });

  it("wires live lanes through the Blood primary and replay through the frozen copy", async () => {
    // Replay core keeps the frozen integer copy; live dispatch goes through
    // the Blood `fee-il` kernel with the frozen copy only as the document.
    expect(
      readFileSync(path.join(ROOT, "ops", "backtest", "replay", "decide-pool.ts"), "utf8"),
    ).toContain("kernels.feeIlExitFires(");
    expect(
      readFileSync(path.join(ROOT, "engine", "cycle", "live-exit-evaluation.ts"), "utf8"),
    ).toContain("evaluateLiveFeeIlExit(");
    expect(
      readFileSync(path.join(ROOT, "engine", "cycle", "fee-il-live-kernels.ts"), "utf8"),
    ).toContain("evaluateFeeIlExitKernel(");
    expect(
      readFileSync(path.join(ROOT, "engine", "cycle", "live-exit-evaluation.ts"), "utf8"),
    ).toContain("evaluateFeeIlExit(");
    expect(
      readFileSync(path.join(ROOT, "ops", "backtest", "replay", "evaluate-pool.ts"), "utf8"),
    ).toContain("decidePool(");
    expect(
      readFileSync(path.join(ROOT, "engine", "blood-launch-exit-kernels.ts"), "utf8"),
    ).toContain("feeIlExitFires");
  });
});
