/**
 * v0.8 program wiring E2E (paper): every new gate is exercised through the
 * REAL scan loop, not just its pure kernel.
 *
 * Failure modes enumerated before the code:
 * - a bin-crowding block must prevent the ENTER that would otherwise execute,
 *   and the control (gate off) must execute exactly that ENTER;
 * - fee-death/burst must skip an ENTER and a confirmed fee-death must EXIT a
 *   mature held position;
 * - the sibling guard must skip the dominated pair route while the dominant
 *   pool still enters;
 * - the runner sell ladder must record an above-market single-sided-X paper
 *   position and the lifecycle must still close it (paper fill → exit);
 * - a partially failed fee harvest must keep the successful leg's proceeds and
 *   record warning memory + a durable failure event.
 */
import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import {
  AuditService,
  DbService,
  type AdapterApi,
  type DiscoveredPool,
  type MeteoraDatapiApi,
  type MeteoraPoolStats,
} from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PoolState } from "../engine/types.js";
import {
  asOwner,
  defaultAppConfig,
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  runProgramCycle,
  type DecisionRow,
  type RecordedMemory,
} from "./helpers.js";
import {
  dynamicFeeRegimeGateConfig,
  observeDynamicFeeRegime,
} from "../engine/cycle/dynamic-fee-regime.js";
import { feeConversionShortfallUsd } from "../engine/fee-capture.js";
import { SOL_MINT } from "../engine/constants.js";

const POOL = "PoolV08Wiring111111111111111111111111111111111";
const MEME_MINT = "MemeMintV08Wiring1111111111111111111111111111";

interface CycleOutcome {
  readonly decisions: ReadonlyArray<DecisionRow>;
  readonly positions: ReadonlyArray<PositionRecord>;
  readonly closedPositions: ReadonlyArray<PositionRecord>;
  readonly events: ReadonlyArray<{
    readonly event: string;
    readonly valueUsd: number | null;
    readonly metadata: string | null;
  }>;
  readonly memory: ReadonlyArray<RecordedMemory>;
}

function runnerPool(overrides: Partial<PoolState> = {}): PoolState {
  return makePool({
    address: POOL,
    tokenX: SOL_MINT,
    tokenY: MEME_MINT,
    tokenYSymbol: "MEME",
    tvlUsd: 100_000,
    fees24hUsd: 5_000,
    volume24hUsd: 500_000,
    ...overrides,
  });
}

function runnerStats(overrides: Partial<MeteoraPoolStats> = {}) {
  return makeDatapiStats({
    address: POOL,
    tvlUsd: 100_000,
    fees24hUsd: 5_000,
    volume24hUsd: 500_000,
    tokenXFreezeAuthorityDisabled: true,
    tokenYFreezeAuthorityDisabled: true,
    tokenXPriceUsd: 150,
    tokenYPriceUsd: 1,
    ...overrides,
  });
}

function runnerConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    paperTrading: true,
    paperPortfolioUsd: 10_000,
    autoUpdate: false,
    scanIntervalMs: 600_000,
    maxPositionsPerPool: 2,
    maxOpenPositions: 5,
    minPoolTvlUsd: 10_000,
    marketScanEnabled: false,
    marketScanRunnerEnabled: true,
    marketScanRunnerMinFeeApr: 500,
    marketScanRunnerConfirmCycles: 1,
    // Under the capped active-bin share, $5000/day on $100k TVL at a ~$100
    // ticket clears the 1%/day runner net floor only with a modest harvest
    // cost (gross capture is ~$16/day vs $50 harvest).
    feeCaptureHarvestCostUsd: 5,
    ...overrides,
  };
}

async function runCycle(
  layer: ReturnType<typeof makeTestLayer>,
  options: { readonly cycles?: number; readonly fallbackMs?: number } = {},
): Promise<CycleOutcome> {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, options);
    const db = yield* DbService;
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(300);
    const positions = yield* db.getAllPositions();
    const closedPositions = yield* db.getClosedPositions();
    const events = yield* db.getPositionEvents(POOL).pipe(Effect.catch(() => Effect.succeed([])));
    return { decisions, positions, closedPositions, events };
  });
  const outcome = await Effect.runPromise(
    asOwner<
      Effect.Effect<
        {
          decisions: ReadonlyArray<DecisionRow>;
          positions: ReadonlyArray<PositionRecord>;
          closedPositions: ReadonlyArray<PositionRecord>;
          events: ReadonlyArray<{
            event: string;
            valueUsd: number | null;
            metadata: string | null;
          }>;
        },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
  return { ...outcome, memory: [] };
}

describe("bin-crowding ENTER gate wiring", () => {
  function crowdedAdapter(usdPerBin: number): AdapterApi {
    const reserves = BigInt(Math.round(usdPerBin * 1e9));
    return makeAdapter(
      { [POOL]: runnerPool() },
      {
        // The launch-runner dip band sits ~128 bins below the active bin at
        // binStep 10, so the fetched window must span the intended range for
        // the crowding math to see incumbents (an out-of-window range fails
        // OPEN by design).
        getBinArray: () =>
          Effect.succeed({
            lowerBinId: 4700,
            upperBinId: 5099,
            activeBinId: 5000,
            bins: Array.from({ length: 400 }, (_, index) => ({
              binId: 4700 + index,
              price: 150,
              reserveX: reserves,
              reserveY: reserves,
              liquiditySupply: reserves,
            })),
          }),
      },
    );
  }

  it("skips the ENTER when incumbents already hold the intended range", async () => {
    const memory: RecordedMemory[] = [];
    const layer = makeTestLayer({
      adapter: crowdedAdapter(1_000),
      datapi: { getPoolData: () => Effect.succeed(runnerStats()) },
      memoryRecorded: memory,
      configOverrides: runnerConfig({
        binCrowdingEnabled: true,
        launchRunnerModeEnabled: true,
      }),
    });
    const outcome = await runCycle(layer);
    expect(outcome.decisions.some((d) => d.reasoning.includes("[bin-crowding]"))).toBe(true);
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(outcome.positions).toHaveLength(0);
    expect(memory.some((entry) => entry.content.includes("[bin-crowding]"))).toBe(true);
  });

  it("control: the same fixture enters with the gate disabled", async () => {
    const layer = makeTestLayer({
      adapter: crowdedAdapter(1_000),
      datapi: { getPoolData: () => Effect.succeed(runnerStats()) },
      configOverrides: runnerConfig({ binCrowdingEnabled: false }),
    });
    const outcome = await runCycle(layer);
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
  });
});

describe("dynamic-fee regime wiring", () => {
  function deadStats() {
    return runnerStats({ dynamicFeePct: 0.0004, baseFeePct: 0.01 });
  }

  function seedDeadObservations(count: number): void {
    const config = dynamicFeeRegimeGateConfig({
      dynamicFeeRegimeEnabled: true,
      feeBurstPercentile: 95,
      feeBurstMinHistory: 8,
      feeDeathRatioFloor: 0.05,
      feeDeathConfirmTicks: 3,
    });
    for (let index = 0; index < count; index += 1) {
      observeDynamicFeeRegime({
        config,
        poolAddress: POOL,
        dynamicFeePct: 0.0004,
        baseFeePct: 0.01,
      });
    }
  }

  it("skips an ENTER once the fee regime is confirmed dead", async () => {
    seedDeadObservations(2);
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: runnerPool() }),
      datapi: { getPoolData: () => Effect.succeed(deadStats()) },
      configOverrides: runnerConfig({ dynamicFeeRegimeEnabled: true }),
    });
    const outcome = await runCycle(layer);
    expect(outcome.decisions.some((d) => d.reasoning.includes("[dynamic-fee]"))).toBe(true);
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  });

  it("skips an ENTER whose fee print is a self-p95 burst", async () => {
    const config = dynamicFeeRegimeGateConfig({
      dynamicFeeRegimeEnabled: true,
      feeBurstPercentile: 95,
      feeBurstMinHistory: 8,
    });
    for (let index = 0; index < 9; index += 1) {
      observeDynamicFeeRegime({
        config,
        poolAddress: POOL,
        dynamicFeePct: 0.01,
        baseFeePct: 0.01,
      });
    }
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: runnerPool() }),
      datapi: {
        getPoolData: () => Effect.succeed(runnerStats({ dynamicFeePct: 0.09, baseFeePct: 0.01 })),
      },
      configOverrides: runnerConfig({ dynamicFeeRegimeEnabled: true }),
    });
    const outcome = await runCycle(layer);
    expect(
      outcome.decisions.some(
        (d) => d.reasoning.includes("[dynamic-fee]") && d.reasoning.includes("[fee-burst]"),
      ),
    ).toBe(true);
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  });

  it("counts a cached Data API print ONCE on a held pool (no fee-death inflation)", async () => {
    // Review 6426055928: a held pool reads per-pool detail, which the Data API
    // service caches for 30s. Re-serving that print on a faster scan cadence is
    // ONE observation — never a new fee-death tick.
    const cachedPool = "PoolV08CachedPrint1111111111111111111111111";
    const printAt = 1_700_000_000_000;
    const datapi: MeteoraDatapiApi = {
      getPoolData: () => Effect.succeed(deadStats()),
      getPoolDataObservation: () =>
        Effect.succeed({ stats: runnerStats({ address: cachedPool }), observedAtMs: printAt }),
    };
    const layer = makeTestLayer({
      adapter: makeAdapter({ [cachedPool]: runnerPool({ address: cachedPool }) }),
      datapi,
      configOverrides: runnerConfig({
        watchlistPools: [cachedPool],
        dynamicFeeRegimeEnabled: true,
        minYieldExitAgeMs: 0,
        dustExitUsd: 0,
      }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: cachedPool,
          timestamp: Date.now() - 3_600_000,
          depositedUsd: 100,
          currentValueUsd: 100,
        }),
      );
      yield* runProgramCycle(program);
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return { decisions: yield* audit.getRecentDecisions(300) };
    });
    const { decisions } = await Effect.runPromise(
      asOwner<Effect.Effect<{ decisions: ReadonlyArray<DecisionRow> }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    // Two scans, one print: tick 1 only, so a 3-tick confirmation is unreachable.
    const poolDecisions = decisions.filter((d) => d.poolAddress === cachedPool);
    expect(poolDecisions.some((d) => d.action === "EXIT" && d.executed)).toBe(false);
    expect(poolDecisions.some((d) => d.reasoning.includes("[fee-death]"))).toBe(false);
  });

  it("EXITs a mature held position on a confirmed fee death", async () => {
    seedDeadObservations(2);
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: runnerPool() }),
      datapi: { getPoolData: () => Effect.succeed(deadStats()) },
      configOverrides: runnerConfig({
        dynamicFeeRegimeEnabled: true,
        minYieldExitAgeMs: 0,
        dustExitUsd: 0,
      }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          timestamp: Date.now() - 3_600_000,
          depositedUsd: 100,
          currentValueUsd: 100,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return { decisions: yield* audit.getRecentDecisions(300) };
    });
    const { decisions } = await Effect.runPromise(
      asOwner<Effect.Effect<{ decisions: ReadonlyArray<DecisionRow> }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );
    const exits = decisions.filter((d) => d.action === "EXIT" && d.executed);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.reasoning).toContain("[fee-death]");
  });
});

describe("sibling-pool guard wiring", () => {
  const DOMINANT = "PoolV08Dominant11111111111111111111111111111";
  const DOMINATED = "PoolV08Dominated1111111111111111111111111111";

  function discovered(
    address: string,
    volume24hUsd: number,
    fees24hUsd: number,
    binStep: number,
  ): DiscoveredPool {
    return {
      address,
      tvlUsd: 100_000,
      volume24hUsd,
      fees24hUsd,
      apr: 20,
      binStep,
      tokenX: SOL_MINT,
      tokenY: MEME_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "MEME",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXFreezeDisabled: true,
      tokenYFreezeDisabled: true,
      tokenXHolders: 10_000,
      tokenYHolders: 10_000,
      createdAtMs: Date.now() - 30 * 86_400_000,
    };
  }

  it("skips the dominated pair route while the dominant pool still enters", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [DOMINANT]: runnerPool({ address: DOMINANT, volume24hUsd: 1_000_000, fees24hUsd: 5_000 }),
          // Sibling pools differ by bin step (the exact-duplicate collapse is
          // pair+binStep), so both are admitted and the route comparison runs.
          [DOMINATED]: runnerPool({
            address: DOMINATED,
            binStep: 20,
            volume24hUsd: 800_000,
            fees24hUsd: 4_800,
          }),
        },
        {
          discoverPoolsTopPages: () =>
            Effect.succeed([
              discovered(DOMINANT, 1_000_000, 5_000, 10),
              discovered(DOMINATED, 800_000, 4_800, 20),
            ]),
        },
      ),
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: 100_000,
              volume24hUsd: address === DOMINANT ? 1_000_000 : 800_000,
              fees24hUsd: address === DOMINANT ? 5_000 : 4_800,
              tokenXFreezeAuthorityDisabled: true,
              tokenYFreezeAuthorityDisabled: true,
              tokenXPriceUsd: 150,
              tokenYPriceUsd: 1,
            }),
          ),
      },
      configOverrides: {
        ...runnerConfig({ marketScanEnabled: true, watchlistPools: [] }),
        marketScanMinTvlUsd: 10_000,
        marketScanMinFeeApr: 100,
        siblingPoolGuardEnabled: true,
        maxOpenPositions: 5,
      },
    });
    const outcome = await runCycle(layer);
    expect(
      outcome.decisions.some(
        (d) => d.poolAddress === DOMINATED && d.reasoning.includes("[sibling-route]"),
      ),
    ).toBe(true);
    expect(outcome.positions.some((p) => p.poolAddress === DOMINATED)).toBe(false);
    expect(outcome.positions.some((p) => p.poolAddress === DOMINANT)).toBe(true);
  });
});

describe("runner sell ladder wiring (paper fill → exit)", () => {
  it("enters wholly above the active bin, single-sided X, then exits on the timebox", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: runnerPool() }),
      datapi: { getPoolData: () => Effect.succeed(runnerStats()) },
      configOverrides: runnerConfig({
        launchRunnerModeEnabled: true,
        runnerSellLadderEnabled: true,
        runnerSellLadderGapBins: 1,
        runnerSellLadderHalfWidthBins: 5,
        // The launch timebox is the mark-independent exit this test drives;
        // the short scan interval lets the two cycles run back-to-back.
        launchTimeboxHours: 0,
        scanIntervalMs: 120,
        dustExitUsd: 0,
      }),
    });
    const outcome = await runCycle(layer, { cycles: 2, fallbackMs: 3_500 });
    expect(outcome.decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    // The position is closed by cycle 2; the CLOSED row keeps its entry shape.
    const dbPositions = outcome.closedPositions;
    const closed = dbPositions.find((p) => p.poolAddress === POOL);
    expect(closed).toBeDefined();
    expect(closed!.lowerBinId).toBeGreaterThan(closed!.activeBinId);
    expect(closed!.entryAmountYUsd).toBe(0);
    expect(closed!.entryAmountXUsd).toBeCloseTo(closed!.depositedUsd);
    expect(outcome.decisions.some((d) => d.action === "EXIT" && d.executed)).toBe(true);
  });
});

describe("fee harvest per-leg failure recovery", () => {
  it("keeps the successful leg and records the failed leg + warning memory", async () => {
    const memory: RecordedMemory[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: runnerPool() },
        {
          hasWallet: () => true,
          getWalletAddress: () => "SyntheticWallet1111111111111111111111111111",
          getWalletBalanceUsd: () => Effect.succeed(10_000),
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                positionPubKey: "wiring-pos",
                poolAddress: POOL,
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          // The per-cycle reconcile reads per-pool positions: it must see the
          // same pubkey, or the row is closed as chain-absent before the claim.
          getPositions: () =>
            Effect.succeed([
              { id: "wiring-pos", poolAddress: POOL, lowerBinId: 4980, upperBinId: 5020 },
            ]),
          getPositionValueUsd: () => Effect.succeed(100),
          getClaimableFeesUsd: () => Effect.succeed(5),
          claimFees: () =>
            Effect.succeed({
              feeX: 150,
              feeY: 300,
              platformFeeX: 0,
              platformFeeY: 0,
              netFeeX: 100,
              netFeeY: 200,
              txSignature: "claim-tx",
              netFeesUsd: 5,
            }),
          claimRewards: () =>
            Effect.succeed({
              skipped: true,
              skipReason: "no pending rewards",
              rewards: [],
              txSignatures: [],
            }),
          convertClaimedFees: (_poolAddress, destination) =>
            Effect.succeed({
              destination,
              outputAtomic: 2_000_000n,
              outputUsd: 4.5,
              txSignatures: ["swap-ok"],
              legResults: [
                {
                  mint: SOL_MINT,
                  amountAtomic: "100",
                  status: "converted" as const,
                  outputAtomic: "2000000",
                  signature: "swap-ok",
                  error: null,
                  inputUsd: 4.8,
                },
                {
                  mint: MEME_MINT,
                  amountAtomic: "200",
                  status: "failed" as const,
                  outputAtomic: null,
                  signature: null,
                  error: "jupiter route unavailable",
                  inputUsd: 0.2,
                },
              ],
            }),
        },
      ),
      datapi: { getPoolData: () => Effect.succeed(runnerStats()) },
      memoryRecorded: memory,
      configOverrides: {
        ...defaultAppConfig({
          watchlistPools: [POOL],
          paperTrading: false,
          paperPortfolioUsd: 10_000,
          autoUpdate: false,
          // claimAllFees runs on the scheduled cycle, so the interval must let
          // a second cycle complete inside the test window.
          scanIntervalMs: 200,
          feeClaimIntervalMs: 1,
          autoCompoundFees: false,
          feeDestination: "accumulate-sol",
          harvestMinNetUsd: 0,
          harvestMaxCostPct: 10,
          harvestTxCostUsdEst: 0.001,
          maxOpenPositions: 5,
          maxPositionsPerPool: 2,
          minPoolTvlUsd: 10_000,
          jupiterTokenRiskEnabled: false,
          geckoTerminalEnabled: false,
          dexscreenerEnabled: false,
          defillamaEnabled: false,
          marketScanEnabled: false,
        }),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "wiring-pos",
          positionId: "wiring-pos",
          lastFeeClaimAt: 0,
          depositedUsd: 100,
          currentValueUsd: 100,
        }),
      );
      // Fixed-window run (deliberately NOT runProgramCycle): a leaked
      // scheduler from an earlier test can emit the global "Scan cycle
      // complete" log line, so waiting on that signal is not reliable across
      // tests. Several short cycles run inside 1 s. This suite is classified
      // as integration in vitest.config.ts (one retry) for this wall-clock
      // boundary; a real regression fails both attempts.
      yield* Effect.raceFirst(program, Effect.sleep(1_000));
      const events = yield* db.getPositionEvents(POOL);
      const audit = yield* AuditService;
      return { events, decisions: yield* audit.getRecentDecisions(300) };
    });
    const { events } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            events: ReadonlyArray<{ event: string; metadata: string | null }>;
            decisions: ReadonlyArray<DecisionRow>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const failure = events.find(
      (event) => event.metadata !== null && event.metadata.includes("fee_conversion_failure"),
    );
    expect(failure, JSON.stringify(events.map((event) => event.metadata))).toBeDefined();
    expect(failure!.metadata).toContain("jupiter route unavailable");
    const accumulations = events.filter(
      (event) => event.metadata !== null && event.metadata.includes("fee_accumulation"),
    );
    expect(accumulations.length).toBeGreaterThan(0);
    // The shortfall is measured ONLY against the leg that converted
    // (4.8 booked − 4.5 received = 0.3). Including the failed MEME leg's 0.2
    // — whose tokens are still in the wallet — would debit 0.5 and book
    // retained proceeds as a conversion loss.
    for (const accumulation of accumulations) {
      // SAFETY: the engine writes this metadata as JSON and the filter above
      // matched its `kind` tag, so the shape asserted here is the contract
      // under test; a parse failure IS the regression.
      const metadata = JSON.parse(accumulation.metadata!) as {
        kind: string;
        conversionShortfallUsd: number;
      };
      expect(metadata.kind).toBe("fee_accumulation");
      expect(metadata.conversionShortfallUsd).toBeCloseTo(0.3, 6);
    }
    expect(memory.some((entry) => entry.content.includes("Fee conversion failed"))).toBe(true);
  }, 20_000);

  it("books NO shortfall when a converted leg's receipt is unmeasured", async () => {
    // Regression (discussion r4990058669): a confirmed conversion whose
    // transaction read returned null stayed `converted` with a known input, and
    // the aggregate priced only the measured subtotal. For a single $5 leg the
    // engine then debited the whole $5 as conversion loss even though the
    // received amount was unknown.
    const memory: RecordedMemory[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: runnerPool() },
        {
          hasWallet: () => true,
          getWalletAddress: () => "SyntheticWallet1111111111111111111111111111",
          getWalletBalanceUsd: () => Effect.succeed(10_000),
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                positionPubKey: "wiring-pos",
                poolAddress: POOL,
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPositions: () =>
            Effect.succeed([
              { id: "wiring-pos", poolAddress: POOL, lowerBinId: 4980, upperBinId: 5020 },
            ]),
          getPositionValueUsd: () => Effect.succeed(100),
          getClaimableFeesUsd: () => Effect.succeed(5),
          claimFees: () =>
            Effect.succeed({
              feeX: 150,
              feeY: 300,
              platformFeeX: 0,
              platformFeeY: 0,
              netFeeX: 100,
              netFeeY: 200,
              txSignature: "claim-tx",
              netFeesUsd: 5,
            }),
          claimRewards: () =>
            Effect.succeed({
              skipped: true,
              skipReason: "no pending rewards",
              rewards: [],
              txSignatures: [],
            }),
          convertClaimedFees: (_poolAddress, destination) =>
            Effect.succeed({
              destination,
              // Unknown aggregate: the swap CONFIRMED, but its receipt could not
              // be priced. The signature is kept; the value is not fabricated.
              outputAtomic: null,
              outputUsd: null,
              txSignatures: ["swap-unmeasured"],
              legResults: [
                {
                  mint: SOL_MINT,
                  amountAtomic: "100",
                  status: "converted" as const,
                  outputAtomic: null,
                  signature: "swap-unmeasured",
                  error: null,
                  inputUsd: 4.8,
                },
              ],
            }),
        },
      ),
      datapi: { getPoolData: () => Effect.succeed(runnerStats()) },
      memoryRecorded: memory,
      configOverrides: {
        ...defaultAppConfig({
          watchlistPools: [POOL],
          paperTrading: false,
          paperPortfolioUsd: 10_000,
          autoUpdate: false,
          // Claim once: the harvest must run, but a 1ms interval would repeat it
          // every 200ms cycle and multiply the booked fees.
          scanIntervalMs: 200,
          feeClaimIntervalMs: 60_000,
          autoCompoundFees: false,
          feeDestination: "accumulate-sol",
          harvestMinNetUsd: 0,
          harvestMaxCostPct: 10,
          harvestTxCostUsdEst: 0.001,
          maxOpenPositions: 5,
          maxPositionsPerPool: 2,
          minPoolTvlUsd: 10_000,
          jupiterTokenRiskEnabled: false,
          geckoTerminalEnabled: false,
          dexscreenerEnabled: false,
          defillamaEnabled: false,
          marketScanEnabled: false,
        }),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "wiring-pos",
          positionId: "wiring-pos",
          lastFeeClaimAt: 0,
          depositedUsd: 100,
          currentValueUsd: 100,
        }),
      );
      // Same fixed-window boundary as the fee-conversion-failure test above
      // (deliberately NOT runProgramCycle; see that test's comment).
      yield* Effect.raceFirst(program, Effect.sleep(1_000));
      const events = yield* db.getPositionEvents(POOL);
      const stored = yield* db.getPosition("wiring-pos");
      return { events, stored };
    });
    const { events, stored } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            events: ReadonlyArray<{ event: string; metadata: string | null }>;
            stored: { cumulativeFeesClaimedUsd: number } | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const accumulations = events.filter(
      (event) => event.metadata !== null && event.metadata.includes("fee_accumulation"),
    );
    expect(accumulations.length).toBeGreaterThan(0);
    for (const accumulation of accumulations) {
      // SAFETY: the engine writes this metadata as JSON and the filter above
      // matched its `kind` tag, so the shape asserted here is the contract
      // under test.
      const metadata = JSON.parse(accumulation.metadata!) as {
        kind: string;
        conversionShortfallUsd: number;
        outputAtomic: string | null;
      };
      expect(metadata.kind).toBe("fee_accumulation");
      // Unknown output ⇒ unknown shortfall: no fabricated $5 debit.
      expect(metadata.conversionShortfallUsd).toBe(0);
      expect(metadata.outputAtomic).toBeNull();
    }
    // The claim's booked fees are NOT clawed back on an unmeasured conversion.
    expect(stored?.cumulativeFeesClaimedUsd).toBeCloseTo(5, 6);
  }, 20_000);

  it("claims + converts to SOL when per-pool allocation headroom is exhausted", async () => {
    const destinations: string[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: runnerPool() },
        {
          hasWallet: () => true,
          getWalletAddress: () => "SyntheticWallet1111111111111111111111111111",
          getWalletBalanceUsd: () => Effect.succeed(10_000),
          getAllWalletPositions: () =>
            Effect.succeed([
              {
                positionPubKey: "wiring-pos",
                poolAddress: POOL,
                lowerBinId: 4980,
                upperBinId: 5020,
              },
            ]),
          getPositions: () =>
            Effect.succeed([
              { id: "wiring-pos", poolAddress: POOL, lowerBinId: 4980, upperBinId: 5020 },
            ]),
          getPositionValueUsd: () => Effect.succeed(100),
          getClaimableFeesUsd: () => Effect.succeed(5),
          claimFees: () =>
            Effect.succeed({
              feeX: 150,
              feeY: 300,
              platformFeeX: 0,
              platformFeeY: 0,
              netFeeX: 100,
              netFeeY: 200,
              txSignature: "claim-tx",
              netFeesUsd: 5,
            }),
          claimRewards: () =>
            Effect.succeed({
              skipped: true,
              skipReason: "no pending rewards",
              rewards: [],
              txSignatures: [],
            }),
          convertClaimedFees: (_poolAddress, destination) => {
            destinations.push(destination);
            return Effect.succeed({
              destination,
              outputAtomic: 2_000_000n,
              outputUsd: 5,
              txSignatures: ["swap-sol"],
              legResults: [],
            });
          },
        },
      ),
      datapi: { getPoolData: () => Effect.succeed(runnerStats()) },
      configOverrides: {
        ...defaultAppConfig({
          watchlistPools: [POOL],
          paperTrading: false,
          paperPortfolioUsd: 10_000,
          autoUpdate: false,
          scanIntervalMs: 200,
          feeClaimIntervalMs: 1,
          autoCompoundFees: true,
          feeDestination: "compound",
          harvestMinNetUsd: 0,
          harvestMaxCostPct: 10,
          harvestTxCostUsdEst: 0.001,
          maxOpenPositions: 5,
          maxPositionsPerPool: 2,
          minPoolTvlUsd: 10_000,
          // Allocation cap disabled -> zero compound headroom by definition;
          // the claim must still happen and accumulate SOL.
          maxPerPoolAllocationPct: 0,
          jupiterTokenRiskEnabled: false,
          geckoTerminalEnabled: false,
          dexscreenerEnabled: false,
          defillamaEnabled: false,
          marketScanEnabled: false,
        }),
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "wiring-pos",
          positionId: "wiring-pos",
          lastFeeClaimAt: 0,
          depositedUsd: 100,
          currentValueUsd: 100,
        }),
      );
      yield* Effect.raceFirst(program, Effect.sleep(1_000));
      const events = yield* db.getPositionEvents(POOL);
      const stored = yield* db.getPosition("wiring-pos");
      return { events, stored };
    });
    const { events, stored } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            events: ReadonlyArray<{ event: string; metadata: string | null }>;
            stored: { cumulativeFeesClaimedUsd: number } | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(stored?.cumulativeFeesClaimedUsd).toBeGreaterThan(0);
    expect(destinations).toContain("accumulate-sol");
    expect(
      events.some(
        (event) =>
          event.metadata !== null &&
          event.metadata.includes('"kind":"fee_accumulation"') &&
          event.metadata.includes('"destination":"accumulate-sol"'),
      ),
    ).toBe(true);
    expect(events.some((event) => event.event === "COMPOUND")).toBe(false);
  }, 20_000);
});

describe("fee conversion shortfall kernel", () => {
  const convertedLeg = { status: "converted" as const, inputUsd: 4.8 };
  const failedLeg = { status: "failed" as const, inputUsd: 0.2 };

  it("books the full claim-time gap when every leg converted", () => {
    expect(
      feeConversionShortfallUsd({
        outputUsd: 4.5,
        bookedNetFeesUsd: 5,
        legs: [convertedLeg, { status: "converted", inputUsd: 0.2 }],
      }),
    ).toBeCloseTo(0.5, 6);
  });

  it("excludes a failed leg from the book side (tokens stay in the wallet)", () => {
    expect(
      feeConversionShortfallUsd({
        outputUsd: 4.5,
        bookedNetFeesUsd: 5,
        legs: [convertedLeg, failedLeg],
      }),
    ).toBeCloseTo(0.3, 6);
  });

  it("counts a same-mint skipped leg as converted (it contributed output)", () => {
    expect(
      feeConversionShortfallUsd({
        outputUsd: 4.5,
        bookedNetFeesUsd: 5,
        legs: [convertedLeg, { status: "skipped", inputUsd: 0.6 }, failedLeg],
      }),
    ).toBeCloseTo(0.9, 6);
  });

  it("never overstates when a non-failed leg cannot be priced", () => {
    expect(
      feeConversionShortfallUsd({
        outputUsd: 4.5,
        bookedNetFeesUsd: 5,
        legs: [{ status: "converted", inputUsd: null }, failedLeg],
      }),
    ).toBe(0);
  });

  it("stays silent on unknown output or a converted value above the book", () => {
    expect(
      feeConversionShortfallUsd({ outputUsd: null, bookedNetFeesUsd: 5, legs: [failedLeg] }),
    ).toBe(0);
    expect(
      feeConversionShortfallUsd({ outputUsd: 6, bookedNetFeesUsd: 5, legs: [convertedLeg] }),
    ).toBe(0);
    expect(
      feeConversionShortfallUsd({ outputUsd: Number.NaN, bookedNetFeesUsd: 5, legs: [failedLeg] }),
    ).toBe(0);
  });

  it("books converted legs on ONE basis whichever sibling leg fails", () => {
    // Same converted leg, same output: the debit must not depend on whether a
    // sibling failed (the old code switched to the claim-time total only then).
    const x = { status: "converted" as const, inputUsd: 4 };
    const y = { status: "converted" as const, inputUsd: 1 };
    const yFailed = { status: "failed" as const, inputUsd: 1 };
    const partial = feeConversionShortfallUsd({
      outputUsd: 3.5,
      bookedNetFeesUsd: 5,
      legs: [x, yFailed],
    });
    const allConverted = feeConversionShortfallUsd({
      outputUsd: 3.5,
      bookedNetFeesUsd: 5,
      legs: [x, y],
    });
    expect(partial).toBeCloseTo(0.5, 6);
    expect(allConverted).toBeCloseTo(1.5, 6);
    // The converted-leg basis is conversion-time USD, not the claim-time total:
    // a claim-time book of 6 would debit 2.5 on the same output.
    expect(
      feeConversionShortfallUsd({
        outputUsd: 3.5,
        bookedNetFeesUsd: 6,
        legs: [x, yFailed],
      }),
    ).toBeCloseTo(0.5, 6);
  });

  it("falls back to the claim-time total when the adapter reports no legs", () => {
    expect(
      feeConversionShortfallUsd({ outputUsd: 4.5, bookedNetFeesUsd: 5, legs: [] }),
    ).toBeCloseTo(0.5, 6);
  });

  it("excludes a passthrough leg from both sides of the shortfall identity", () => {
    // Regression (discussion r4989862909): a leg whose mint already IS the
    // destination never swaps, but its pre-swap mark was booked while its
    // atomics were priced again at a later mark — price drift on tokens still
    // held in the wallet became a fabricated conversion debit.
    const passthrough = { status: "converted" as const, inputUsd: 2, passthrough: true };
    expect(
      feeConversionShortfallUsd({
        outputUsd: 4.5,
        bookedNetFeesUsd: 6.5,
        legs: [convertedLeg, passthrough],
      }),
    ).toBeCloseTo(0.3, 6);
    // The passthrough leg's input is NOT in the book even when the output mark
    // moves: the debit changes only by the swapped leg's own shortfall.
    expect(
      feeConversionShortfallUsd({
        outputUsd: 4,
        bookedNetFeesUsd: 6.5,
        legs: [convertedLeg, passthrough],
      }),
    ).toBeCloseTo(0.8, 6);
  });
});
