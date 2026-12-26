import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { AuditService, DbService, type AdapterApi } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import { persistDailyEquityBaseline } from "../engine/autonomous-runtime.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import {
  makeAdapter,
  makePool,
  makePosition,
  makeTestLayer,
  asOwner,
  runProgramCycle,
  type DecisionRow,
} from "./helpers.js";

const POOL = "BaselineReviewPool11111111111111111111111111";
const POS_ID = "live-empty-reap-baseline";
const WALLET = "BaselineReviewWallet1111111111111111111111";
const SCOPE = { walletAddress: WALLET, agentInstanceId: "primary" };

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function emptyReapResult() {
  return {
    txSignature: "empty-reap-tx",
    txSignatures: ["empty-reap-tx"],
    withdrawnXAtomic: "0",
    withdrawnYAtomic: "0",
    withdrawnUsd: 0,
    pendingFeeXAtomic: "0",
    pendingFeeYAtomic: "0",
    pendingFeeUsd: 0,
    sweptRewards: [],
    isEmptyReap: true,
  };
}

function baselineAdapter(input: {
  walletBalanceUsd: number;
  markUsd: number;
  exitCalls?: { count: number };
}): AdapterApi {
  return makeAdapter(
    { [POOL]: makePool({ address: POOL, tvlUsd: 60_000, currentPrice: 42 }) },
    {
      hasWallet: () => true,
      getWalletAddress: () => WALLET,
      getWalletBalanceUsd: () => Effect.succeed(input.walletBalanceUsd),
      getWalletHoldings: () => Effect.succeed(new Map()),
      getNativeSolBalance: () => Effect.succeed(5_000_000_000n),
      getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 150, [USDC_MINT]: 1, FakeToken: 1 }),
      getTokenDecimals: () => Effect.succeed(6),
      getPositionValueUsd: () => Effect.succeed(input.markUsd),
      getPositions: () => Effect.succeed([{ id: POS_ID }]),
      getAllWalletPositions: () =>
        Effect.succeed([
          {
            poolAddress: POOL,
            positionPubKey: POS_ID,
            lowerBinId: 4980,
            upperBinId: 5020,
          },
        ]),
      exitPosition: () =>
        Effect.sync(() => {
          if (input.exitCalls) input.exitCalls.count += 1;
          return emptyReapResult();
        }),
    },
  );
}

function fixturePosition(): PositionRecord {
  return makePosition({
    poolAddress: POOL,
    positionId: POS_ID,
    positionPubKey: POS_ID,
    depositedUsd: 100,
    currentValueUsd: 200,
    timestamp: Date.now() - 3_600_000,
    entryPriceUsd: 42,
    entryAmountXUsd: 100,
    entryAmountYUsd: 100,
    entryOverheadUsd: 2,
  });
}

describe("daily baseline stale/seed review fixes", () => {
  it("subtracts the seeded contribution, keeps genuine drawdown, and arms the pause after correction", async () => {
    const today = todayUtc();
    const exitCalls = { count: 0 };
    const layer = makeTestLayer({
      adapter: baselineAdapter({ walletBalanceUsd: 850, markUsd: 200, exitCalls }),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        autonomousTokenMode: "canary",
        autoUpdate: false,
        taGateEnabled: false,
        scanIntervalMs: 3_600_000,
        dustExitUsd: 2_000,
        maxDailyDrawdownPct: 5,
      },
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* persistDailyEquityBaseline(
        db,
        SCOPE,
        { day: today, equityUsd: 1_000 },
        { day: today, contributions: { [POS_ID]: 100 } },
      );
      yield* db.savePosition(fixturePosition());
      yield* runProgramCycle(program, { fallbackMs: 2_500 });
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(100);
      const equity = yield* db
        .getMetadata(`dailyBaseline:${WALLET}:primary:equityUsd`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const pause = yield* db
        .getSafetyPause(WALLET, "primary")
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const closed = yield* db.getClosedPositions();
      return { decisions, equity, pause, closed };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            decisions: ReadonlyArray<DecisionRow>;
            equity: string | null;
            pause: { reason: string; resolvedAt: number | null } | null;
            closed: ReadonlyArray<PositionRecord>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(exitCalls.count).toBe(1);
    expect(outcome.closed.some((p) => p.positionId === POS_ID)).toBe(true);
    expect(outcome.decisions.some((d) => d.action === "EXIT" && d.executed)).toBe(true);
    // Seeded contribution was $100 (not the latest $200 mark): 1000 - 100 = 900.
    expect(Number(outcome.equity)).toBeCloseTo(900, 6);
    // Post-reap portfolio $850 vs corrected baseline $900 is a genuine 5.56%
    // drawdown and must arm the pause using the refreshed post-execution value.
    expect(outcome.pause?.reason).toBe("daily_drawdown");
  }, 20_000);

  it("retries failed baseline persistence without repeating subtraction and closes the position", async () => {
    const today = todayUtc();
    const exitCalls = { count: 0 };
    let failDailyWriteOnce = false;
    let dailyWriteCalls = 0;
    const layer = makeTestLayer({
      adapter: baselineAdapter({ walletBalanceUsd: 850, markUsd: 200, exitCalls }),
      configOverrides: {
        watchlistPools: [POOL],
        paperTrading: false,
        autonomousTokenMode: "canary",
        autoUpdate: false,
        taGateEnabled: false,
        scanIntervalMs: 500,
        dustExitUsd: 2_000,
        maxDailyDrawdownPct: 99,
      },
      wrapDb: (base) => ({
        setMetadataBatch: (entries) => {
          const isDailyBaseline = entries.some((entry) => entry.key.startsWith("dailyBaseline:"));
          if (isDailyBaseline) {
            dailyWriteCalls += 1;
            if (failDailyWriteOnce) {
              failDailyWriteOnce = false;
              return Effect.fail(new Error("metadata busy"));
            }
          }
          return base.setMetadataBatch(entries);
        },
      }),
    });
    const test = Effect.gen(function* () {
      const db = yield* DbService;
      yield* persistDailyEquityBaseline(
        db,
        SCOPE,
        { day: today, equityUsd: 1_000 },
        { day: today, contributions: { [POS_ID]: 100 } },
      );
      yield* db.savePosition(fixturePosition());
      failDailyWriteOnce = true;
      dailyWriteCalls = 0;
      // Two cycles at the 500ms scan interval: cycle 1 fails the baseline
      // write, cycle 2 retries it (absolute write, no double subtraction).
      yield* runProgramCycle(program, { fallbackMs: 4_000, cycles: 2 });
      const equity = yield* db
        .getMetadata(`dailyBaseline:${WALLET}:primary:equityUsd`)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const closed = yield* db.getClosedPositions();
      const audit = yield* AuditService;
      const decisions = yield* audit.getRecentDecisions(100);
      return { equity, closed, decisions };
    });
    const outcome = await Effect.runPromise(
      asOwner<
        Effect.Effect<
          {
            equity: string | null;
            closed: ReadonlyArray<PositionRecord>;
            decisions: ReadonlyArray<DecisionRow>;
          },
          Error,
          never
        >
      >(Effect.provide(test, layer)),
    );

    expect(outcome.closed.some((p) => p.positionId === POS_ID)).toBe(true);
    expect(outcome.decisions.some((d) => d.action === "EXIT" && d.executed)).toBe(true);
    expect(dailyWriteCalls).toBeGreaterThanOrEqual(2);
    // Absolute retry: still 900, never double-subtracted to 800.
    expect(Number(outcome.equity)).toBeCloseTo(900, 6);
  }, 20_000);
});
