import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService, type MeteoraDatapiApi } from "../engine/services.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  makeAdapter,
  makeDatapiStats,
  makePool,
  makePosition,
  makeTestLayer,
  asOwner,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

interface StaleRow {
  action: string;
  reasoning: string;
  executed: boolean;
}

describe("stale mark launch-exit and sibling scale-in guards", () => {
  const LAUNCH_POOL = "StaleLaunchFeeIlPool1111111111111111111111";
  const LAUNCH_POS = "stale-launch-pos";

  it("keeps mark-independent launch fee-IL exit when stale drawdown would otherwise preempt it", async () => {
    let datapiCalls = 0;
    let markCalls = 0;
    const datapi: MeteoraDatapiApi = {
      getPoolData: (addr: string) => {
        if (addr !== LAUNCH_POOL) return Effect.succeed(null);
        datapiCalls += 1;
        const firstCycle = datapiCalls === 1;
        return Effect.succeed(
          makeDatapiStats({
            address: LAUNCH_POOL,
            tvlUsd: 100_000,
            volume24hUsd: 30_000,
            fees24hUsd: firstCycle ? 10_000 : 0.2,
            currentPrice: 40,
          }),
        );
      },
    };
    const layer = makeTestLayer({
      adapter: makeAdapter(
        { [LAUNCH_POOL]: makePool({ address: LAUNCH_POOL, tvlUsd: 100_000, currentPrice: 40 }) },
        {
          getPositionValueUsd: (_pool: string, pubkey: string) => {
            if (pubkey !== LAUNCH_POS) return Effect.succeed(null);
            markCalls += 1;
            return Effect.succeed(markCalls === 1 ? 1_000 : null);
          },
        },
      ),
      datapi,
      configOverrides: {
        watchlistPools: [LAUNCH_POOL],
        paperTrading: false,
        scanIntervalMs: 300,
        positionStaleReadMs: 200,
        positionStaleExitMs: 60_000,
        launchTimeboxHours: 6,
        launchExitDrawdownPct: 0.2,
        launchRunnerDrawdownPct: 0.2,
        maxPositionLossPct: 0.35,
        autoUpdate: false,
        taGateEnabled: false,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: LAUNCH_POOL,
          positionId: LAUNCH_POS,
          positionPubKey: LAUNCH_POS,
          positionMode: "launch",
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          entryPriceUsd: 100,
          entryAmountXUsd: 500,
          entryAmountYUsd: 500,
          timestamp: Date.now() - 3_600_000,
        }),
      );
      // Multi-cycle by design (300ms interval): cycle 1 has a fresh mark +
      // high fees; later cycles go stale (mark null past the 200ms stale
      // threshold) with near-zero fees, which is when the mark-independent
      // launch fee-IL exit must fire. Four cycle-completes cover that flip
      // deterministically instead of relying on elapsed wall time.
      yield* runProgramCycle(program, { fallbackMs: 6_000, cycles: 4 });
      const audit = yield* AuditService;
      return asOwner<ReadonlyArray<StaleRow>>(yield* audit.getRecentDecisions(100));
    });
    const rows = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<StaleRow>, Error, never>>(Effect.provide(test, layer)),
    );

    expect(
      rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[launch-fee-il]")),
      "mark-independent launch fee-IL exit must still fire on a stale mark",
    ).toBe(true);
    expect(
      rows.some((r) => r.action === "EXIT" && r.reasoning.includes("[launch-drawdown]")),
      "stale drawdown must remain suppressed",
    ).toBe(false);
  }, 20_000);

  const SCALE_POOL = "StaleSiblingScaleInPool111111111111111111111";
  const STALE_POS = "stale-sibling-pos";
  const FRESH_POS = "fresh-runner-pos";

  it("blocks scale-in when a sibling position on the pool has a stale mark", async () => {
    const rebalanceSpy = vi.fn(() =>
      Effect.succeed({ positionPubKey: FRESH_POS, txSignatures: ["tx-rb"] }),
    );
    let priceCalls = 0;
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [SCALE_POOL]: makePool({
            address: SCALE_POOL,
            tokenX: USDC_MINT,
            tokenY: SOL_MINT,
            tokenXSymbol: "USDC",
            tokenYSymbol: "SOL",
            currentPrice: 90,
            tvlUsd: 500_000,
          }),
        },
        {
          hasWallet: () => true,
          rebalancePosition: rebalanceSpy,
          getPositionValueUsd: (_pool: string, pubkey: string) =>
            Effect.succeed(pubkey === FRESH_POS ? 1_000 : null),
          getTokenPrices: () =>
            Effect.sync(() => {
              priceCalls += 1;
              // First cycle: mark-independent price unavailable so no scale-in
              // can fire before the sibling turns stale. The cycle-level live
              // SOL price read (#620) plus the first sizing lookup both fail
              // on cycle 1; later cycles return live prices.
              return priceCalls <= 2 ? {} : { [SOL_MINT]: 150, [USDC_MINT]: 1 };
            }),
          getTokenDecimals: () => Effect.succeed(6),
        },
      ),
      configOverrides: {
        watchlistPools: [SCALE_POOL],
        paperTrading: false,
        autoUpdate: false,
        taGateEnabled: false,
        scanIntervalMs: 300,
        positionStaleReadMs: 200,
        positionStaleExitMs: 60_000,
        launchRunnerScaleInEnabled: true,
        launchRunnerScaleInStepPct: 0.05,
        launchRunnerScaleInSizePct: 0.25,
        launchRunnerScaleInMaxSteps: 3,
        launchRunnerHalfWidthBins: 10,
        launchRunnerDipPct: 0,
        launchPositionMaxSizeUsd: 100,
        maxPositionsPerPool: 2,
        maxOpenPositions: 3,
        maxPositionLossPct: 0.9,
        trailingStopPct: 0.9,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: SCALE_POOL,
          positionId: STALE_POS,
          positionPubKey: STALE_POS,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          timestamp: Date.now() - 3_600_000,
        }),
      );
      yield* db.savePosition(
        makePosition({
          poolAddress: SCALE_POOL,
          positionId: FRESH_POS,
          positionPubKey: FRESH_POS,
          positionMode: "launch",
          launchRunner: true,
          launchRunnerAnchorPrice: 100,
          launchRunnerSteps: 0,
          depositedUsd: 1_000,
          currentValueUsd: 1_000,
          timestamp: Date.now() - 600_000,
        }),
      );
      // Multi-cycle by design (300ms interval): cycle 1 lacks prices, later
      // cycles have them but the sibling mark is stale (null past the 200ms
      // threshold), which must block scale-in. Four cycle-completes cover
      // the stale flip deterministically instead of elapsed wall time.
      yield* runProgramCycle(program, { fallbackMs: 6_000, cycles: 4 });
      const audit = yield* AuditService;
      return asOwner<ReadonlyArray<DecisionRow>>(yield* audit.getRecentDecisions(150));
    });
    const decisions = await Effect.runPromise(
      asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
    );

    expect(
      decisions.some((d) => d.reasoning.includes("[stale-read]")),
      "the sibling position must be stale during the test window",
    ).toBe(true);
    // Cycle 1 attempted sizing (price unavailable); the stale sibling blocks
    // later cycles before another sizing read.
    expect(priceCalls).toBeGreaterThanOrEqual(1);
    expect(
      decisions.some((d) => d.reasoning.includes("[launch-scale-in]")),
      "scale-in must not be emitted while any pool position has a stale mark",
    ).toBe(false);
    expect(rebalanceSpy).not.toHaveBeenCalled();
  }, 20_000);
});
