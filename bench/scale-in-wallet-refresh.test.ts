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

const RUNNER_POOL = "ScaleInWalletRunner111111111111111111111111";
const ENTER_POOL = "ScaleInWalletEnter1111111111111111111111111";
const ROUTER_MINT = "RouterToken111111111111111111111111111111111";

function scaleInDatapi(): MeteoraDatapiApi {
  return {
    getPoolData: (addr: string) =>
      Effect.succeed(
        addr === RUNNER_POOL
          ? makeDatapiStats({
              address: RUNNER_POOL,
              tvlUsd: 500_000,
              volume24hUsd: 50_000,
              fees24hUsd: 1_000,
              currentPrice: 90,
            })
          : addr === ENTER_POOL
            ? makeDatapiStats({
                address: ENTER_POOL,
                tvlUsd: 100_000,
                volume24hUsd: 500_000,
                fees24hUsd: 9_000,
                currentPrice: 150,
              })
            : null,
      ),
  };
}

describe("live wallet refresh after scale-in REBALANCE", () => {
  it("re-reads the wallet after a fresh-capital top-up and sizes the next ENTER from the reduced balance", async () => {
    let walletBalanceUsd = 200;
    let walletReads = 0;
    const enterSizes: Array<{ pool: string; sizeUsd: number; walletReadsAtEnter: number }> = [];
    const rebalanceSpy = vi.fn(
      (
        _pool: string,
        _pubkey: string,
        _lower: number,
        _upper: number,
        topUp?: { readonly amountXAtomic: bigint; readonly amountYAtomic: bigint },
      ) =>
        Effect.sync(() => {
          expect(topUp).toBeDefined();
          walletBalanceUsd -= 20;
          return { positionPubKey: "pos-scale", txSignatures: ["tx-rb"] };
        }),
    );
    const adapter = makeAdapter(
      {
        [RUNNER_POOL]: makePool({
          address: RUNNER_POOL,
          tokenX: USDC_MINT,
          tokenY: SOL_MINT,
          tokenXSymbol: "USDC",
          tokenYSymbol: "SOL",
          currentPrice: 90,
          tvlUsd: 500_000,
        }),
        [ENTER_POOL]: makePool({
          address: ENTER_POOL,
          tokenX: SOL_MINT,
          tokenY: ROUTER_MINT,
          tokenXSymbol: "SOL",
          tokenYSymbol: "ROUTER",
          currentPrice: 150,
          tvlUsd: 100_000,
        }),
      },
      {
        hasWallet: () => true,
        getWalletAddress: () => "ScaleInWallet1111111111111111111111111111",
        getWalletBalanceUsd: () =>
          Effect.sync(() => {
            walletReads += 1;
            return walletBalanceUsd;
          }),
        getWalletHoldings: () => Effect.succeed(new Map()),
        getNativeSolBalance: () => Effect.succeed(5_000_000_000n),
        getTokenPrices: () =>
          Effect.succeed({ [USDC_MINT]: 1, [SOL_MINT]: 150, [ROUTER_MINT]: 0.01 }),
        getTokenDecimals: () => Effect.succeed(6),
        getPositions: (poolAddress: string) =>
          Effect.succeed(poolAddress === RUNNER_POOL ? [{ id: "pos-scale" }] : []),
        getAllWalletPositions: () =>
          Effect.sync(() => [
            {
              poolAddress: RUNNER_POOL,
              positionPubKey: "pos-scale",
              lowerBinId: 4980,
              upperBinId: 5020,
            },
          ]),
        rebalancePosition: rebalanceSpy,
        enterPosition: (pool: string, _lower: number, _upper: number, sizeUsd: number) =>
          Effect.sync(() => {
            enterSizes.push({ pool, sizeUsd, walletReadsAtEnter: walletReads });
            return {
              positionPubKey: "pos-enter",
              txSignature: "tx-enter",
              depositMode: "two-sided" as const,
              amountXUsd: sizeUsd / 2,
              amountYUsd: sizeUsd / 2,
              entryOverheadUsd: 2.96,
            };
          }),
      },
    );
    const layer = makeTestLayer({
      adapter,
      datapi: scaleInDatapi(),
      configOverrides: {
        watchlistPools: [ENTER_POOL, RUNNER_POOL],
        paperTrading: false,
        autonomousTokenMode: "off",
        taGateEnabled: false,
        autoUpdate: false,
        scanIntervalMs: 3_600_000,
        minPoolTvlUsd: 10_000,
        maxEntrySizeUsd: 500,
        maxOpenPositions: 3,
        maxPositionsPerPool: 1,
        launchTimeboxHours: 6,
        launchRunnerScaleInEnabled: true,
        launchRunnerScaleInStepPct: 0.05,
        launchRunnerScaleInSizePct: 0.25,
        launchRunnerScaleInMaxSteps: 3,
        launchRunnerHalfWidthBins: 10,
        launchRunnerDipPct: 0,
        launchPositionMaxSizeUsd: 100,
        minYieldExitAgeMs: 43_200_000,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* db.savePosition(
        makePosition({
          poolAddress: RUNNER_POOL,
          positionId: "pos-scale",
          positionPubKey: "pos-scale",
          tokenXSymbol: "USDC",
          tokenYSymbol: "SOL",
          positionMode: "launch",
          launchRunner: true,
          launchRunnerAnchorPrice: 100,
          launchRunnerSteps: 0,
          depositedUsd: 100,
          currentValueUsd: 100,
          timestamp: Date.now() - 10 * 60_000,
        }),
      );
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(100);
      return { decisions };
    });
    const outcome = await Effect.runPromise(
      asOwner<Effect.Effect<{ decisions: ReadonlyArray<DecisionRow> }, Error, never>>(
        Effect.provide(test, layer),
      ),
    );

    expect(
      outcome.decisions.some(
        (d) => d.action === "REBALANCE" && d.reasoning.includes("[launch-scale-in]") && d.executed,
      ),
      "scale-in REBALANCE must execute",
    ).toBe(true);
    expect(rebalanceSpy).toHaveBeenCalledTimes(1);
    expect(walletReads).toBeGreaterThanOrEqual(2);
    // Top-up was $20 (per-pool headroom: 0.4×(200+100)−100), leaving $180;
    // conservative entry = 0.5×wallet = $90 (stale balance would size $100).
    const enterPoolEntries = enterSizes.filter((entry) => entry.pool === ENTER_POOL);
    expect(enterPoolEntries).toHaveLength(1);
    expect(enterPoolEntries[0]?.walletReadsAtEnter).toBeGreaterThanOrEqual(2);
    expect(enterPoolEntries[0]?.sizeUsd).toBeCloseTo(90, 6);
  }, 20_000);
});
