import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { executePaper, program } from "../engine/program.js";
import { AuditService, DbService, type DbApi, type MeteoraDatapiApi } from "../engine/services.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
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
import { stringifySafe } from "../engine/bigint-json.js";

const CANDIDATE = "RotationCandidatePool11111111111111111111111";
const INCUMBENT = "RotationIncumbentPool11111111111111111111111";
const MEME = "MemeToken111111111111111111111111111111111111";
const INCUMBENT_PRICE = 42;

function rotationDatapi(): MeteoraDatapiApi {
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

function rotationPools() {
  return {
    [CANDIDATE]: makePool({
      address: CANDIDATE,
      tokenX: SOL_MINT,
      tokenY: USDC_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 150,
      tvlUsd: 100_000,
    }),
    [INCUMBENT]: makePool({
      address: INCUMBENT,
      tokenX: MEME,
      tokenY: SOL_MINT,
      tokenXSymbol: "MEME",
      tokenYSymbol: "SOL",
      currentPrice: INCUMBENT_PRICE,
      tvlUsd: 1_000_000,
    }),
  };
}

function incumbentPosition(): PositionRecord {
  return makePosition({
    poolAddress: INCUMBENT,
    positionId: "paper-incumbent",
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    depositedUsd: 1_000,
    currentValueUsd: 1_000,
    timestamp: Date.now() - 13 * 3_600_000,
  });
}

function rotationConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [INCUMBENT, CANDIDATE],
    marketScanRunnerEnabled: true,
    marketScanRotationEnabled: true,
    marketScanRunnerMinFeeApr: 500,
    marketScanRunnerConfirmCycles: 2,
    marketScanRotationAprMult: 5,
    runnerAprOutlierEnabled: false,
    maxOpenPositions: 1,
    maxPositionsPerPool: 2,
    minYieldExitAgeMs: 43_200_000,
    minReentryCooldownMs: 3_600_000,
    minPoolTvlUsd: 10_000,
    autoUpdate: false,
    ...overrides,
  };
}

function seedRotationApr(db: Pick<DbApi, "setMetadata">): Effect.Effect<void, Error> {
  const now = Date.now();
  return db.setMetadata(`aprob:${CANDIDATE}`, JSON.stringify([{ at: now - 1_000, apr: 10_000 }]));
}

describe("cross-pool rotation EXIT uses the incumbent pool context", () => {
  it("executes the EXIT against the incumbent (price, cooldown, audit) not the candidate", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(rotationPools()),
      datapi: rotationDatapi(),
      configOverrides: rotationConfig(),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(incumbentPosition());
      yield* seedRotationApr(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(100);
      const incumbentEvents = yield* db.getPositionEvents(INCUMBENT);
      const incumbentCooldown = yield* db
        .getPoolCooldown(INCUMBENT)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const candidateCooldown = yield* db
        .getPoolCooldown(CANDIDATE)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const closed = yield* db.getClosedPositions();
      return { decisions, incumbentEvents, incumbentCooldown, candidateCooldown, closed };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            incumbentEvents: ReadonlyArray<{
              event: string;
              poolAddress: string;
              price: number | null;
              metadata: string | null;
            }>;
            incumbentCooldown: { reason: string } | null;
            candidateCooldown: { reason: string } | null;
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
    expect(rotationExit, "rotation EXIT must be emitted and audited").toBeDefined();
    expect(rotationExit?.poolAddress).toBe(INCUMBENT);
    expect(rotationExit?.executed).toBe(true);
    const exitEvent = outcome.incumbentEvents.find((e) => e.event === "EXIT");
    expect(exitEvent, "incumbent EXIT event must be written").toBeDefined();
    expect(exitEvent?.poolAddress).toBe(INCUMBENT);
    expect(exitEvent?.price).toBe(INCUMBENT_PRICE);
    expect(outcome.incumbentCooldown?.reason).toContain("Re-entry cooldown after exit");
    expect(outcome.candidateCooldown).toBeNull();
    expect(outcome.closed.some((p) => p.positionId === "paper-incumbent")).toBe(true);
  }, 20_000);

  it("withholds runner rotation when the depth-capped challenger fails the effective min ticket", async () => {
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
      ...rotationPools(),
      [CANDIDATE]: makePool({
        address: CANDIDATE,
        tokenX: SOL_MINT,
        tokenY: USDC_MINT,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        currentPrice: 150,
        tvlUsd: 100_000,
        tokenXPriceUsd: 100,
        tokenYPriceUsd: 1,
      }),
    };

    async function runRotation(minEntrySizeUsd: number) {
      const armValues: string[] = [];
      const layer = makeTestLayer({
        adapter: makeAdapter(depthPools, {
          getBinArray: (address: string) =>
            Effect.succeed(address === CANDIDATE ? depthBins : makeBinArray()),
        }),
        datapi: rotationDatapi(),
        configOverrides: rotationConfig({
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
        yield* seedRotationApr(db);
        yield* runProgramCycle(program, { fallbackMs: 2_500 });
        const audit = yield* AuditService;
        const decisions = yield* audit.getRecentDecisions(100);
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
    const withheld = await runRotation(25);
    expect(
      withheld.decisions.some((d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]")),
    ).toBe(false);
    expect(withheld.closed).toHaveLength(0);
    expect(withheld.armValues).toHaveLength(0);

    const allowed = await runRotation(0);
    expect(
      allowed.decisions.some((d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]")),
      stringifySafe(allowed.decisions),
    ).toBe(true);
    expect(allowed.armValues).toHaveLength(1);
  }, 30_000);
});

describe("rotation arm cancellation recognizes tagged + legacy reasoning", () => {
  const ARM_POOL = "RotationArmPool11111111111111111111111111111";
  const RUNNER_POOL = "RotationArmRunner11111111111111111111111111";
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

  async function runPaperRotationExit(armRaw: string | null, reasoning: string) {
    const layer = DbLive(":memory:");
    const effect = Effect.gen(function* () {
      const db = yield* DbService;
      if (armRaw !== null) yield* db.setMetadata(`rotarm:${ARM_POOL}`, armRaw);
      const pos = makePosition({
        poolAddress: ARM_POOL,
        positionId: "paper-rotation-arm",
        depositedUsd: 100,
        currentValueUsd: 100,
        entryPriceUsd: 42,
        entryAmountXUsd: 50,
        entryAmountYUsd: 50,
      });
      yield* db.savePosition(pos);
      const trackedPositions = new Map([[pos.positionId, pos]]);
      const poolAprByAddress = new Map([
        [RUNNER_POOL, { feeAprPct: 1_000, tvlUsd: 100_000, measured: true }],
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
          runnerMinFeeApr: 500,
          poolAprByAddress,
        },
        {
          action: "EXIT",
          poolAddress: ARM_POOL,
          positionId: pos.positionId,
          confidence: 1,
          reasoning,
        },
        paperPool,
      );
      const metadata = yield* db
        .getMetadata(`rotarm:${ARM_POOL}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { result, metadata, stillOpen: trackedPositions.has(pos.positionId) };
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            result: { executed: boolean; error?: string };
            metadata: string | null;
            stillOpen: boolean;
          },
          Error,
          never
        >
      >(Effect.provide(effect, layer)),
    );
  }

  it("blocks a missing-arm tagged [rotation] decision and clears the arm", async () => {
    const outcome = await runPaperRotationExit(null, "[rotation] runner net 5000% >= 5x held");
    expect(outcome.result.executed).toBe(false);
    expect(outcome.result.error).toContain("rotation canceled");
    expect(outcome.stillOpen).toBe(true);
    expect(outcome.metadata).toBe("");
  });

  it("blocks a stale-arm tagged [rotation] decision", async () => {
    const stale = JSON.stringify({ runner: RUNNER_POOL, at: Date.now() - 10_000_000, apr: 1_000 });
    const outcome = await runPaperRotationExit(stale, "[rotation] runner net 5000% >= 5x held");
    expect(outcome.result.executed).toBe(false);
    expect(outcome.result.error).toContain("rotation canceled");
    expect(outcome.metadata).toBe("");
  });

  it("executes a fresh valid arm for the tagged format and clears metadata", async () => {
    const fresh = JSON.stringify({ runner: RUNNER_POOL, at: Date.now(), apr: 1_000 });
    const outcome = await runPaperRotationExit(fresh, "[rotation] runner net 5000% >= 5x held");
    expect(outcome.result.executed).toBe(true);
    expect(outcome.stillOpen).toBe(false);
    expect(outcome.metadata).toBe("");
  });

  it("still recognizes legacy Rotation: reasoning with a valid arm", async () => {
    const fresh = JSON.stringify({ runner: RUNNER_POOL, at: Date.now(), apr: 1_000 });
    const outcome = await runPaperRotationExit(fresh, "Rotation: runner net 5000% >= 5x held");
    expect(outcome.result.executed).toBe(true);
    expect(outcome.metadata).toBe("");
  });
});

describe("cross-pool rotation live settlement attribution", () => {
  it("persists the settlement job with the incumbent mints, not the candidate's", async () => {
    let nativeLamports = 5_000_000_000n;
    const exitResult = {
      txSignature: "exit-tx",
      txSignatures: ["exit-tx"],
      withdrawnXAtomic: "1000000000",
      withdrawnYAtomic: "100000000",
      tokenXMint: MEME,
      tokenYMint: SOL_MINT,
      grossWithdrawnUsd: 50,
      withdrawnUsd: 48,
      entryOverheadUsd: 2,
      pendingFeeXAtomic: "0",
      pendingFeeYAtomic: "0",
      pendingFeeUsd: 0,
      sweptRewards: [],
    };
    const adapter = makeAdapter(rotationPools(), {
      hasWallet: () => true,
      getWalletAddress: () => "RotationWallet1111111111111111111111111111",
      getWalletBalanceUsd: () => Effect.succeed(10_000),
      getWalletHoldings: () => Effect.succeed(new Map()),
      getNativeSolBalance: () => Effect.sync(() => nativeLamports),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [USDC_MINT]: 1, [MEME]: 0.000001 }),
      getTokenDecimals: () => Effect.succeed(6),
      getPositions: (poolAddress: string) =>
        Effect.succeed(poolAddress === INCUMBENT ? [{ id: "live-incumbent" }] : []),
      getAllWalletPositions: () =>
        Effect.sync(() => [
          {
            poolAddress: INCUMBENT,
            positionPubKey: "live-incumbent",
            lowerBinId: 4980,
            upperBinId: 5020,
          },
        ]),
      exitPosition: () => Effect.succeed(exitResult),
    });
    const layer = makeTestLayer({
      adapter,
      datapi: rotationDatapi(),
      configOverrides: rotationConfig({
        paperTrading: false,
        autonomousTokenMode: "canary",
        settlementMaxPendingMs: 3_600_000,
      }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition({
        ...incumbentPosition(),
        positionId: "live-incumbent",
        positionPubKey: "live-incumbent",
        depositedUsd: 100,
        currentValueUsd: 100,
        entrySolPriceUsd: 150,
      });
      yield* seedRotationApr(db);
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(100);
      const jobs = yield* db.listSettlementJobs(
        "RotationWallet1111111111111111111111111111",
        "primary",
      );
      return { decisions, jobs };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            jobs: ReadonlyArray<{
              poolAddress: string;
              positionId: string;
              tokenMint: string;
              amountAtomic: string;
            }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const rotationExit = outcome.decisions.find(
      (d) => d.action === "EXIT" && d.reasoning.startsWith("[rotation]"),
    );
    expect(rotationExit?.poolAddress).toBe(INCUMBENT);
    expect(rotationExit?.executed).toBe(true);
    expect(outcome.jobs).toHaveLength(1);
    expect(outcome.jobs[0]?.poolAddress).toBe(INCUMBENT);
    expect(outcome.jobs[0]?.positionId).toBe("live-incumbent");
    expect(outcome.jobs[0]?.tokenMint).toBe(MEME);
    expect(outcome.jobs[0]?.amountAtomic).toBe("1000000000");
  }, 20_000);
});
