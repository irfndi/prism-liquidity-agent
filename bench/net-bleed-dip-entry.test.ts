/**
 * Model 1 `[net-bleed]` regression suite.
 *
 * Live deployment evidence (`ETCHY/SOL`): an unfilled above-range dip bid
 * (`active=-198 > upper=-206`, `entryX=0, entryY=$48.30`) was killed at 26.2m
 * by a clamped `0.00%/day < 1%/day` comparison — proving a 15-minute grace
 * alone is not sufficient. The complete gate requires:
 *   - runner candidacy + 15m-capped minimum age (still honoring shorter
 *     configured maturity, including 0 in tests);
 *   - the active bin strictly inside [lower, upper] (above/below never fire);
 *   - genuine realized in-range observation (never the empirical fallback,
 *     and never null/zero time-in-range);
 *   - known inputs and strictly negative unfloored signed net daily carry
 *     (unknown/clamped-zero/positive carry stays quiet; RUNNER_NET_FLOOR_PCT
 *     only gates ENTER/rotation).
 */
import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { positionRangeStatsMetadataKey } from "../engine/range-stats.js";
import { AuditService, DbService } from "../engine/services.js";
import { computePositionSignedNetDailyPct } from "../engine/cycle/program-policy.js";
import { isNetBleedCandidate, netBleedFires } from "../engine/cycle/launch-helpers.js";
import { frozenIsNetBleedInRange as isNetBleedInRange } from "../scripts/blood/oracle-runner-guards.js";
import type { AppConfig } from "../engine/config-service.js";
import {
  asOwner,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "DipEntryNetBleedPool11111111111111111111111";
const POSITION_ID = "dip-entry-runner-pos";
const MINUTE = 60_000;

interface NetBleedCycleOpts {
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly positionAgeMs: number;
  readonly trackedRangeMs: number;
  readonly inRangeMs?: number;
  readonly lastObservedAtMs?: number;
  readonly fees24hUsd?: number;
  readonly tvlUsd?: number;
  readonly depositedUsd?: number;
  readonly currentValueUsd?: number;
  readonly entryAmountXUsd?: number;
  readonly entryAmountYUsd?: number;
  readonly configOverrides?: Partial<AppConfig>;
}

async function runNetBleedCycle(opts: NetBleedCycleOpts): Promise<ReadonlyArray<DecisionRow>> {
  const now = Date.now();
  const fees24hUsd = opts.fees24hUsd ?? 300;
  const tvlUsd = opts.tvlUsd ?? 100_000;
  const depositedUsd = opts.depositedUsd ?? 1_000;
  const currentValueUsd = opts.currentValueUsd ?? depositedUsd;
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        activeBinId: opts.activeBinId,
        tvlUsd,
        fees24hUsd,
        volume24hUsd: 30_000,
      }),
    }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd,
            fees24hUsd,
            volume24hUsd: 30_000,
          }),
        ),
    },
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: true,
      scanIntervalMs: MINUTE,
      marketScanRunnerEnabled: true,
      launchRunnerModeEnabled: true,
      runnerSwapCostPct: 0.005,
      feeCaptureConversionCostPct: 0.05,
      feeCaptureHarvestCostUsd: 0.01,
      runnerNetFloorPct: 1,
      ...opts.configOverrides,
    },
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    const position = makePosition({
      poolAddress: POOL,
      positionId: POSITION_ID,
      positionMode: "launch",
      launchRunner: true,
      launchRunnerSteps: 0,
      launchRunnerAnchorPrice: 150,
      depositedUsd,
      currentValueUsd,
      highestValueUsd: null,
      entryPriceUsd: 150,
      entryAmountXUsd: opts.entryAmountXUsd ?? 500,
      entryAmountYUsd: opts.entryAmountYUsd ?? 500,
      timestamp: now - opts.positionAgeMs,
    });
    position.lowerBinId = opts.lowerBinId;
    position.upperBinId = opts.upperBinId;
    position.activeBinId = opts.activeBinId;
    yield* db.savePosition(position);
    yield* db.setMetadata(
      positionRangeStatsMetadataKey(POSITION_ID),
      JSON.stringify({
        inRangeMs: opts.inRangeMs ?? 0,
        trackedRangeMs: opts.trackedRangeMs,
        lastObservedAtMs: opts.lastObservedAtMs ?? now - MINUTE,
      }),
    );
    yield* runProgramCycle(program, { fallbackMs: 4_000, requireCycleComplete: true });
    const audit = yield* AuditService;
    return asOwner<ReadonlyArray<DecisionRow>>(yield* audit.getRecentDecisions(100));
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

function netBleedExits(decisions: ReadonlyArray<DecisionRow>): ReadonlyArray<DecisionRow> {
  return decisions.filter(
    (d) => d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[net-bleed]"),
  );
}

describe("[net-bleed] Model 1 gate (E2E)", () => {
  it.each([2, 15, 26.2])(
    "never kills an above-range unfilled dip bid at %sm (ETCHY/SOL negative bin ids)",
    async (ageMin) => {
      const decisions = await runNetBleedCycle({
        activeBinId: -198,
        lowerBinId: -216,
        upperBinId: -206,
        positionAgeMs: ageMin * MINUTE,
        trackedRangeMs: Math.max(30 * MINUTE, ageMin * MINUTE + MINUTE),
        inRangeMs: 0,
        depositedUsd: 48.3,
        currentValueUsd: 48.3,
        entryAmountXUsd: 0,
        entryAmountYUsd: 48.3,
        configOverrides: { feeCaptureHarvestCostUsd: 200, minYieldExitAgeMs: 0 },
      });
      expect(
        netBleedExits(decisions),
        `above-range ETCHY/SOL at ${ageMin}m must never net-bleed-exit: ${stringifySafe(decisions)}`,
      ).toEqual([]);
      if (ageMin === 2) {
        expect(
          decisions.some((d) => d.poolAddress === POOL && d.action === "HOLD"),
          `expected a non-exiting decision for the fresh dip bid: ${stringifySafe(decisions)}`,
        ).toBe(true);
      }
    },
    20_000,
  );

  it("holds a freshly opened 2-minute below-spot runner instead of any economic exit", async () => {
    const decisions = await runNetBleedCycle({
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 4990,
      positionAgeMs: 2 * MINUTE,
      trackedRangeMs: MINUTE,
      inRangeMs: 0,
    });
    const forPosition = decisions.filter((d) => d.poolAddress === POOL);
    expect(netBleedExits(decisions)).toEqual([]);
    expect(
      forPosition.some((d) => d.action === "HOLD"),
      `expected a HOLD decision for the fresh runner: ${stringifySafe(forPosition)}`,
    ).toBe(true);
    expect(
      forPosition.some((d) => d.action === "EXIT"),
      `fresh dip-entry must not exit on any economic gate: ${stringifySafe(forPosition)}`,
    ).toBe(false);
  }, 20_000);

  it("never fires [net-bleed] on a below-range position (active < lower)", async () => {
    const decisions = await runNetBleedCycle({
      activeBinId: 5000,
      lowerBinId: 5010,
      upperBinId: 5030,
      positionAgeMs: 26 * MINUTE,
      trackedRangeMs: 30 * MINUTE,
      inRangeMs: 0,
      configOverrides: { feeCaptureHarvestCostUsd: 200 },
    });
    expect(
      netBleedExits(decisions),
      `below-range directional risk must never net-bleed-exit: ${stringifySafe(decisions)}`,
    ).toEqual([]);
  }, 20_000);

  it("never fires [net-bleed] without a realized observation window (returns null, no empirical fallback)", async () => {
    const decisions = await runNetBleedCycle({
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      positionAgeMs: 16 * MINUTE,
      trackedRangeMs: MINUTE,
      inRangeMs: MINUTE,
      lastObservedAtMs: Date.now() - 1_000,
      configOverrides: { feeCaptureHarvestCostUsd: 200 },
    });
    expect(
      netBleedExits(decisions),
      `unobserved <15m window must not fall back to empirical time-in-range: ${stringifySafe(decisions)}`,
    ).toEqual([]);
  }, 20_000);

  it("never fires [net-bleed] at 0% realized time-in-range even when mature and in range", async () => {
    const future = Date.now() + 60_000;
    const decisions = await runNetBleedCycle({
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      positionAgeMs: 16 * MINUTE,
      trackedRangeMs: 16 * MINUTE,
      inRangeMs: 0,
      lastObservedAtMs: future,
      configOverrides: { feeCaptureHarvestCostUsd: 200 },
    });
    expect(
      netBleedExits(decisions),
      `0% realized time-in-range must not fire [net-bleed]: ${stringifySafe(decisions)}`,
    ).toEqual([]);
  }, 20_000);

  it("fires [net-bleed] on an in-range observed runner with genuine negative signed carry", async () => {
    const decisions = await runNetBleedCycle({
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      positionAgeMs: 16 * MINUTE,
      trackedRangeMs: 16 * MINUTE,
      inRangeMs: 16 * MINUTE,
      configOverrides: { feeCaptureHarvestCostUsd: 200 },
    });
    const exits = netBleedExits(decisions);
    expect(
      exits,
      `in-range observed negative-carry runner should net-bleed-exit: ${stringifySafe(decisions)}`,
    ).toHaveLength(1);
    expect(exits[0]!.reasoning).toContain(
      "[net-bleed] runner net -18.57%/day < 0%/day (in-range 100%) after churn/IL/swap/conversion cost — exiting to stop the bleed",
    );
  }, 20_000);

  it("does not fire [net-bleed] when 0 <= signed net < 1%/day floor (floor is ENTER/rotation only)", async () => {
    const decisions = await runNetBleedCycle({
      activeBinId: 5000,
      lowerBinId: 4980,
      upperBinId: 5020,
      positionAgeMs: 16 * MINUTE,
      trackedRangeMs: 16 * MINUTE,
      inRangeMs: 16 * MINUTE,
      // Capped-concentration share 0.05 on $300/day = $15 gross/day (after
      // conversion $14.25); $10 harvest leaves ~0.43%/day — positive but
      // below the 1%/day ENTER/rotation floor.
      configOverrides: { feeCaptureHarvestCostUsd: 10, runnerNetFloorPct: 1 },
    });
    expect(
      netBleedExits(decisions),
      `positive carry below the ENTER floor must not net-bleed-exit: ${stringifySafe(decisions)}`,
    ).toEqual([]);
  }, 20_000);
});

describe("[net-bleed] Model 1 properties (fast-check)", () => {
  const finitePositive = fc.double({
    min: 1e-6,
    max: 1_000_000,
    noNaN: true,
    noDefaultInfinity: true,
  });
  const finiteNonNegative = fc.double({
    min: 0,
    max: 1_000_000,
    noNaN: true,
    noDefaultInfinity: true,
  });

  it("above-range and below-range positions never fire for any finite fees/TVL/size/vol/costs/age", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: -1000, max: 1000 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 200 }),
        finiteNonNegative,
        finitePositive,
        finitePositive,
        fc.double({ min: 0, max: 100, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        finiteNonNegative,
        fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 1e-6, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 0, max: 100_000_000 }),
        fc.integer({ min: 1, max: 600_000 }),
        (
          lower,
          width,
          delta,
          fees24hUsd,
          tvlUsd,
          sizeUsd,
          volatilityStddev,
          swapCostPct,
          harvestCostUsd,
          conversionCostPct,
          timeInRangePct,
          ageMs,
          scanIntervalMs,
        ) => {
          const upper = lower + width;
          const halfWidth = width / 2;
          for (const active of [upper + delta, lower - delta]) {
            expect(isNetBleedInRange(active, lower, upper)).toBe(false);
            const signedNetPct = computePositionSignedNetDailyPct(
              fees24hUsd,
              tvlUsd,
              sizeUsd,
              halfWidth,
              10,
              volatilityStddev,
              swapCostPct,
              harvestCostUsd,
              conversionCostPct,
              scanIntervalMs,
              timeInRangePct,
            );
            const candidate = isNetBleedCandidate(
              true,
              "launch",
              true,
              true,
              sizeUsd,
              sizeUsd,
              ageMs,
              0,
            );
            expect(
              netBleedFires({
                candidate,
                measured: true,
                inRange: isNetBleedInRange(active, lower, upper),
                observed: true,
                timeInRangePct,
                signedNetPct,
              }),
            ).toBe(false);
            // Even a forcibly-negative signed net cannot overcome the range gate.
            expect(
              netBleedFires({
                candidate: true,
                measured: true,
                inRange: isNetBleedInRange(active, lower, upper),
                observed: true,
                timeInRangePct,
                signedNetPct: -Math.abs(signedNetPct ?? 1),
              }),
            ).toBe(false);
          }
        },
      ),
      { numRuns: 250 },
    );
  });

  it("unknown, zero, negative, or non-finite time-in-range never fires (even in range with negative net)", async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<number | null>(null, 0, -0.01, Number.NaN, Number.NEGATIVE_INFINITY),
        fc.oneof(
          fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
          fc.constant<number | null>(null),
        ),
        (timeInRangePct, signedNetPct) => {
          expect(
            netBleedFires({
              candidate: true,
              measured: true,
              inRange: true,
              observed: timeInRangePct !== null,
              timeInRangePct,
              signedNetPct,
            }),
          ).toBe(false);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("unknown or non-negative signed net never fires even when in range and observed", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.constant<number | null>(null),
          fc.constant(Number.NaN),
          fc.double({ min: 0, max: 1_000_000, noNaN: true, noDefaultInfinity: true }),
        ),
        (signedNetPct) => {
          expect(
            netBleedFires({
              candidate: true,
              measured: true,
              inRange: true,
              observed: true,
              timeInRangePct: 0.9,
              signedNetPct,
            }),
          ).toBe(false);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("only positive in-range time-in-range with strictly negative known net fires", async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1e-6, max: 1, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: -1_000_000, max: -1e-6, noNaN: true, noDefaultInfinity: true }),
        (timeInRangePct, signedNetPct) => {
          expect(
            netBleedFires({
              candidate: true,
              measured: true,
              inRange: true,
              observed: true,
              timeInRangePct,
              signedNetPct,
            }),
          ).toBe(true);
        },
      ),
      { numRuns: 250 },
    );
  });
});
