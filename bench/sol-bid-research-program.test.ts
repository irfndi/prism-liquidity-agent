import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import {
  AuditService,
  DbService,
  type DiscoveredPool,
  type MeteoraDatapiApi,
} from "../engine/services.js";
import type { AppConfig } from "../engine/config-service.js";
import type { PositionRecord } from "../engine/db-service.js";
import { paperClmmMarkDetailsUsd, paperClmmMarkUsd } from "../engine/pnl.js";
import { resolveSolBidBand } from "../engine/sol-bid-research.js";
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

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MEME = "FakeSolBidMeme11111111111111111111111111111";
const POOL = "SolBidResearchPool1111111111111111111111111";
const BIN_STEP_SEEDED = 500; // keeps the 71% band under the test risk width cap
const SEEDED_ACTIVE = 5_000;

function seededBand() {
  const band = resolveSolBidBand({
    binStep: BIN_STEP_SEEDED,
    depthPct: 0.71,
    maxWidthBins: 201,
  });
  if (!band.feasible) throw new Error("seeded research band unexpectedly infeasible");
  return band;
}

/** A paper SOL deep-bid position seeded exactly as the research lane opens it. */
function researchPosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
  const band = seededBand();
  const base = makePosition({
    positionId: "paper-sol-bid-research-1",
    poolAddress: POOL,
    positionPubKey: null,
    depositedUsd: 100,
    currentValueUsd: 100,
    positionMode: "launch",
    launchRunner: true,
    launchRunnerSteps: 0,
    launchRunnerAnchorPrice: 1,
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    entryPriceUsd: 1,
    entryAmountXUsd: 0,
    entryAmountYUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    entrySolPriceUsd: 150,
    timestamp: Date.now() - 60_000,
    ...overrides,
  });
  base.activeBinId = SEEDED_ACTIVE;
  base.lowerBinId = SEEDED_ACTIVE - band.binCount;
  base.upperBinId = SEEDED_ACTIVE - 1;
  base.valuationAnchorPriceUsd = 1;
  base.valuationAnchorBinId = SEEDED_ACTIVE;
  base.valuationAnchorValueUsd = 100;
  base.valuationAnchorQuotePriceUsd = 150;
  return base;
}

function seededPool(overrides: Partial<ReturnType<typeof makePool>> = {}) {
  return makePool({
    address: POOL,
    tokenX: MEME,
    tokenY: SOL,
    tokenXSymbol: "MEME",
    tokenYSymbol: "SOL",
    binStep: BIN_STEP_SEEDED,
    activeBinId: 5_100,
    currentPrice: 1,
    tvlUsd: 200_000,
    volume24hUsd: 40_000,
    fees24hUsd: 400,
    ...overrides,
  });
}

const RESEARCH_CONFIG: Partial<AppConfig> = {
  watchlistPools: [POOL],
  paperTrading: true,
  solBidResearchEnabled: true,
  solBidResearchDepthPct: 0.71,
  solBidResearchExitSwapCostPct: 0.03,
  paperPortfolioUsd: 300,
  launchScanEnabled: false,
  launchExecutionEnabled: false,
  launchRunnerModeEnabled: true,
  runnerChaseUpEnabled: true,
  runnerChaseUpEveryBins: 1,
  runnerRelistAboveEnabled: false,
  launchRunnerScaleInEnabled: false,
  launchWinnerScaleInEnabled: false,
  launchTimeboxHours: 1,
  launchVolumeDecayExitPct: 0.25,
  launchRunnerDrawdownPct: 0.25,
  maxOpenPositions: 3,
  maxPositionsPerPool: 1,
  maxRebalanceRangeBins: 200,
  enableSnapshotCapture: true,
};

async function runOnce(
  layer: ReturnType<typeof makeTestLayer>,
  seed?: PositionRecord,
): Promise<{ decisions: ReadonlyArray<DecisionRow>; positions: PositionRecord[] }> {
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (seed !== undefined) yield* db.savePosition(seed);
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return {
      decisions: yield* audit.getRecentDecisions(100),
      positions: yield* db.getAllPositions(),
    };
  });
  return Effect.runPromise(
    asOwner<
      Effect.Effect<
        { decisions: ReadonlyArray<DecisionRow>; positions: PositionRecord[] },
        Error,
        never
      >
    >(Effect.provide(test, layer)),
  );
}

function launchDiscoveredPool(quoteMint: string, quoteSymbol: string): DiscoveredPool {
  const now = Date.now();
  return {
    address: POOL,
    tvlUsd: 300_000,
    volume24hUsd: 900_000,
    fees24hUsd: 2_400,
    apr: 60,
    binStep: 100,
    volume1hUsd: 100_000,
    feeYield1hPct: 5,
    baseFeePct: 2,
    createdAtMs: now - 3_600_000,
    tokenX: MEME,
    tokenY: quoteMint,
    tokenXSymbol: "MEME",
    tokenYSymbol: quoteSymbol,
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
  };
}

function launchDatapi(poolAddress: string, quoteSymbol: string): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === poolAddress
          ? makeDatapiStats({
              address: poolAddress,
              tvlUsd: 300_000,
              volume24hUsd: 900_000,
              fees24hUsd: 2_400,
              apr: 60,
              feeTvlRatio1h: 0.05,
              tokenXSymbol: "MEME",
              tokenYSymbol: quoteSymbol,
              tokenXVerified: true,
              tokenYVerified: true,
              tokenXFreezeAuthorityDisabled: true,
              tokenYFreezeAuthorityDisabled: true,
              tokenXPriceUsd: 1,
              tokenYPriceUsd: quoteSymbol === "SOL" ? 150 : 1,
            })
          : null,
      ),
  };
}

async function runLaunchEntry(
  quoteMint: string,
  quoteSymbol: string,
): Promise<{ decisions: ReadonlyArray<DecisionRow>; positions: PositionRecord[] }> {
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: MEME,
          tokenY: quoteMint,
          tokenXSymbol: "MEME",
          tokenYSymbol: quoteSymbol,
          binStep: 100,
          activeBinId: 5_000,
          currentPrice: 1,
          tvlUsd: 300_000,
          volume24hUsd: 900_000,
          fees24hUsd: 2_400,
          statsSource: "datapi",
        }),
      },
      { discoverHotPools: () => Effect.succeed([launchDiscoveredPool(quoteMint, quoteSymbol)]) },
    ),
    datapi: launchDatapi(POOL, quoteSymbol),
    configOverrides: {
      ...RESEARCH_CONFIG,
      paperPortfolioUsd: 300,
      launchScanEnabled: true,
      launchExecutionEnabled: true,
      launchPositionMaxSizeUsd: 100,
      launchMaxOpenPositions: 3,
      maxEntrySizeUsd: 500,
      maxEntrySizePct: 0.4,
      minEntrySizeUsd: 10,
      entrySizeFloorUsd: 10,
      launchScanTopK: 10,
      launchScanUniverseSize: 10,
    },
  });
  return runOnce(layer);
}

describe("SOL deep-bid research lane — paper program E2E", () => {
  it("opens a flat single-sided SOL-quoted deep bid in the launch/runner lane", async () => {
    const { decisions, positions } = await runLaunchEntry(SOL, "SOL");
    const enter = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "ENTER" && d.executed,
    );
    expect(enter, "expected an executed research ENTER").toBeDefined();
    expect(enter!.reasoning).toContain("[sol-bid-research");
    expect(enter!.reasoning).toContain("depth=71%");
    expect(enter!.reasoning).toContain("width=125 bins");
    expect(enter!.reasoning).toContain("live-infeasible>70");

    const band = resolveSolBidBand({ binStep: 100, depthPct: 0.71, maxWidthBins: 201 });
    expect(band.feasible).toBe(true);
    if (!band.feasible) return;
    expect(positions).toHaveLength(1);
    const pos = positions[0]!;
    expect(pos.positionMode).toBe("launch");
    expect(pos.launchRunner).toBe(true);
    expect(pos.entryAmountXUsd).toBe(0);
    expect(pos.entryAmountYUsd).toBe(100);
    expect(pos.lowerBinId).toBe(5_000 - band.binCount);
    expect(pos.upperBinId).toBe(4_999);
    expect(pos.valuationAnchorBinId).toBe(5_000);
    expect(pos.valuationAnchorPriceUsd).toBe(1);
    expect(pos.entryDistribution).toBe("spot");
  }, 15_000);

  it("rejects a non-SOL-quoted launch candidate with an audited reason", async () => {
    const { decisions, positions } = await runLaunchEntry(USDC, "USDC");
    expect(positions).toHaveLength(0);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    const rejection = decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "ENTER" &&
        d.reasoning.includes("[sol-bid-research]") &&
        d.reasoning.includes("is not SOL"),
    );
    expect(rejection, "non-SOL quote rejection must be audited").toBeDefined();
    expect(rejection!.executed).toBe(false);
  }, 15_000);

  it("reprices an unfilled aged bid upward instead of timebox-exiting it", async () => {
    const aged = researchPosition({
      timestamp: Date.now() - 2 * 3_600_000,
    });
    // A real first cycle already observed the bid out-of-range; keep that
    // persisted-style shape so the fill-proof window sees the first stint.
    aged.outOfRangeSince = aged.timestamp + 1_000;
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: seededPool({
          activeBinId: 5_100,
          currentPrice: Math.pow(1.05, 100),
        }),
      }),
      configOverrides: {
        ...RESEARCH_CONFIG,
        // launchTimeboxHours=1: aged 2h, an unfilled launch lifecycle would
        // timebox-exit if the research fill-gate were not in place.
        launchTimeboxHours: 1,
      },
    });
    const { decisions, positions } = await runOnce(layer, aged);
    expect(
      decisions.some((d) => d.action === "EXIT" && d.reasoning.includes("[launch-")),
      "unfilled research bid must not launch-lifecycle exit",
    ).toBe(false);
    const chase = decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "REBALANCE" &&
        d.reasoning.includes("[runner-chase-up]"),
    );
    expect(chase, "unfilled aged bid must chase upward").toBeDefined();
    expect(chase!.executed).toBe(true);
    const band = seededBand();
    const saved = positions.find((p) => p.positionId === "paper-sol-bid-research-1");
    expect(saved).toBeDefined();
    expect(saved!.lowerBinId).toBe(5_100 - band.binCount);
    expect(saved!.upperBinId).toBe(5_099);
    expect(saved!.valuationAnchorBinId).toBe(5_100);
    expect(saved!.currentValueUsd).toBeCloseTo(100, 6);
  }, 15_000);

  it("marks a filled paper bid by converting Y->X (inventory loss) and keeps it open", async () => {
    const position = researchPosition();
    const active = SEEDED_ACTIVE - 10; // inside the band
    const price = Math.pow(1.05, -10);
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: seededPool({ activeBinId: active, currentPrice: price }),
      }),
      configOverrides: RESEARCH_CONFIG,
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return {
        decisions: yield* audit.getRecentDecisions(100),
        saved: yield* db.getPosition(position.positionId),
      };
    });
    const { decisions, saved } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            saved: PositionRecord | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    expect(
      decisions.some((d) => d.action === "EXIT" && d.executed),
      "shallow filled bid (8.3% mark loss) should stay open",
    ).toBe(false);
    expect(saved).not.toBeNull();
    // The old outside-anchor fail-open left the mark at HODL $100; the
    // research fill model converts Y->X and marks ~$91.73 at -10 bins (5%/bin).
    expect(saved!.currentValueUsd).toBeLessThan(100);
    expect(saved!.currentValueUsd).toBeGreaterThan(85);
    expect(saved!.currentValueUsd).toBeCloseTo(91.727, 2);
  }, 15_000);

  it("exits a deeply filled bid on launch drawdown and debits only one exit swap leg on token X", async () => {
    const position = researchPosition();
    const active = SEEDED_ACTIVE - 20; // inside band; mark loss ~29% > 25% stop
    const price = Math.pow(1.05, -20);
    const layer = makeTestLayer({
      adapter: makeAdapter({
        [POOL]: seededPool({ activeBinId: active, currentPrice: price }),
      }),
      configOverrides: {
        ...RESEARCH_CONFIG,
        solBidResearchExitSwapCostPct: 0.1,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return {
        decisions: yield* audit.getRecentDecisions(100),
        closed: yield* db.getPosition(position.positionId),
      };
    });
    const { decisions, closed } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            closed: PositionRecord | null;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
    const exit = decisions.find(
      (d) => d.action === "EXIT" && d.executed && d.reasoning.includes("[launch-drawdown]"),
    );
    expect(exit, "filled deep bid must drawdown-exit").toBeDefined();
    expect(closed).not.toBeNull();
    expect(closed!.closedAt).not.toBeNull();
    expect(closed!.realizedPnlUsd).not.toBeNull();

    const markInput = {
      depositedUsd: 100,
      entryPriceUsd: 1,
      anchorBinId: SEEDED_ACTIVE,
      currentPrice: price,
      lowerBinId: position.lowerBinId,
      upperBinId: position.upperBinId,
      binStep: BIN_STEP_SEEDED,
      entryAmountXUsd: 0,
      entryAmountYUsd: 100,
      valuationAnchorPriceUsd: 1,
      valuationAnchorBinId: SEEDED_ACTIVE,
      valuationAnchorValueUsd: 100,
      valuationAnchorQuotePriceUsd: 150,
      allowSingleSidedOutsideAnchor: true,
    } as const;
    const expectedMark = paperClmmMarkUsd(markInput)!;
    const details = paperClmmMarkDetailsUsd(markInput)!;
    expect(expectedMark).toBeCloseTo(70.706, 2);
    expect(details.xLegUsd).toBeCloseTo(49.7, 0);
    // No fees accrued (non-datapi) and no rebalances: modeled close cost is
    // 0.10 * X-leg only + tiny tx/harvest, NOT a round-trip 2*swap*100.
    const realizedCloseCostUsd = expectedMark - 100 - closed!.realizedPnlUsd!;
    expect(realizedCloseCostUsd).toBeCloseTo(0.1 * details.xLegUsd + 2 * 0.001, 1);
    expect(realizedCloseCostUsd).toBeGreaterThan(4);
    expect(realizedCloseCostUsd).toBeLessThan(6);
  }, 15_000);
});
