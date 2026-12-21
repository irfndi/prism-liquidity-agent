import { describe, it, expect, vi } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import {
  AuditService,
  DbService,
  type MeteoraDatapiApi,
  type DiscoveredPool,
} from "../engine/services.js";
import type { PoolSnapshot } from "../engine/types.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AppConfig } from "../engine/config-service.js";
import {
  makePool,
  makeBinArray,
  makePosition,
  makeTestLayer,
  makeAdapter,
  makeDatapiStats,
  type DecisionRow,
  type RecordedMemory,
  asOwner,
  runProgramCycle,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

async function runCycles(
  layer: ReturnType<typeof makeTestLayer>,
  options: { fallbackMs?: number; cycles?: number } = {},
): Promise<ReadonlyArray<DecisionRow>> {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program, options);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(200);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

describe("phantom EXIT gating (Wave 2)", () => {
  const POOL = "PoolPhantomTvl111111111111111111111111111111";

  function previousSnapshot(): PoolSnapshot {
    return {
      poolAddress: POOL,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000, // → -40% vs current 60k (threshold 30%)
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      statsSource: "datapi",
      binArray: makeBinArray(),
    };
  }

  it("runs a held hot-window timebox EXIT after a safety rejection and suppresses hot ENTER", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 10_000 }) }),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, isBlacklisted: true })),
      },
      configOverrides: {
        watchlistPools: [POOL],
        hotWindowEnabled: true,
        hotWindowHoldMaxMs: 60_000,
        minPoolTvlUsd: 50_000,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionMode: "hot-window",
          timestamp: Date.now() - 120_000,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
    const exits = decisions.filter((d) => d.action === "EXIT" && d.executed);
    expect(exits).toHaveLength(1);
    expect(exits[0]?.reasoning).toContain("[hot-window:");
    expect(decisions.some((d) => d.reasoning.includes("[safety]"))).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it.each([false, true])(
    "routes a hot-window entry through execution and respects cooldown=%s",
    async (cooldown) => {
      const layer = makeTestLayer({
        adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
        datapi: {
          getPoolData: () =>
            Effect.succeed(
              makeDatapiStats({
                address: POOL,
                tvlUsd: 5_000,
                feeTvlRatio1h: 2,
              }),
            ),
        },
        configOverrides: {
          watchlistPools: [POOL],
          hotWindowEnabled: true,
          hotWindowEntrySizeUsd: 30,
          minPoolTvlUsd: 50_000,
          paperPortfolioUsd: 10_000,
        },
      });
      const test = Effect.gen(function* () {
        const db = yield* DbService;
        if (cooldown)
          yield* db.setPoolCooldown({
            poolAddress: POOL,
            cooldownUntil: Date.now() + 3_600_000,
            reason: "pool-pnl-kill-switch",
            consecutiveOorExits: 0,
          });
        yield* runProgramCycle(program);
        const trips = yield* db.getMetadata(`hot_trips:${new Date().toISOString().slice(0, 10)}`);
        expect(Number(trips)).toBe(cooldown ? 0 : 1);
        const audit = yield* AuditService;
        return yield* audit.getRecentDecisions(50);
      });
      const decisions = await Effect.runPromise(
        asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(
          Effect.provide(test, layer),
        ),
      );
      expect(decisions.filter((d) => d.action === "ENTER" && d.executed)).toHaveLength(
        cooldown ? 0 : 1,
      );
      if (cooldown)
        expect(decisions.some((d) => d.reasoning.includes("[cooldown-gate]"))).toBe(true);
    },
    15_000,
  );

  it("skips a hot-window ENTER below MIN_ENTRY_SIZE_USD via the shared tail (AX-X)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: POOL,
              tvlUsd: 5_000,
              feeTvlRatio1h: 2,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        hotWindowEnabled: true,
        hotWindowEntrySizeUsd: 30,
        minPoolTvlUsd: 50_000,
        paperPortfolioUsd: 10_000,
        // Hot ticket is $30 — below the $50 minimum.
        minEntrySizeUsd: 50,
      },
    });
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
    expect(decisions.some((d) => d.reasoning.includes("[min-ticket]"))).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("does NOT record an EXIT for a positionless pool whose TVL dropped", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 60_000 }) }),
      configOverrides: { watchlistPools: [POOL], tvlDropExitPct: 0.3 },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveSnapshot(previousSnapshot());
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      const evolutionCount = yield* db
        .getMetadata("threshold_evolution_count")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { decisions, evolutionCount };
    });
    const { decisions, evolutionCount } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { decisions: ReadonlyArray<DecisionRow>; evolutionCount: string | null },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    const exits = decisions.filter((d) => d.poolAddress === POOL && d.action === "EXIT");
    expect(
      exits,
      `phantom EXIT recorded for positionless pool: ${stringifySafe(exits)}`,
    ).toHaveLength(0);
    expect(evolutionCount === null || evolutionCount === "0").toBe(true);
  }, 15_000);

  it("DOES record an EXIT for a held pool whose TVL dropped (control)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 60_000 }) }),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, tvlUsd: 60_000 })),
      },
      configOverrides: { watchlistPools: [POOL], tvlDropExitPct: 0.3 },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ poolAddress: POOL, depositedUsd: 1_000, currentValueUsd: 1_000 }),
      );
      yield* db.saveSnapshot(previousSnapshot());
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );

    const tvlExit = decisions.find(
      (d) => d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("TVL dropped"),
    );
    expect(tvlExit, "held pool with a TVL drop must still EXIT").toBeDefined();
  }, 15_000);

  it("executes a protective EXIT when TVL falls below the entry pre-filter", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 10_000 }) }),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, tvlUsd: 10_000 })),
      },
      configOverrides: { watchlistPools: [POOL], tvlDropExitPct: 0.3, minPoolTvlUsd: 50_000 },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(makePosition({ poolAddress: POOL }));
      yield* db.saveSnapshot(previousSnapshot());
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
    expect(decisions.some((d) => d.action === "EXIT" && d.executed)).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("does NOT set a pool cooldown for a low-yield phantom EXIT (no position)", async () => {
    const layer = makeTestLayer({
      // fees24hUsd 1 → fee/IL far below 0.5
      adapter: makeAdapter({
        [POOL]: makePool({ address: POOL, tvlUsd: 100_000, fees24hUsd: 1 }),
      }),
      configOverrides: { watchlistPools: [POOL] },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      const db = yield* DbService;
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { decisions, cooldown };
    });
    const { decisions, cooldown } = await Effect.runPromise(
      asOwner<
        Effect.Effect<{ decisions: ReadonlyArray<DecisionRow>; cooldown: unknown }, Error, never>
      >(Effect.provide(test, layer)),
    );

    const exits = decisions.filter((d) => d.poolAddress === POOL && d.action === "EXIT");
    expect(
      exits,
      `phantom low-yield EXIT recorded for positionless pool: ${stringifySafe(exits)}`,
    ).toHaveLength(0);
    expect(cooldown, `phantom EXIT set a pool cooldown: ${stringifySafe(cooldown)}`).toBeNull();
  }, 15_000);
});

describe("portfolio value math (Wave 2)", () => {
  const POOL_HELD = "PoolHeld111111111111111111111111111111111";
  const POOL_NEW = "PoolNew1111111111111111111111111111111111";

  it("computes the ENTER drawdown gate against wallet + open positions", async () => {
    // Paper seed: $1,050 initial equity, with $950 already deployed → $100
    // liquid cash. The open position is now worth ~$902 (drifted 2 bins off
    // center) → unrealized PnL ≈ -$47.50. Against cash-only "$100" that is a
    // 47% drawdown (ENTER blocked); against cash + position value it is ~4.7%.
    const adapter = makeAdapter({
      [POOL_HELD]: makePool({ address: POOL_HELD, activeBinId: 5002, fees24hUsd: 100 }),
      [POOL_NEW]: makePool({ address: POOL_NEW }),
    });
    const datapi: MeteoraDatapiApi = {
      getPoolData: (addr: string) =>
        Effect.succeed(addr === POOL_NEW ? makeDatapiStats({ address: POOL_NEW }) : null),
    };
    const layer = makeTestLayer({
      adapter,
      datapi,
      configOverrides: {
        watchlistPools: [POOL_HELD, POOL_NEW],
        paperPortfolioUsd: 1_050,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL_HELD,
          depositedUsd: 950,
          currentValueUsd: 950,
          lowerBinId: 4980,
          upperBinId: 5020,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );

    const enter = decisions.find((d) => d.poolAddress === POOL_NEW && d.action === "ENTER");
    expect(
      enter,
      `expected an ENTER decision for the strong pool, got: ${stringifySafe(decisions.map((d) => `${d.poolAddress}:${d.action}:${d.riskResult.reason}`))}`,
    ).toBeDefined();
    expect(
      enter!.riskResult.approved,
      `ENTER wrongly rejected — drawdown gate must use wallet+positions, got: ${enter!.riskResult.reason}`,
    ).toBe(true);
  }, 15_000);
});

describe("HOLD decisions skip risk evaluation (Wave 2)", () => {
  const POOL = "PoolQuiet1111111111111111111111111111111111";

  it("produces no risk-rejection audit rows and no warning memories over multiple cycles", async () => {
    const recordedMemory: RecordedMemory[] = [];
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      memoryRecorded: recordedMemory,
      configOverrides: {
        watchlistPools: [POOL],
        scanIntervalMs: 300, // several cycles inside the 1.2s race window
      },
    });

    const decisions = await runCycles(layer, { cycles: 3, fallbackMs: 1_200 });
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    expect(forPool.length, "expected at least one decision for the quiet pool").toBeGreaterThan(0);

    const rejectedHolds = forPool.filter(
      (d) => d.action === "HOLD" && d.riskResult.approved === false,
    );
    expect(
      rejectedHolds,
      `HOLD decisions were risk-rejected: ${stringifySafe(rejectedHolds.map((d) => d.riskResult.reason))}`,
    ).toHaveLength(0);

    const warnings = recordedMemory.filter((m) => m.category === "warning");
    expect(
      warnings,
      `warning memories written for HOLD rejections: ${stringifySafe(warnings)}`,
    ).toHaveLength(0);
  }, 15_000);
});

describe("pool snapshot retention (Wave 2)", () => {
  const POOL = "PoolRetention11111111111111111111111111111";

  it("prunes snapshots older than the retention window and keeps recent ones", async () => {
    const now = Date.now();
    const layer = makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL }) }),
      configOverrides: { watchlistPools: [POOL] },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.saveSnapshot({
        poolAddress: POOL,
        timestamp: now - 30 * 86_400_000, // 30 days old — beyond the 14d default
        activeBinId: 5000,
        tvlUsd: 90_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 60,
        currentPrice: 150,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: makeBinArray(),
      });
      yield* runProgramCycle(program);
      const oldRows = yield* db.getSnapshots(POOL, 0, now - 14 * 86_400_000);
      const recentRows = yield* db.getSnapshots(POOL, now - 14 * 86_400_000, now + 60_000);
      return { oldRows, recentRows };
    });
    const { oldRows, recentRows } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { oldRows: ReadonlyArray<PoolSnapshot>; recentRows: ReadonlyArray<PoolSnapshot> },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(oldRows, "30-day-old snapshot was not pruned").toHaveLength(0);
    expect(recentRows.length, "fresh per-cycle snapshot must be retained").toBeGreaterThan(0);
  }, 15_000);
});

describe("runner scale-in wiring (Heart Attack step 2)", () => {
  const POOL = "ScaleInPool111111111111111111111111111111111111";

  it("re-anchors the band and top-ups via the atomic rebalance when the price falls a step", async () => {
    const rebalanceSpy = vi.fn(() =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    );
    // Base-X / quote-Y orientation with a NON-USDC quote: the dip band is
    // wholly below market, so the SDK deposits token Y only — a top-up
    // sized in token X (the old bug) added zero liquidity. Using USDC as
    // tokenX masked this because X happened to be the quote leg.
    const MEME_MINT = "ScaleInMeme1111111111111111111111111111111111";
    const QUOTE_MINT = "ScaleInQuote111111111111111111111111111111111";
    const adapter = makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: MEME_MINT,
          tokenXSymbol: "MEME",
          tokenY: QUOTE_MINT,
          tokenYSymbol: "QUOTE",
          tokenYPriceUsd: 2,
          currentPrice: 93,
          tvlUsd: 500_000,
        }),
      },
      {
        rebalancePosition: rebalanceSpy,
        hasWallet: () => true,
        // Quote-Y top-up priced live at $2 (no SOL leg — the SOL batch
        // gate only applies to SOL legs).
        getTokenPrices: () => Effect.succeed({ [QUOTE_MINT]: 2, [MEME_MINT]: 0.5 }),
        getTokenDecimals: () => Effect.succeed(6),
      },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        launchRunnerModeEnabled: true,
        launchRunnerScaleInEnabled: true,
        launchRunnerScaleInStepPct: 0.05,
        launchRunnerScaleInSizePct: 0.25,
        launchPositionMaxSizeUsd: 100,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      const position = makePosition({
        poolAddress: POOL,
        positionMode: "launch",
        launchRunner: true,
        launchRunnerAnchorPrice: 100,
        launchRunnerSteps: 0,
        positionPubKey: "mock-pos",
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        entryAmountXUsd: 0,
        entryAmountYUsd: 1_000,
      });
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      const saved = yield* db.getPosition(position.positionId);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      return { saved, decisions };
    });
    const { saved, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { saved: PositionRecord | null; decisions: ReadonlyArray<DecisionRow> },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // The rebalance fired with the dip-anchored range + a quote-only top-up:
    // dip 12% @ binStep 10 -> offset -128 bins; width min(5, 127, 25) = 5.
    expect(rebalanceSpy).toHaveBeenCalledTimes(1);
    const [pool, pubkey, lower, upper, topUp] = asOwner<
      [string, string, number, number, { amountXAtomic: bigint; amountYAtomic: bigint }]
    >(rebalanceSpy.mock.calls[0]);
    expect(pool).toBe(POOL);
    expect(pubkey).toBe("mock-pos");
    expect(lower).toBe(5000 - 5 - 128);
    expect(upper).toBe(5000 + 5 - 128);
    // Below-market dip band: the top-up funds token Y only (SDK
    // depositOnlyY ignores amountX), sized in Y atomics.
    expect(topUp.amountXAtomic).toBe(0n);
    expect(topUp.amountYAtomic).toBeGreaterThan(0n);
    // topUp = min(0.25 x $10k wallet, pool headroom, $100 ceiling) = $100 ->
    // $100 / $2 x 1e6 = 50,000,000 quote atomic units.
    expect(topUp.amountYAtomic).toBe(50_000_000n);
    // The fresh capital is credited to the Y (quote) cost basis, not X.
    expect(saved?.entryAmountYUsd).toBe(1_100);
    expect(saved?.entryAmountXUsd).toBe(0);
    // The step is persisted: a restart cannot re-scale the position.
    expect(saved?.launchRunnerSteps).toBe(1);
    expect(saved?.launchRunnerAnchorPrice).toBe(93);
    const scaleIn = decisions.find((d) => d.reasoning.includes("[launch-scale-in]"));
    expect(scaleIn, "scale-in must be audited").toBeDefined();
  }, 15_000);

  it("never scale-ins a legacy mislabeled normal position (flag without launch mode)", async () => {
    // Rows stored before the provenance fix carry launchRunner=true for any
    // dip-offset entry (normal TA limit-proxy / TP-rearm included). The
    // runner gate requires proper launch/runner identity (flag AND launch
    // mode), so such a row must not emit [launch-scale-in] on a price step.
    const rebalanceSpy = vi.fn(() =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    );
    const adapter = makeAdapter(
      {
        [POOL]: makePool({ address: POOL, currentPrice: 93, tvlUsd: 500_000 }),
      },
      {
        rebalancePosition: rebalanceSpy,
        hasWallet: () => true,
        getTokenPrices: () => Effect.succeed({}),
        getTokenDecimals: () => Effect.succeed(6),
      },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        launchRunnerModeEnabled: true,
        launchRunnerScaleInEnabled: true,
        launchRunnerScaleInStepPct: 0.05,
        launchRunnerScaleInSizePct: 0.25,
        launchPositionMaxSizeUsd: 100,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      const position = makePosition({
        poolAddress: POOL,
        // Legacy mislabel: runner flag set, but this is a normal-lane row.
        launchRunner: true,
        launchRunnerAnchorPrice: 100,
        launchRunnerSteps: 0,
        positionPubKey: "mock-pos",
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
      });
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
    expect(decisions.some((d) => d.reasoning.includes("[launch-scale-in]"))).toBe(false);
    expect(rebalanceSpy).not.toHaveBeenCalled();
  }, 15_000);

  it("winner scale-in re-centers at market and funds BOTH legs of the straddling band (issue #600)", async () => {
    const rebalanceSpy = vi.fn(() =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    );
    const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const FAKE_MINT = "FakeToken1111111111111111111111111111111111";
    const adapter = makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: USDC_MINT,
          tokenXSymbol: "USDC",
          tokenY: FAKE_MINT,
          tokenYSymbol: "FAKE",
          currentPrice: 106,
          tvlUsd: 500_000,
        }),
      },
      {
        rebalancePosition: rebalanceSpy,
        hasWallet: () => true,
        // Verified $1,100 mark: winner scale-in requires positive equity.
        getPositionValueUsd: (_pool: string, pubkey: string) =>
          Effect.succeed(pubkey === "mock-pos" ? 1_100 : null),
        getTokenPrices: () => Effect.succeed({ [USDC_MINT]: 1, [FAKE_MINT]: 2 }),
        getTokenDecimals: () => Effect.succeed(6),
      },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        launchRunnerModeEnabled: true,
        launchRunnerScaleInEnabled: false,
        launchWinnerScaleInEnabled: true,
        launchRunnerScaleInStepPct: 0.05,
        launchRunnerScaleInSizePct: 0.25,
        launchPositionMaxSizeUsd: 100,
        launchTakeProfitPct: 0,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      const position = makePosition({
        poolAddress: POOL,
        positionMode: "launch",
        launchRunner: true,
        launchRunnerAnchorPrice: 100,
        launchRunnerSteps: 0,
        positionPubKey: "mock-pos",
        depositedUsd: 1_000,
        currentValueUsd: 1_100,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
      });
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      return yield* db.getPosition(position.positionId);
    });
    const saved = await Effect.runPromise(
      asOwner<Effect.Effect<PositionRecord | null, Error, never>>(Effect.provide(test, layer)),
    );

    expect(rebalanceSpy).toHaveBeenCalledTimes(1);
    const [, , lower, upper, topUp] = asOwner<
      [string, string, number, number, { amountXAtomic: bigint; amountYAtomic: bigint }]
    >(rebalanceSpy.mock.calls[0]);
    // Centered at market with the width-1 winner band: it straddles the
    // active bin, so the SDK consumes Y on the bid side and X on the ask
    // side — the $100 top-up splits $50/$50 across both legs.
    expect(lower).toBe(5000 - 1);
    expect(upper).toBe(5000 + 1);
    expect(topUp.amountXAtomic).toBe(50_000_000n);
    expect(topUp.amountYAtomic).toBe(25_000_000n);
    expect(saved?.entryAmountXUsd).toBe(550);
    expect(saved?.entryAmountYUsd).toBe(550);
    expect(saved?.launchRunnerSteps).toBe(1);
    expect(saved?.launchRunnerAnchorPrice).toBe(106);
  }, 15_000);
});

describe("runner chase-up + relist wiring (flag-gated, default OFF)", () => {
  const POOL = "ChasePool11111111111111111111111111111111111111111";
  // Realistic launch-pool orientation: base/memecoin X, quote SOL Y (the
  // dip band deposits Y; a filled band acquires X).
  const CHASE_MEME = "FakeToken1111111111111111111111111111111111";
  const CHASE_SOL = "So11111111111111111111111111111111111111112";

  function dipPosition(feesClaimed: number): PositionRecord {
    const position = makePosition({
      poolAddress: POOL,
      positionMode: "launch",
      launchRunner: true,
      launchRunnerAnchorPrice: 150,
      launchRunnerSteps: 0,
      depositedUsd: 1_000,
      currentValueUsd: 1_000,
      entryAmountXUsd: 0,
      entryAmountYUsd: 1_000,
      cumulativeFeesClaimedUsd: feesClaimed,
      timestamp: Date.now(),
    });
    // makePosition hardcodes the centred defaults; set the dip band + anchor
    // the chase lane reads (anchor 4900, band wholly below the 5000 print).
    position.lowerBinId = 4_872;
    position.upperBinId = 4_882;
    position.valuationAnchorBinId = 4_900;
    return position;
  }

  function chaseLayer(overrides: Partial<AppConfig> = {}) {
    return makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          tokenX: CHASE_MEME,
          tokenY: CHASE_SOL,
          tokenXSymbol: "MEME",
          tokenYSymbol: "SOL",
          activeBinId: 5_000,
          binStep: 10,
          tvlUsd: 500_000,
        }),
      }),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: true,
        launchRunnerModeEnabled: true,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
        runnerChaseUpEnabled: true,
        runnerRelistAboveEnabled: true,
        ...overrides,
      },
    });
  }

  async function runWithPosition(
    layer: ReturnType<typeof makeTestLayer>,
    position: PositionRecord,
  ) {
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      const saved = yield* db.getPosition(position.positionId);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      return { saved, decisions };
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          { saved: PositionRecord | null; decisions: ReadonlyArray<DecisionRow> },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
  }

  it("chases an unfilled paper dip band up below market (interval-exempt)", async () => {
    const { saved, decisions } = await runWithPosition(chaseLayer(), dipPosition(0));
    const chased = decisions.find((d) => d.reasoning.includes("[runner-chase-up]"));
    expect(chased, "chase-up must be audited").toBeDefined();
    expect(chased?.executed).toBe(true);
    // dip 12% @ binStep 10 -> offset -128; width 5: [4867, 4877] at active 5000.
    expect(saved?.lowerBinId).toBe(4_867);
    expect(saved?.upperBinId).toBe(4_877);
    expect(saved?.valuationAnchorBinId).toBe(5_000);
  }, 15_000);

  it("never chases once fees prove a fill — relists above market instead (paper)", async () => {
    const { saved, decisions } = await runWithPosition(chaseLayer(), dipPosition(2.5));
    expect(decisions.some((d) => d.reasoning.includes("[runner-chase-up]"))).toBe(false);
    const relisted = decisions.find((d) => d.reasoning.includes("[runner-relist]"));
    expect(relisted, "relist must be audited").toBeDefined();
    expect(relisted?.executed).toBe(true);
    // Wholly above the active bin: lower 5006, upper 5016 (width 5).
    expect(saved?.lowerBinId).toBe(5_006);
    expect(saved?.upperBinId).toBe(5_016);
    // Valuation anchor sits at the relisted range's lower edge (inside the
    // range, price derived by bin offset) so the CLMM paper mark prices the
    // flipped holdings instead of falling back to HODL on the original legs.
    expect(saved?.valuationAnchorBinId).toBe(5_006);
    expect(saved?.valuationAnchorPriceUsd).toBeCloseTo(150 * Math.pow(1.001, 6), 6);
    // Original entry legs stay untouched (cost basis / HODL reporting).
    expect(saved?.entryAmountXUsd).toBe(0);
    expect(saved?.entryAmountYUsd).toBe(1_000);
  }, 15_000);

  it("stays off by default: no chase/relist decisions with the flags unset", async () => {
    const layer = chaseLayer({ runnerChaseUpEnabled: false, runnerRelistAboveEnabled: false });
    const { saved, decisions } = await runWithPosition(layer, dipPosition(0));
    expect(decisions.some((d) => d.reasoning.includes("[runner-chase-up]"))).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[runner-relist]"))).toBe(false);
    expect(saved?.lowerBinId).toBe(4_872);
  }, 15_000);

  it("a delayed first scan proves neither fork: no chase, and no relist without positive in-range evidence", async () => {
    const pos = dipPosition(0);
    // Entry 5h ago; the current OOR stint began long after entry (past the
    // 2-scan-interval first-stint window). That alone is NOT fill proof —
    // a delayed first scan (downtime/unscanned pool) looks identical. With
    // zero fees and no in-range snapshot, neither fork may fire.
    pos.timestamp = Date.now() - 5 * 3_600_000;
    pos.outOfRangeSince = Date.now() - 60_000;
    const { decisions } = await runWithPosition(chaseLayer(), pos);
    expect(decisions.some((d) => d.reasoning.includes("[runner-chase-up]"))).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[runner-relist]"))).toBe(false);
  }, 15_000);

  it("relists on positive snapshot evidence of an in-range scan, even with zero booked fees", async () => {
    const pos = dipPosition(0);
    const enteredAt = Date.now() - 5 * 3_600_000;
    pos.timestamp = enteredAt;
    pos.outOfRangeSince = Date.now() - 60_000;
    const testRun = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(pos);
      yield* db.saveSnapshot({
        poolAddress: POOL,
        timestamp: enteredAt + 600_000,
        activeBinId: 4_877, // inside the dip band [4872, 4882] at capture time
        tvlUsd: 100_000,
        volume24hUsd: 30_000,
        fees24hUsd: 300,
        apr: 60,
        currentPrice: 150,
        binStep: 10,
        tokenXSymbol: "SOL",
        tokenYSymbol: "USDC",
        binArray: makeBinArray(),
      });
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<DecisionRow[], Error, never>>(Effect.provide(testRun, chaseLayer())),
    );
    expect(decisions.some((d) => d.reasoning.includes("[runner-chase-up]"))).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[runner-relist]"))).toBe(true);
  }, 15_000);

  it("paper repositioning never reshapes a live-tracked row (pubkey guard)", async () => {
    const pos = dipPosition(0);
    pos.positionPubKey = "LivePubkey111111111111111111111111111111111";
    const { saved, decisions } = await runWithPosition(chaseLayer(), pos);
    expect(decisions.some((d) => d.reasoning.includes("[runner-chase-up]"))).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[runner-relist]"))).toBe(false);
    expect(saved?.lowerBinId).toBe(4_872);
  }, 15_000);

  it("live relist now relists the acquired X leg above market (forced side supported)", async () => {
    const rebalanceSpy = vi.fn(() =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    );
    const adapter = makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: CHASE_MEME,
          tokenY: CHASE_SOL,
          tokenXSymbol: "MEME",
          tokenYSymbol: "SOL",
          activeBinId: 5_000,
          binStep: 10,
          tvlUsd: 500_000,
        }),
      },
      { rebalancePosition: rebalanceSpy, hasWallet: () => true },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        launchRunnerModeEnabled: true,
        launchRunnerDipPct: 0.12,
        launchRunnerHalfWidthBins: 5,
        runnerChaseUpEnabled: true,
        runnerRelistAboveEnabled: true,
      },
    });
    const position = dipPosition(2.5);
    position.positionPubKey = "mock-pos";
    position.positionId = "mock-pos";
    const { decisions } = await runWithPosition(layer, position);
    expect(decisions.some((d) => d.reasoning.includes("[runner-relist]"))).toBe(true);
  }, 15_000);
});

describe("launch stale out-of-range no-fee exit", () => {
  const STALE_POOL = "LaunchStaleNoFeePool1111111111111111111111";
  const MINUTE_MS = 60_000;

  function staleDatapi(feeTvlRatio1h: number | null): MeteoraDatapiApi {
    return {
      getPoolData: (addr: string) =>
        Effect.succeed(
          addr === STALE_POOL
            ? makeDatapiStats({
                address: STALE_POOL,
                tvlUsd: 300_000,
                volume24hUsd: 900_000,
                fees24hUsd: 2_400,
                apr: 60,
                feeTvlRatio1h,
              })
            : null,
        ),
    };
  }

  function staleLayer(options: { datapi?: MeteoraDatapiApi } = {}) {
    const exitSpy = vi.fn(() => Effect.succeed({ txSignature: "mock-tx" }));
    const adapter = makeAdapter(
      {
        [STALE_POOL]: makePool({
          address: STALE_POOL,
          activeBinId: 5_000,
          binStep: 10,
          tvlUsd: 300_000,
          volume24hUsd: 900_000,
          fees24hUsd: 2_400,
          currentPrice: 150,
        }),
      },
      { hasWallet: () => true, exitPosition: exitSpy },
    );
    const layer = makeTestLayer({
      adapter,
      datapi: options.datapi ?? { getPoolData: () => Effect.succeed(null) },
      configOverrides: {
        watchlistPools: [STALE_POOL],
        paperTrading: false,
        maxOpenPositions: 1,
        launchTimeboxHours: 100,
        launchTakeProfitPct: 0,
        launchExitDrawdownPct: 0.99,
        launchRunnerDrawdownPct: 0.99,
        launchStaleExitMinutes: 20,
        maxPositionLossPct: 0,
        trailingStopPct: 0.99,
      } satisfies Partial<AppConfig>,
    });
    return { layer, exitSpy };
  }

  function stalePosition(overrides: Partial<PositionRecord> = {}): PositionRecord {
    return {
      ...makePosition({
        poolAddress: STALE_POOL,
        positionId: "launch-stale-no-fee-pos",
        positionPubKey: "mock-pos",
        positionMode: "launch",
        timestamp: Date.now() - 3_600_000,
        depositedUsd: 1_000,
        currentValueUsd: 1_000,
        highestValueUsd: 1_000,
        entryPriceUsd: 150,
        entryAmountXUsd: 500,
        entryAmountYUsd: 500,
        entrySolPriceUsd: 150,
      }),
      lowerBinId: 4_000,
      upperBinId: 4_500,
      outOfRangeSince: Date.now() - 25 * MINUTE_MS,
      ...overrides,
    };
  }

  async function runHeldStale(
    layer: ReturnType<typeof makeTestLayer>,
    position: PositionRecord,
  ): Promise<ReadonlyArray<DecisionRow>> {
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(position);
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(100);
    });
    return Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );
  }

  it("exits a held launch position after matured OOR with fresh datapi zero 1h fees", async () => {
    const { layer, exitSpy } = staleLayer({ datapi: staleDatapi(0) });
    const decisions = await runHeldStale(layer, stalePosition());
    const staleExit = decisions.find(
      (d) =>
        d.poolAddress === STALE_POOL &&
        d.action === "EXIT" &&
        d.reasoning.includes("[launch-stale-no-fee]"),
    );
    expect(staleExit, stringifySafe(decisions)).toBeDefined();
    expect(staleExit?.executed).toBe(true);
    expect(staleExit?.reasoning).toContain("out of range");
    expect(staleExit?.reasoning).toContain("$0.00");
    expect(exitSpy).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("holds a held launch position when measured 1h fees are healthy", async () => {
    const { layer, exitSpy } = staleLayer({ datapi: staleDatapi(1.5) });
    const decisions = await runHeldStale(layer, stalePosition());
    expect(
      decisions.some((d) => d.reasoning.includes("[launch-stale-no-fee]")),
      stringifySafe(decisions),
    ).toBe(false);
    expect(exitSpy).not.toHaveBeenCalled();
  }, 15_000);

  it("holds within the stale OOR grace even with zero measured fees", async () => {
    const { layer, exitSpy } = staleLayer({ datapi: staleDatapi(0) });
    const decisions = await runHeldStale(
      layer,
      stalePosition({ outOfRangeSince: Date.now() - 5 * MINUTE_MS }),
    );
    expect(
      decisions.some((d) => d.reasoning.includes("[launch-stale-no-fee]")),
      stringifySafe(decisions),
    ).toBe(false);
    expect(exitSpy).not.toHaveBeenCalled();
  }, 15_000);

  it("fails closed when 1h fees are unmeasured (no datapi)", async () => {
    const { layer, exitSpy } = staleLayer();
    const decisions = await runHeldStale(layer, stalePosition());
    expect(
      decisions.some((d) => d.reasoning.includes("[launch-stale-no-fee]")),
      stringifySafe(decisions),
    ).toBe(false);
    expect(exitSpy).not.toHaveBeenCalled();
  }, 15_000);
});

describe("launch pools never enter idle-redeploy (regression)", () => {
  it("launch pools never enter through the idle-redeploy pass even after a portfolio slot frees (regression)", async () => {
    const LAUNCH_POOL = "LaunchRedeployPool2222222222222222222222222222";
    const EXIT_POOL = "ExitFreesSlotPool11111111111111111111111111111";
    const FILLER_POOL = "FillerStaysPool1111111111111111111111111111111";
    const now = Date.now();
    // A gate-passing launch candidate: young, hot, safe legs, binStep 100.
    const discoveredPool: DiscoveredPool = {
      address: LAUNCH_POOL,
      tvlUsd: 300_000,
      volume24hUsd: 900_000,
      fees24hUsd: 2_400,
      apr: 60,
      binStep: 100,
      volume1hUsd: 100_000,
      feeYield1hPct: 5,
      baseFeePct: 2,
      createdAtMs: now - 3_600_000,
      tokenX: "So11111111111111111111111111111111111111112",
      tokenY: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tokenXVerified: true,
      tokenYVerified: true,
      tokenXFreezeDisabled: true,
      tokenYFreezeDisabled: true,
    };
    const enterSpy = vi.fn((_pool: string, _lower: number, _upper: number, size: number) =>
      Effect.succeed({
        positionPubKey: "mock-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: size / 2,
        amountYUsd: size / 2,
        entryOverheadUsd: 0,
      }),
    );
    const adapter = makeAdapter(
      {
        [LAUNCH_POOL]: makePool({ address: LAUNCH_POOL, binStep: 100, tvlUsd: 300_000 }),
        [EXIT_POOL]: makePool({ address: EXIT_POOL, tvlUsd: 60_000 }),
        [FILLER_POOL]: makePool({ address: FILLER_POOL, tvlUsd: 100_000 }),
      },
      {
        hasWallet: () => true,
        // A live ENTER must clear the SOL floor (MIN_SOL_FOR_ENTRY_LAMPORTS).
        getNativeSolBalance: () => Effect.succeed(2n ** 40n),
        // The idle-redeploy pass measures idle capital as LIVE USDC holdings —
        // $5k idle arms the pass (threshold 0), so the regression actually
        // exercises the redeploy queue.
        getWalletHoldings: () =>
          Effect.succeed(
            new Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>([
              [
                "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
                { amountAtomic: 5_000_000_000n, decimals: 6 },
              ],
            ]),
          ),
        getAllWalletPositions: () =>
          Effect.succeed([
            {
              positionPubKey: "exit-pos",
              poolAddress: EXIT_POOL,
              lowerBinId: 4980,
              upperBinId: 5020,
            },
            {
              positionPubKey: "filler-pos",
              poolAddress: FILLER_POOL,
              lowerBinId: 4980,
              upperBinId: 5020,
            },
          ]),
        discoverHotPools: () => Effect.succeed([discoveredPool]),
        enterPosition: enterSpy,
      },
    );
    // Measured stats (datapi) so the ENTER candidate gate's
    // volumeAuthenticityKnown requirement passes — a heuristic pool can
    // never enter by design.
    const datapi: MeteoraDatapiApi = {
      getPoolData: (addr: string) =>
        Effect.succeed(
          addr === LAUNCH_POOL
            ? makeDatapiStats({
                address: LAUNCH_POOL,
                tvlUsd: 300_000,
                volume24hUsd: 900_000,
                fees24hUsd: 2_400,
                apr: 60,
                feeTvlRatio1h: 0.05,
              })
            : null,
        ),
    };
    const layer = makeTestLayer({
      adapter,
      datapi,
      configOverrides: {
        // LAUNCH_POOL scans FIRST (portfolio full at 2/2 -> the launch
        // allocation rejects); EXIT_POOL is scanned later via the held-pool
        // merge, so its TVL-drop EXIT frees a slot AFTER the capture.
        watchlistPools: [LAUNCH_POOL, FILLER_POOL],
        paperTrading: false,
        idleRedeployEnabled: true,
        idleRedeployThresholdUsd: 0,
        idleRedeployMaxSizeUsd: 500,
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        // Portfolio full at 2/2 (EXIT_POOL + FILLER_POOL): the LAUNCH_POOL
        // entry is rejected at the allocation gate, then EXIT_POOL's TVL-drop
        // EXIT frees a slot before the redeploy pass runs — the exact window
        // where an unguarded capture would dispatch a standard entry.
        maxOpenPositions: 2,
        dustExitUsd: 2000,
        // Normal entries cap at $100 so the redeploy's widened size ($500)
        // exceeds the captured normalEntrySizeUsd and the pass proceeds.
        maxEntrySizeUsd: 100,
        solPriceUsd: 150,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // Portfolio full: one position on EXIT_POOL (will exit on the TVL
      // drop) + one on FILLER_POOL (stays). LAUNCH_POOL has none.
      yield* db.savePosition(
        makePosition({
          poolAddress: EXIT_POOL,
          positionPubKey: "exit-pos",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          lowerBinId: 4980,
          upperBinId: 5020,
        }),
      );
      yield* db.savePosition(
        makePosition({
          poolAddress: FILLER_POOL,
          positionPubKey: "filler-pos",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          lowerBinId: 4980,
          upperBinId: 5020,
        }),
      );
      // EXIT_POOL's position ($1k) is below the dust threshold ($2k): the
      // deterministic dust-cleanup EXIT fires, freeing a portfolio slot.
      yield* runProgramCycle(program);
      const positions = yield* db.getAllPositions();
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      return { positions, decisions };
    });
    const { positions, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { positions: PositionRecord[]; decisions: ReadonlyArray<DecisionRow> },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    // The regression: the pool must not be entered by the redeploy pass
    // after EXIT_POOL's exit freed a slot, because a redeploy decision
    // carries no positionMode (no launch timebox/decay/drawdown
    // protection). Under held-first cycle ordering (AX-X cycle budget) the
    // exits evaluate BEFORE the launch pool, so the slot is already free
    // when the launch lane itself dispatches — that entry carries the
    // launch lifecycle and is legitimate. The invariant is path-based:
    // no executed [idle-redeploy] ENTER may ever land on a launch pool.
    const redeployEnters = decisions.filter(
      (d) =>
        d.poolAddress === LAUNCH_POOL &&
        d.action === "ENTER" &&
        d.executed &&
        d.reasoning.includes("[idle-redeploy]"),
    );
    expect(redeployEnters.length, "the redeploy must never enter the launch pool").toBe(0);
    // At most one direct adapter entry (the protected launch dispatch).
    const launchEnterCalls = enterSpy.mock.calls.filter((c) => c[0] === LAUNCH_POOL);
    expect(launchEnterCalls.length).toBeLessThanOrEqual(1);
    const launchPositions = positions.filter((p) => p.poolAddress === LAUNCH_POOL);
    expect(
      launchPositions.every((p) => p.positionMode === "launch"),
      "any LAUNCH_POOL position must carry the launch lifecycle",
    ).toBe(true);
  }, 15_000);
});

// ─── Launch-lane edge cases: no exit-and-reenter, scale-in on exit, ─────────
// ─── wash-forensics gate, launch-cap boundary ───────────────────────────────

// A gate-passing launch candidate: young, hot, safe legs, binStep 100 (the
// exact shape the radar admits — proven by the idle-redeploy regression test).
function makeHotDiscoveredPool(address: string): DiscoveredPool {
  const now = Date.now();
  return {
    address,
    tvlUsd: 300_000,
    volume24hUsd: 900_000,
    fees24hUsd: 2_400,
    apr: 60,
    binStep: 100,
    volume1hUsd: 100_000,
    feeYield1hPct: 5,
    baseFeePct: 2,
    createdAtMs: now - 3_600_000,
    isBlacklisted: false,
    tokenX: "So11111111111111111111111111111111111111112",
    tokenY: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
  };
}

// Measured datapi stats so the launch ENTER candidate chain's
// volumeAuthenticityKnown requirement passes — a heuristic pool can never
// enter by design.
function makeHotDatapi(address: string): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === address
          ? makeDatapiStats({
              address,
              tvlUsd: 300_000,
              volume24hUsd: 900_000,
              fees24hUsd: 2_400,
              apr: 60,
              feeTvlRatio1h: 0.05,
            })
          : null,
      ),
  };
}

// makePosition hardcodes a fresh `timestamp`; the launch timebox exits on
// position AGE, so extend the helper locally (helpers.ts stays untouched).
function makeAgedPosition(
  ageMs: number,
  overrides: Parameters<typeof makePosition>[0] = {},
): PositionRecord {
  return { ...makePosition(overrides), timestamp: Date.now() - ageMs };
}

describe("no exit-and-reenter in one pass (launch lane)", () => {
  const POOL = "NoExitReenterPool11111111111111111111111111111";

  it("never emits an ENTER for a pool whose EXIT executed this cycle", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, binStep: 100, tvlUsd: 300_000 }) },
        { discoverHotPools: () => Effect.succeed([makeHotDiscoveredPool(POOL)]) },
      ),
      // Measured datapi stats: without them the ENTER candidate gate blocks
      // every entry by design, and the no-exit-and-reenter guard test would
      // pass vacuously (the pool could never ENTER regardless of the guard).
      datapi: makeHotDatapi(POOL),
      configOverrides: {
        watchlistPools: [POOL],
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        // The held $1k position is below the $2k dust threshold: the
        // deterministic dust EXIT fires this cycle. The pool is ALSO a
        // gate-passing launch candidate — with only this one position the
        // exit frees the slot, so an unguarded ENTER slot would approve the
        // re-entry; only the no-exit-and-reenter guard can stop it.
        dustExitUsd: 2_000,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ poolAddress: POOL, depositedUsd: 1_000, currentValueUsd: 1_000 }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );

    const exit = decisions.find(
      (d) =>
        d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[dust-cleanup]"),
    );
    expect(exit, "the dust EXIT must fire for the held position").toBeDefined();
    const enters = decisions.filter((d) => d.poolAddress === POOL && d.action === "ENTER");
    expect(
      enters,
      `no exit-and-reenter: a pool that exited this cycle must not ENTER in the same pass, got ${stringifySafe(enters)}`,
    ).toHaveLength(0);
  }, 15_000);

  it("skips a launch ENTER below MIN_ENTRY_SIZE_USD via the shared tail (AX-X)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, binStep: 100, tvlUsd: 300_000 }) },
        { discoverHotPools: () => Effect.succeed([makeHotDiscoveredPool(POOL)]) },
      ),
      datapi: makeHotDatapi(POOL),
      configOverrides: {
        watchlistPools: [POOL],
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        // Any launch ticket this fixture sizes is far below $100k.
        minEntrySizeUsd: 100_000,
      },
    });

    const test = Effect.gen(function* () {
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );

    expect(
      decisions.some((d) => d.poolAddress === POOL && d.reasoning.includes("[min-ticket]")),
      `expected an audited [min-ticket] skip, got ${stringifySafe(decisions)}`,
    ).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);

  it("arms the persisted pool cooldown after N consecutive priced losses (AX-X)", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, binStep: 100, tvlUsd: 300_000 }) },
        { discoverHotPools: () => Effect.succeed([makeHotDiscoveredPool(POOL)]) },
      ),
      datapi: makeHotDatapi(POOL),
      configOverrides: {
        watchlistPools: [POOL],
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        // Consecutive-loss breaker only (trailing-sum switch stays off).
        poolPnlKillSwitchMaxConsecLosses: 3,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      // Three consecutive priced losing closes on POOL (newest first by
      // closedAt): the streak must arm the persisted ENTER cooldown before
      // the pool loop runs, even with the trailing-sum switch disabled.
      for (const [index, agoMs] of [3_600_000, 7_200_000, 10_800_000].entries()) {
        yield* db.savePosition(
          makePosition({
            positionId: `closed-loser-${index}`,
            poolAddress: POOL,
            depositedUsd: 100,
            currentValueUsd: 95,
            closedAt: Date.now() - agoMs,
            realizedPnlUsd: -5,
          }),
        );
      }
      yield* runProgramCycle(program);
      const cooldown = yield* db.getPoolCooldown(POOL);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      return { cooldown, decisions };
    });
    const { cooldown, decisions } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            cooldown: { reason: string } | null;
            decisions: ReadonlyArray<DecisionRow>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(cooldown?.reason).toContain("[pool-pnl-kill-switch-consec]");
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
  }, 15_000);
});

describe("runner scale-in never fires on an exiting position", () => {
  const POOL = "ScaleInExitPool1111111111111111111111111111111";

  it("the timebox EXIT wins over a runner scale-in when both would fire", async () => {
    const rebalanceSpy = vi.fn(() =>
      Effect.succeed({ positionPubKey: "mock-pos", txSignatures: ["mock-tx"] }),
    );
    const exitSpy = vi.fn(() => Effect.succeed({ txSignature: "mock-tx" }));
    const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    const adapter = makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenX: USDC_MINT,
          tokenXSymbol: "USDC",
          // -7% vs the $100 anchor: a full scale-in step (5%), so the
          // scale-in branch WOULD fire — if the timebox exit did not preempt
          // it ("never scale into a dying position").
          currentPrice: 93,
          tvlUsd: 500_000,
        }),
      },
      {
        rebalancePosition: rebalanceSpy,
        exitPosition: exitSpy,
        hasWallet: () => true,
        // USDC-quoted pool: the top-up spends USDC (no SOL-leg budget
        // interaction — the SOL batch gate only applies to SOL legs).
        getTokenPrices: () => Effect.succeed({ [USDC_MINT]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
      },
    );
    const layer = makeTestLayer({
      adapter,
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        launchRunnerModeEnabled: true,
        launchRunnerScaleInEnabled: true,
        launchRunnerScaleInStepPct: 0.05,
        launchRunnerScaleInSizePct: 0.25,
        launchPositionMaxSizeUsd: 100,
        // 1h timebox (config minimum); the runner position is 2h old.
        launchTimeboxHours: 1,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makeAgedPosition(2 * 3_600_000, {
          poolAddress: POOL,
          positionMode: "launch",
          launchRunner: true,
          launchRunnerAnchorPrice: 100,
          launchRunnerSteps: 0,
          positionPubKey: "mock-pos",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      return { decisions };
    });
    const { decisions } = await Effect.runPromise(
      asOwner<Effect.Effect<{ decisions: ReadonlyArray<DecisionRow> }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );

    const timeboxExit = decisions.find(
      (d) =>
        d.poolAddress === POOL && d.action === "EXIT" && d.reasoning.includes("[launch-timebox]"),
    );
    expect(timeboxExit, "the timebox EXIT must fire for the aged runner position").toBeDefined();
    const scaleIn = decisions.find(
      (d) =>
        d.poolAddress === POOL &&
        d.action === "REBALANCE" &&
        d.reasoning.includes("[launch-scale-in]"),
    );
    expect(scaleIn, "a runner position that exits this cycle must never scale in").toBeUndefined();
    expect(
      rebalanceSpy,
      "no rebalance may be dispatched for an exiting position",
    ).not.toHaveBeenCalled();
    expect(exitSpy, "the timebox EXIT must execute").toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe("launch wash-forensics ENTER gate", () => {
  const POOL = "WashForensicsPool11111111111111111111111111111";

  it("rejects a launch ENTER with [wash-forensics] when the evidence is suspicious", async () => {
    const washSpy = vi.fn((addr: string) =>
      Effect.succeed(
        addr === POOL
          ? {
              tradeCount: 200,
              distinctPayers: 3,
              txsPerSecond: 5,
              uniquePayerRate: 0.015,
              feeCv: null,
              suspicious: true,
              reason: "3 wallet(s) produced 200 recent trades — concentrated",
            }
          : null,
      ),
    );
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, binStep: 100, tvlUsd: 300_000 }) },
        {
          discoverHotPools: () => Effect.succeed([makeHotDiscoveredPool(POOL)]),
          getPoolWashEvidence: washSpy,
        },
      ),
      configOverrides: {
        watchlistPools: [POOL],
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        launchWashForensicsEnabled: true,
      },
    });

    const decisions = await runCycles(layer);
    const forPool = decisions.filter((d) => d.poolAddress === POOL);
    const washRejection = forPool.find(
      (d) => d.action === "ENTER" && d.reasoning.includes("[wash-forensics]"),
    );
    expect(
      washRejection,
      `expected a [wash-forensics] ENTER rejection, got ${stringifySafe(forPool)}`,
    ).toBeDefined();
    expect(washRejection!.riskResult.approved).toBe(false);
    expect(washRejection!.executed).toBe(false);
    // The gate reads the radar-refreshed wash evidence, which is fetched
    // exactly once per admitted top-K pool.
    expect(washSpy).toHaveBeenCalledWith(POOL);
  }, 15_000);
});

describe("launch-cap boundary", () => {
  const CANDIDATE = "LaunchCapCandidate1111111111111111111111111";
  const FILLER = "LaunchCapFiller111111111111111111111111111111";

  it("rejects the next launch ENTER with [launch-cap] at launchMaxOpenPositions", async () => {
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [CANDIDATE]: makePool({ address: CANDIDATE, binStep: 100, tvlUsd: 300_000 }),
          [FILLER]: makePool({ address: FILLER, tvlUsd: 100_000 }),
        },
        { discoverHotPools: () => Effect.succeed([makeHotDiscoveredPool(CANDIDATE)]) },
      ),
      datapi: makeHotDatapi(CANDIDATE),
      configOverrides: {
        watchlistPools: [CANDIDATE, FILLER],
        launchScanEnabled: true,
        launchExecutionEnabled: true,
        // The single launch slot is already occupied by the FILLER position.
        launchMaxOpenPositions: 1,
        launchPositionMaxSizeUsd: 100,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: FILLER,
          positionMode: "launch",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      return yield* audit.getRecentDecisions(50);
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );

    const forCandidate = decisions.filter((d) => d.poolAddress === CANDIDATE);
    const capRejection = forCandidate.find(
      (d) => d.action === "ENTER" && d.reasoning.includes("[launch-cap]"),
    );
    expect(
      capRejection,
      `expected a [launch-cap] ENTER rejection, got ${stringifySafe(forCandidate)}`,
    ).toBeDefined();
    expect(capRejection!.riskResult.approved).toBe(false);
    expect(capRejection!.executed).toBe(false);
  }, 15_000);
});

// ─── Empty-position reap (zero-liquidity on-chain account) ──────────────────
// A position with totalX==totalY==0 (empty on-chain) cannot be withdrawn: the
// SDK's removeLiquidity dereferences activeBins[0] and throws. exitPosition
// now reaps it (isEmptyReap:true), and the EXIT path must settle the ledger as
// a NO-OP (realized 0, no rug-block) rather than book a fabricated -deposited
// loss against the suspect basis. Regression for the 6GmA/SOL ghost that
// crash-looped a live EXIT every cycle.
describe("empty-position reap (zero-liquidity on-chain account)", () => {
  const POOL = "EmptyReapPool111111111111111111";
  const FAKE_MINT = "FakeToken111111111111111111111111111111111111";

  it("settles the ledger with realized 0 and no rug-block instead of crash-looping", async () => {
    const exitSpy = vi.fn(() =>
      Effect.succeed({
        txSignature: "empty-reap",
        withdrawnXAtomic: "0",
        withdrawnYAtomic: "0",
        withdrawnUsd: 0,
        pendingFeeXAtomic: "0",
        pendingFeeYAtomic: "0",
        pendingFeeUsd: 0,
        sweptRewards: [],
        isEmptyReap: true,
      }),
    );
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [POOL]: makePool({
            address: POOL,
            tvlUsd: 60_000,
            // Non-stable blockable leg: IF the reap realized a fabricated
            // -deposited loss, the token would be rug-blocked — the assertion
            // below proves it is not.
            tokenY: FAKE_MINT,
            tokenYSymbol: "FAKE",
          }),
        },
        { exitPosition: exitSpy, hasWallet: () => true },
      ),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        dustExitUsd: 2_000, // the held $1k position is below the dust floor
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "pos-empty",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* runProgramCycle(program);
      const closed = yield* db.getClosedPositions();
      const rugBlock = yield* db
        .getMetadata(`token_rug_block:${FAKE_MINT}`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { closed, rugBlock };
    });
    const { closed, rugBlock } = await Effect.runPromise(
      asOwner<Effect.Effect<{ closed: PositionRecord[]; rugBlock: string | null }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );

    expect(exitSpy, "the EXIT for a held position must execute").toHaveBeenCalledTimes(1);
    const reaped = closed.find((p) => p.positionPubKey === "pos-empty");
    expect(
      reaped,
      `an empty reap must close the ledger row, got ${stringifySafe(closed)}`,
    ).toBeDefined();
    expect(
      reaped!.realizedPnlUsd,
      "an empty reap is n/a (null), never a break-even 0 that hides from the PnL breakers",
    ).toBeNull();
    expect(rugBlock, "an empty reap must not rug-block the suspect token").toBeNull();
  }, 15_000);

  it("corrects today's persisted drawdown baseline by the reaped phantom mark", async () => {
    // Field incident 2026-12-13: the phantom mark was seeded into the daily
    // baseline at rollover; reaping it dropped portfolio value by the mark
    // and false-triggered the 10% daily_drawdown pause for the rest of the
    // day. The reap must subtract the mark from the baseline instead. The
    // position entered before today's seed instant, so its mark WAS seeded.
    const exitSpy = vi.fn(() =>
      Effect.succeed({
        txSignature: "empty-reap",
        withdrawnXAtomic: "0",
        withdrawnYAtomic: "0",
        withdrawnUsd: 0,
        pendingFeeXAtomic: "0",
        pendingFeeYAtomic: "0",
        pendingFeeUsd: 0,
        sweptRewards: [],
        isEmptyReap: true,
      }),
    );
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, tvlUsd: 60_000 }) },
        { exitPosition: exitSpy, hasWallet: () => true },
      ),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        dustExitUsd: 2_000,
      },
    });
    const today = new Date(new Date(Date.now()).setUTCHours(0, 0, 0, 0)).toISOString().slice(0, 10);
    // Mock wallet is $10,000 with no wallet address → baseline scope is
    // paper:primary. Seed includes the phantom $1,000 mark (total $11,000).
    const seededEquityUsd = 11_000;

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata("dailyBaseline:paper:primary:day", today);
      yield* db.setMetadata("dailyBaseline:paper:primary:equityUsd", String(seededEquityUsd));
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "pos-phantom",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          // Entered an hour before today's UTC-midnight baseline seed, so
          // the phantom mark was part of the seeded equity.
          timestamp: Date.parse(`${today}T00:00:00.000Z`) - 3_600_000,
        }),
      );
      yield* runProgramCycle(program);
      const closed = yield* db.getClosedPositions();
      const day = yield* db
        .getMetadata("dailyBaseline:paper:primary:day")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const equity = yield* db
        .getMetadata("dailyBaseline:paper:primary:equityUsd")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { closed, day, equity };
    });
    const { closed, day, equity } = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          { closed: PositionRecord[]; day: string | null; equity: string | null },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(exitSpy, "the EXIT for a held position must execute").toHaveBeenCalledTimes(1);
    const reaped = closed.find((p) => p.positionPubKey === "pos-phantom");
    expect(reaped, "the phantom row must close").toBeDefined();
    expect(reaped!.currentValueUsd, "the phantom must carry a positive last mark").toBeGreaterThan(
      0,
    );
    expect(day).toBe(today);
    expect(
      Number(equity),
      "the persisted baseline must drop by exactly the reaped phantom mark",
    ).toBeCloseTo(seededEquityUsd - reaped!.currentValueUsd, 4);
  }, 15_000);

  it("leaves today's baseline unchanged on a funded close", async () => {
    const exitSpy = vi.fn(() =>
      Effect.succeed({
        txSignature: "funded-close",
        withdrawnXAtomic: "900000",
        withdrawnYAtomic: "0",
        withdrawnUsd: 900,
        pendingFeeUsd: 0,
        sweptRewards: [],
        isEmptyReap: false,
      }),
    );
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [POOL]: makePool({ address: POOL, tvlUsd: 60_000 }) },
        { exitPosition: exitSpy, hasWallet: () => true },
      ),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        dustExitUsd: 2_000,
      },
    });
    const today = new Date(new Date(Date.now()).setUTCHours(0, 0, 0, 0)).toISOString().slice(0, 10);
    const seededEquityUsd = 11_000;

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.setMetadata("dailyBaseline:paper:primary:day", today);
      yield* db.setMetadata("dailyBaseline:paper:primary:equityUsd", String(seededEquityUsd));
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionPubKey: "pos-funded",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* runProgramCycle(program);
      const closed = yield* db.getClosedPositions();
      const equity = yield* db
        .getMetadata("dailyBaseline:paper:primary:equityUsd")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { closed, equity };
    });
    const { closed, equity } = await Effect.runPromise(
      asOwner<Effect.Effect<{ closed: PositionRecord[]; equity: string | null }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );

    expect(exitSpy, "the EXIT for a held position must execute").toHaveBeenCalledTimes(1);
    expect(
      closed.find((p) => p.positionPubKey === "pos-funded"),
      "the funded row must close",
    ).toBeDefined();
    expect(
      Number(equity),
      "a funded close keeps the baseline untouched so its loss still counts",
    ).toBe(seededEquityUsd);
  }, 15_000);
});

describe("exit cooldown arms only on confirmed close (ghost-rotation fix)", () => {
  const POOL = "PoolGhostCool1111111111111111111111111111111";

  function tvlDropLayer() {
    return makeTestLayer({
      adapter: makeAdapter({ [POOL]: makePool({ address: POOL, tvlUsd: 60_000 }) }),
      datapi: {
        getPoolData: () => Effect.succeed(makeDatapiStats({ address: POOL, tvlUsd: 60_000 })),
      },
      configOverrides: {
        watchlistPools: [POOL],
        tvlDropExitPct: 0.3,
        minReentryCooldownMs: 3_600_000,
      },
    });
  }

  function previousSnapshot() {
    return {
      poolAddress: POOL,
      timestamp: Date.now() - 600_000,
      activeBinId: 5000,
      tvlUsd: 100_000,
      volume24hUsd: 30_000,
      fees24hUsd: 300,
      apr: 60,
      currentPrice: 150,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      statsSource: "datapi" as const,
      binArray: makeBinArray(),
    };
  }

  it("does NOT arm a cooldown when the EXIT evaporates (live position, paper mode)", async () => {
    const layer = tvlDropLayer();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: POOL,
          positionId: "ghost-live-pos",
          positionPubKey: "ghost-live-pos",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
        }),
      );
      yield* db.saveSnapshot(previousSnapshot());
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { decisions, cooldown };
    });
    const { decisions, cooldown } = await Effect.runPromise(
      asOwner<
        Effect.Effect<{ decisions: ReadonlyArray<DecisionRow>; cooldown: unknown }, Error, never>
      >(Effect.provide(test, layer)),
    );
    const exits = decisions.filter((d) => d.poolAddress === POOL && d.action === "EXIT");
    expect(exits.length).toBeGreaterThanOrEqual(1);
    expect(
      exits.every((d) => !d.executed),
      `live-position EXIT must evaporate in paper mode: ${stringifySafe(exits)}`,
    ).toBe(true);
    expect(cooldown, `evaporated EXIT armed a cooldown: ${stringifySafe(cooldown)}`).toBeNull();
  }, 15_000);

  it("STILL arms a cooldown when the EXIT actually closes (paper position)", async () => {
    const layer = tvlDropLayer();
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({ poolAddress: POOL, depositedUsd: 1_000, currentValueUsd: 1_000 }),
      );
      yield* db.saveSnapshot(previousSnapshot());
      yield* runProgramCycle(program);
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(50);
      const cooldown = yield* db
        .getPoolCooldown(POOL)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      return { decisions, cooldown };
    });
    const { decisions, cooldown } = await Effect.runPromise(
      asOwner<
        Effect.Effect<{ decisions: ReadonlyArray<DecisionRow>; cooldown: unknown }, Error, never>
      >(Effect.provide(test, layer)),
    );
    const exits = decisions.filter((d) => d.poolAddress === POOL && d.action === "EXIT");
    expect(
      exits.some((d) => d.executed),
      `paper EXIT must execute: ${stringifySafe(exits)}`,
    ).toBe(true);
    expect(cooldown, "confirmed close must still arm the re-entry cooldown").not.toBeNull();
  }, 15_000);
});

// ─── Deep E2E: hot-window timebox EXIT books BOTH withdrawn legs ─────────────
// Field shape 2026-12-12 (FAUCAT/SOL, adapter-exit-fees): a single-sided SOL
// hot entry timebox-closed with the SOL leg measured as an exact-zero native
// delta (stale 30s cache) — DB realized booked the FAUCAT leg ONLY (~$2.92
// gross on a $30 deposit). The adapter unit test guards the adapter's gross
// figure; this drives the REAL program loop (hot ENTER → age → timebox EXIT →
// live ledger) with a mock adapter whose post-close native balance flips when
// the close lands, and asserts the persisted DB row carries BOTH legs.
describe("hot-window timebox EXIT books both legs (FAUCAT/SOL program loop)", () => {
  const POOL = "HotFaucatPool111111111111111111111111111111";
  const FAUCAT = "AUNQGCVWy4kXuaYmrpx9qgNibc3Ze2fS5oPnUTQiDBEo";
  const SOL = "So11111111111111111111111111111111111111112";

  it("enters via the program loop, ages past the timebox, and realizes the SOL leg too", async () => {
    const solPriceUsd = 57;
    const faucatPriceUsd = 0.000132;
    const entryOverheadUsd = 1.5;
    const depositedUsd = 30;
    const solDeltaLamports = 561_076_619n; // 0.540 SOL unwrapped + rent − fees
    const faucatAtomic = 22_317_984_794n; // principal + swept fees (6dp)
    const solLegUsd = (Number(solDeltaLamports) / 1e9) * solPriceUsd;
    const faucatLegUsd = (Number(faucatAtomic) / 1e6) * faucatPriceUsd;
    const grossUsd = solLegUsd + faucatLegUsd;
    const netWithdrawnUsd = grossUsd - entryOverheadUsd;

    let nativeLamports = 5_000_000_000n;
    let exitCalls = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [POOL]: makePool({
            address: POOL,
            tokenX: FAUCAT,
            tokenXSymbol: "FAUCAT",
            tokenY: SOL,
            tokenYSymbol: "SOL",
            tvlUsd: 100_000,
          }),
        },
        {
          hasWallet: () => true,
          getNativeSolBalance: () => Effect.sync(() => nativeLamports),
          getTokenPrices: () => Effect.succeed({ [SOL]: solPriceUsd, [FAUCAT]: faucatPriceUsd }),
          enterPosition: () =>
            Effect.succeed({
              positionPubKey: "hot-faucat-pos",
              txSignature: "enter-tx",
              depositMode: "single-sided-y" as const,
              amountXUsd: 0,
              amountYUsd: depositedUsd,
              entryOverheadUsd,
            }),
          // The mock adapter flips its native balance inside the close (the
          // real adapter's post-close unwrap) and prices BOTH legs off the
          // flip — the pre-fix stale-cache read would report a $0 SOL leg.
          exitPosition: (
            _pool: string,
            _pos: string,
            opts?: { entryOverheadUsd?: number | undefined },
          ) =>
            Effect.sync(() => {
              exitCalls += 1;
              nativeLamports += solDeltaLamports;
              const overhead = opts?.entryOverheadUsd ?? entryOverheadUsd;
              return {
                txSignature: "hot-exit-tx",
                txSignatures: ["hot-exit-tx"],
                withdrawnXAtomic: faucatAtomic.toString(),
                withdrawnYAtomic: solDeltaLamports.toString(),
                grossWithdrawnUsd: grossUsd,
                withdrawnUsd: grossUsd - overhead,
                entryOverheadUsd: overhead,
                pendingFeeXAtomic: "0",
                pendingFeeYAtomic: "0",
                pendingFeeUsd: 0,
                sweptRewards: [],
              };
            }),
        },
      ),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: POOL,
              tvlUsd: 3_000,
              feeTvlRatio1h: 2,
              tokenXSymbol: "FAUCAT",
              tokenYSymbol: "SOL",
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        hotWindowEnabled: true,
        hotWindowEntrySizeUsd: depositedUsd,
        hotWindowHoldMaxMs: 1_500,
        // One trip only: after the timebox exit the lane must not re-enter
        // (the mock pubkey would resurrect the closed row on upsert).
        hotWindowMaxTripsPerDay: 1,
        autoUpdate: false,
        scanIntervalMs: 300,
        minPoolTvlUsd: 50_000,
        // #620: config deliberately BELOW the mock live price ($57) so the
        // entry stamp / SOL twin below can only pass at the full live cycle
        // price — the budget cap would stamp $40 and the old USDC-mode
        // config fallback would stamp $40 as well.
        solPriceUsd: 40,
        runnerSwapCostPct: 0,
        feeCaptureHarvestCostUsd: 0,
        harvestTxCostUsdEst: 0,
      },
    });

    const test = Effect.gen(function* () {
      const db = yield* DbService;
      const audit = yield* AuditService;
      // Wait for the aged position's timebox EXIT to be persisted end-to-end
      // (closed row + EXIT event + audited decision) instead of sleeping the
      // full 8s fallback window.
      const waitForExit = Effect.gen(function* () {
        for (let attempt = 0; attempt < 320; attempt += 1) {
          const closedRows = yield* db.getClosedPositions();
          if (closedRows.length > 0) {
            const events = yield* db.getPositionEvents(POOL);
            const decisions = yield* audit.getRecentDecisions(100);
            if (
              events.some((e) => e.event === "EXIT") &&
              decisions.some((d) => d.action === "EXIT" && d.executed)
            ) {
              return true;
            }
          }
          yield* Effect.sleep(25);
        }
        return false;
      });
      yield* Effect.raceFirst(program, waitForExit);
      const closed = yield* db.getClosedPositions();
      const events = yield* db.getPositionEvents(POOL);
      const decisions = yield* audit.getRecentDecisions(100);
      return { closed, events, decisions };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            closed: PositionRecord[];
            events: ReadonlyArray<{ event: string; valueUsd: number | null }>;
            decisions: ReadonlyArray<DecisionRow>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(exitCalls).toBe(1);
    expect(
      outcome.decisions.some(
        (d) => d.action === "EXIT" && d.executed && d.reasoning.includes("[hot-window:timebox]"),
      ),
      "the timebox EXIT must fire for the aged hot position",
    ).toBe(true);
    expect(outcome.closed).toHaveLength(1);
    const closed = outcome.closed[0]!;
    expect(closed.positionMode).toBe("hot-window");
    expect(closed.depositedUsd).toBeCloseTo(depositedUsd, 8);
    expect(closed.entryOverheadUsd).toBeCloseTo(entryOverheadUsd, 8);
    // Both legs: net withdrawal (FAUCAT $2.95 + SOL $31.98 − overhead) − basis.
    expect(closed.realizedPnlUsd).toBeCloseTo(netWithdrawnUsd - depositedUsd, 6);
    // The FAUCAT-only figure the stale-cache bug booked is ~$28 lower.
    const faucatOnlyRealized = faucatLegUsd - entryOverheadUsd - depositedUsd;
    expect((closed.realizedPnlUsd ?? 0) - faucatOnlyRealized).toBeCloseTo(solLegUsd, 6);
    expect(closed.realizedPnlUsd).toBeGreaterThan(0);
    // SOL twin: entry and exit both stamped at the $57 LIVE cycle price
    // (config is $40 above — #620: neither the cap nor the config fallback).
    expect(closed.entrySolPriceUsd).toBeCloseTo(solPriceUsd, 8);
    expect(closed.realizedPnlSol).toBeCloseTo((netWithdrawnUsd - depositedUsd) / solPriceUsd, 6);
    const exitEvent = outcome.events.find((e) => e.event === "EXIT");
    expect(exitEvent?.valueUsd).toBeCloseTo(netWithdrawnUsd, 6);
  }, 25_000);
});

// ─── Deep E2E: datapi symbol upgrade reaches snapshot + position rows ────────
// Adapter symbol resolution can only produce the mint prefix for a brand-new
// token (FAUCAT class: "AUNQ"); the Data API payload carries the real symbol.
// The pure enrich test guards the upgrade function — this drives the program
// loop so the PERSISTED rows (pool_snapshots + positions) are asserted: the
// rows operators actually read must carry "FAUCAT", never the prefix, and
// must keep the prefix when the payload carries no symbol (no fabrication).
describe("datapi symbol upgrade reaches snapshot and position rows (program loop)", () => {
  const POOL = "SymbolChainPool111111111111111111111111111";
  const FAUCAT = "AUNQGCVWy4kXuaYmrpx9qgNibc3Ze2fS5oPnUTQiDBEo";
  const SOL = "So11111111111111111111111111111111111111112";

  function symbolLayer(datapiSymbol: string | undefined) {
    return makeTestLayer({
      adapter: makeAdapter({
        [POOL]: makePool({
          address: POOL,
          tokenX: FAUCAT,
          tokenXSymbol: FAUCAT.slice(0, 4),
          tokenY: SOL,
          tokenYSymbol: "SOL",
        }),
      }),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            datapiSymbol === undefined
              ? makeDatapiStats({ address: POOL })
              : makeDatapiStats({ address: POOL, tokenXSymbol: datapiSymbol }),
          ),
      },
      configOverrides: { watchlistPools: [POOL], autoUpdate: false },
    });
  }

  async function runSymbolCycle(datapiSymbol: string | undefined) {
    const layer = symbolLayer(datapiSymbol);
    const test = Effect.gen(function* () {
      yield* runProgramCycle(program, { fallbackMs: 3_000 });
      const db = yield* DbService;
      const positions = yield* db.getAllPositions();
      const snapshots = yield* db.getSnapshots(POOL, 0, Date.now() + 60_000);
      return { positions, snapshots };
    });
    return Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            positions: PositionRecord[];
            snapshots: ReadonlyArray<{ tokenXSymbol: string; timestamp: number }>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );
  }

  it("real datapi symbol upgrades the mint prefix in BOTH snapshot and position rows", async () => {
    const { positions, snapshots } = await runSymbolCycle("FAUCAT");
    expect(positions.length, "the strong pool must ENTER in paper mode").toBeGreaterThanOrEqual(1);
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    const latest = [...snapshots].sort((a, b) => b.timestamp - a.timestamp)[0]!;
    expect(latest.tokenXSymbol).toBe("FAUCAT");
    expect(positions.every((p) => p.tokenXSymbol === "FAUCAT")).toBe(true);
  }, 15_000);

  it("mint prefix persists in BOTH rows when the datapi payload carries no symbol", async () => {
    const { positions, snapshots } = await runSymbolCycle(undefined);
    expect(positions.length, "the strong pool must ENTER in paper mode").toBeGreaterThanOrEqual(1);
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    const latest = [...snapshots].sort((a, b) => b.timestamp - a.timestamp)[0]!;
    expect(latest.tokenXSymbol).toBe(FAUCAT.slice(0, 4));
    expect(positions.every((p) => p.tokenXSymbol === FAUCAT.slice(0, 4))).toBe(true);
  }, 15_000);
});
