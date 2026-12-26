import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { executePaper, program } from "../engine/program.js";
import { AuditService, DbService, type MeteoraDatapiApi } from "../engine/services.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { runnerNetAprPct } from "../engine/fee-capture.js";
import {
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  asOwner,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const CANDIDATE = "NormalRotationCandidate11111111111111111111111";
const INCUMBENT = "NormalRotationIncumbent11111111111111111111111";
const MEME = "NormalMemeToken111111111111111111111111111111";
const INCUMBENT_PRICE = 42;

function normalRotationDatapi(): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === CANDIDATE
          ? makeDatapiStats({
              address: CANDIDATE,
              tvlUsd: 100_000,
              volume24hUsd: 900_000,
              fees24hUsd: 10_000,
              currentPrice: 150,
            })
          : addr === INCUMBENT
            ? makeDatapiStats({
                address: INCUMBENT,
                tvlUsd: 1_000_000,
                volume24hUsd: 30_000,
                fees24hUsd: 300,
                currentPrice: INCUMBENT_PRICE,
              })
            : null,
      ),
  };
}

function normalRotationPools() {
  return {
    [CANDIDATE]: makePool({
      address: CANDIDATE,
      tokenX: SOL_MINT,
      tokenY: USDC_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 150,
      tvlUsd: 100_000,
      fees24hUsd: 10_000,
      volume24hUsd: 900_000,
    }),
    [INCUMBENT]: makePool({
      address: INCUMBENT,
      tokenX: MEME,
      tokenY: SOL_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      currentPrice: INCUMBENT_PRICE,
      tvlUsd: 1_000_000,
      fees24hUsd: 300,
      volume24hUsd: 30_000,
    }),
  };
}

function incumbentPosition(): PositionRecord {
  return makePosition({
    poolAddress: INCUMBENT,
    positionId: "paper-incumbent-normal",
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    timestamp: Date.now() - 13 * 3_600_000,
  });
}

function normalRotationConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [INCUMBENT, CANDIDATE],
    paperTrading: true,
    paperPortfolioUsd: 10_000,
    marketScanRunnerEnabled: false,
    marketScanRotationEnabled: false,
    normalLaneRotationEnabled: true,
    normalLaneRotationAprMult: 3,
    jupiterTokenRiskEnabled: false,
    maxOpenPositions: 1,
    maxPositionsPerPool: 1,
    minYieldExitAgeMs: 43_200_000,
    minPoolTvlUsd: 10_000,
    autoUpdate: false,
    ...overrides,
  };
}

describe("normal-lane rotation", () => {
  it("rotates the worst measured normal incumbent into a stronger normal candidate", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(normalRotationPools()),
      datapi: normalRotationDatapi(),
      configOverrides: normalRotationConfig(),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(incumbentPosition());
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      const closed = yield* db.getClosedPositions();
      return { decisions, closed };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            closed: ReadonlyArray<PositionRecord>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const rotationExit = outcome.decisions.find(
      (d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]"),
    );
    expect(
      rotationExit,
      `expected normal rotation EXIT; decisions=${JSON.stringify(outcome.decisions.map((d) => `${d.action}:${d.reasoning.slice(0, 80)}`))}`,
    ).toBeDefined();
    expect(rotationExit?.poolAddress).toBe(INCUMBENT);
    expect(rotationExit?.reasoning).toContain("normal candidate net");
    expect(rotationExit?.executed).toBe(true);
    expect(outcome.closed.some((p) => p.positionId === "paper-incumbent-normal")).toBe(true);
  }, 20_000);

  it("does not rotate when the feature flag is off", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(normalRotationPools()),
      datapi: normalRotationDatapi(),
      configOverrides: normalRotationConfig({ normalLaneRotationEnabled: false }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(incumbentPosition());
      yield* runProgramCycle(program, { fallbackMs: 2_000 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return decisions;
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
    expect(decisions.some((d) => d.reasoning.startsWith("[rotation]"))).toBe(false);
  }, 20_000);

  it("sizes the rotation replacement with slot-aware sizing when ENTRY_SIZING_MODE=slot-aware", async () => {
    const armValues: string[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter(normalRotationPools()),
      datapi: normalRotationDatapi(),
      configOverrides: normalRotationConfig({
        entrySizingMode: "slot-aware",
        maxEntrySizeUsd: 10_000,
        maxPerPoolAllocationPct: 1,
        entrySizeTvlFraction: 0.5,
        minEntrySizeUsd: 0,
      }),
      wrapDb: (base) => ({
        setMetadata: (key: string, value: string) => {
          if (key.startsWith("rotarm:") && value !== "") armValues.push(value);
          return base.setMetadata(key, value);
        },
      }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(incumbentPosition());
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(200);
      return { decisions };
    });
    const outcome = await Effect.runPromise(
      asOwner<Effect.Effect<{ decisions: ReadonlyArray<DecisionRow> }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    const rotationExit = outcome.decisions.find(
      (d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]"),
    );
    expect(rotationExit).toBeDefined();
    expect(armValues).toHaveLength(1);
    const arm: unknown = JSON.parse(armValues[0] ?? "{}");
    // Slot-aware sizing divides the $9,000 spendable paper cash across the one
    // freed slot (capped by headroom/TVL/entry ceiling) -> $9,000, whereas
    // wallet-fraction would have sized $4,500 (50% of the wallet).
    expect(arm).toMatchObject({
      kind: "normal",
      challengerSizeUsd: 9_000,
    });
    const armRecord = (() => {
      // SAFETY: The engine persists the arm as a JSON object with these numeric fields.
      const parsed = arm as { timeInRangePct?: number };
      return parsed;
    })();
    expect(armRecord.timeInRangePct).toBeGreaterThan(0);
    expect(armRecord.timeInRangePct).toBeLessThanOrEqual(1);
  }, 20_000);

  it("withholds normal rotation when the depth-capped challenger fails the effective min ticket", async () => {
    const depthBins = {
      lowerBinId: 4975,
      upperBinId: 5025,
      bins: Array.from({ length: 51 }, (_, i) => ({
        binId: 4975 + i,
        price: 100,
        reserveX: 20_000_000n,
        reserveY: 0n,
        liquiditySupply: 1_000_000_000n,
      })),
      activeBinId: 5000,
      binStep: 10,
      reservesKnown: true,
    };
    const depthPools = {
      ...normalRotationPools(),
      [CANDIDATE]: makePool({
        address: CANDIDATE,
        tokenX: SOL_MINT,
        tokenY: USDC_MINT,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
        tvlUsd: 100_000,
        fees24hUsd: 10_000,
        volume24hUsd: 900_000,
        tokenXPriceUsd: 100,
        tokenYPriceUsd: 1,
      }),
    };

    async function runNormalRotation(minEntrySizeUsd: number) {
      const armValues: string[] = [];
      const layer = makeTestLayer({
        adapter: makeAdapter(depthPools, {
          getBinArray: (address: string) =>
            Effect.succeed(address === CANDIDATE ? depthBins : makeBinArray()),
        }),
        datapi: normalRotationDatapi(),
        configOverrides: normalRotationConfig({
          minEntrySizeUsd,
          entrySizeActiveBinDepthFraction: 0.15,
        }),
        wrapDb: (base) => ({
          setMetadata: (key: string, value: string) => {
            if (key.startsWith("rotarm:") && value !== "") armValues.push(value);
            return base.setMetadata(key, value);
          },
        }),
      });
      const test = Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(incumbentPosition());
        yield* runProgramCycle(program, { fallbackMs: 2_500 });
        const audit = yield* AuditService;
        const decisions = yield* audit.getRecentDecisions(200);
        const closed = yield* db.getClosedPositions();
        return { decisions, closed };
      });
      return Effect.runPromise(
        asOwner<
          Effect.Effect<
            {
              decisions: ReadonlyArray<DecisionRow>;
              closed: ReadonlyArray<PositionRecord>;
            },
            Error,
            never
          >
        >(Effect.provide(test, layer)),
      ).then((result) => ({ ...result, armValues }));
    }

    // Depth $102 × 15% = $15.30: above the $10 floor but below the $25 min.
    const withheld = await runNormalRotation(25);
    expect(
      withheld.decisions.some((d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]")),
    ).toBe(false);
    expect(withheld.closed).toHaveLength(0);
    expect(withheld.armValues).toHaveLength(0);

    const allowed = await runNormalRotation(0);
    expect(
      allowed.decisions.some((d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]")),
      JSON.stringify(allowed.decisions.map((d) => `${d.action}:${d.reasoning.slice(0, 80)}`)),
    ).toBe(true);
    expect(allowed.armValues).toHaveLength(1);
  }, 30_000);
});

describe("normal rotation arm validation", () => {
  const ARM_POOL = "NormalRotationArmPool1111111111111111111111111";
  const CHALLENGER_POOL = "NormalRotationArmChallenger11111111111111111";
  const paperPool = {
    activeBinId: 5000,
    binStep: 10,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    currentPrice: 42,
  };
  const paperStrategy = {
    computeMetrics: () => {
      throw new Error("not used");
    },
    checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
    computeBinUtilization: () => 1,
    computeFeeIlRatio: () => 1,
    recommendBinRange: (active: number) => ({ lowerBinId: active - 20, upperBinId: active + 20 }),
    passesPreFilter: () => true,
  };

  async function runPaperNormalArmExit(armRaw: string) {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata(`rotarm:${ARM_POOL}`, armRaw);
      const pos = makePosition({
        poolAddress: ARM_POOL,
        positionId: "paper-normal-rotation-arm",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 42,
        entryAmountXUsd: 50,
        entryAmountYUsd: 50,
      });
      yield* db.savePosition(pos);
      const trackedPositions = new Map([[pos.positionId, pos]]);
      const poolAprByAddress = new Map([
        [CHALLENGER_POOL, { feeAprPct: 1_000, tvlUsd: 100_000, measured: true }],
      ]);
      const result = yield* executePaper(
        {
          rugExitLossPct: 0.5,
          rugTokenBlockMs: 604_800_000,
          stablecoinMints: new Set<string>(),
          runnerSwapCostPct: 0.005,
          feeCaptureHarvestCostUsd: 0.01,
          feeCaptureConversionCostPct: 0.05,
          harvestTxCostUsdEst: 0.001,

          db,
          trackedPositions,
          // SAFETY: test fixture strategy satisfies the StrategyApi contract for EXIT paths.
          strategy: paperStrategy as never,
          entryStrategySpec: "spot",
          rotationArmMs: 1_800_000,
          poolAprByAddress,
        },
        {
          action: "EXIT",
          poolAddress: ARM_POOL,
          positionId: pos.positionId,
          confidence: 1,
          reasoning: "[rotation] normal candidate net 5000% APR >= 3x held net 25%",
        },
        paperPool,
      );
      return { result, stillOpen: trackedPositions.has(pos.positionId) };
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          { result: { executed: boolean; error?: string }; stillOpen: boolean },
          Error,
          never
        >
      >(Effect.provide(effect, layer)),
    );
  }

  function normalArm(requiredNetAprPct: number, timeInRangePct = 0.5): string {
    return JSON.stringify({
      runner: CHALLENGER_POOL,
      at: Date.now(),
      apr: 1_000,
      kind: "normal",
      requiredNetAprPct,
      challengerSizeUsd: 100,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      timeInRangePct,
    });
  }

  function challengerNetApr(timeInRangePct: number): number {
    return runnerNetAprPct({
      grossAprPct: 1_000,
      poolTvlUsd: 100_000,
      shareEstimate: 100 / 100_000,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
      positionSizeUsd: 100,
      timeInRangePct,
    });
  }

  it("executes when the recomputed challenger net APR still clears the arm threshold", async () => {
    const outcome = await runPaperNormalArmExit(
      normalArm(Math.max(0, challengerNetApr(0.5) - 0.1)),
    );
    expect(outcome.result.executed).toBe(true);
    expect(outcome.stillOpen).toBe(false);
  });

  it("cancels when the challenger net APR no longer clears the arm threshold", async () => {
    const outcome = await runPaperNormalArmExit(normalArm(challengerNetApr(0.5) + 1));
    expect(outcome.result.executed).toBe(false);
    expect(outcome.result.error).toContain("rotation canceled");
    expect(outcome.stillOpen).toBe(true);
  });

  it("revalidates using the persisted real timeInRangePct, never a hardcoded full-range APR", async () => {
    // Threshold sits between the 0.5 in-range and 1.0 in-range net APRs: a
    // hardcoded timeInRangePct=1 revalidation would execute, real 0.5 cancels.
    const fullRange = challengerNetApr(1);
    const halfRange = challengerNetApr(0.5);
    const required = (fullRange + halfRange) / 2;
    const outcome = await runPaperNormalArmExit(normalArm(required, 0.5));
    expect(outcome.result.executed).toBe(false);
    expect(outcome.result.error).toContain("rotation canceled");
    expect(outcome.stillOpen).toBe(true);
  });

  it("cancels a normal arm whose persisted timeInRangePct is missing or non-positive", async () => {
    const withoutRange = JSON.stringify({
      runner: CHALLENGER_POOL,
      at: Date.now(),
      apr: 1_000,
      kind: "normal",
      requiredNetAprPct: 1,
      challengerSizeUsd: 100,
      harvestCostUsd: 0.01,
      conversionCostPct: 0.05,
    });
    const missing = await runPaperNormalArmExit(withoutRange);
    expect(missing.result.executed).toBe(false);
    expect(missing.result.error).toContain("rotation canceled");
    expect(missing.stillOpen).toBe(true);
    const zero = await runPaperNormalArmExit(normalArm(1, 0));
    expect(zero.result.executed).toBe(false);
    expect(zero.result.error).toContain("rotation canceled");
    expect(zero.stillOpen).toBe(true);
  });
});
