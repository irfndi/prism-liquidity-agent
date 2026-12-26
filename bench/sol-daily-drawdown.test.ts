/**
 * E2E: SOL-denominated daily drawdown through program + DB.
 *
 * Scenario (the SOL-beta masking case): USD equity flat vs the day baseline
 * ($1000 = $800 wallet + $200 mark) while the live SOL price doubled since
 * the seed ($100 -> $200), so SOL equity halved (10 -> 5 SOL, 50% SOL
 * drawdown). The USD gate must stay quiet; the opt-in SOL gate must arm the
 * same `daily_drawdown` pause. Negative controls: gate disabled, and SOL
 * price unavailable, must both leave the agent unpaused (USD unchanged).
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { DbService, type AdapterApi } from "../engine/services.js";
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
} from "./helpers.js";
import type { AppConfig } from "../engine/config-service.js";

const POOL = "SolDrawdownPool11111111111111111111111111111";
const POS_ID = "live-sol-drawdown-pos";
const WALLET = "SolDrawdownWallet11111111111111111111111111";
const SCOPE = { walletAddress: WALLET, agentInstanceId: "primary" };

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function solAdapter(input: {
  solPrice: number | null;
  walletReadFails?: boolean | undefined;
  coherentValuation?:
    | {
        readonly walletBalanceUsd: number;
        readonly solPriceUsd: number | null;
      }
    | undefined;
  tokenSolPrice?: number | null | undefined;
}): AdapterApi {
  const independentPrice = input.tokenSolPrice !== undefined ? input.tokenSolPrice : input.solPrice;
  return makeAdapter(
    { [POOL]: makePool({ address: POOL, tvlUsd: 60_000, currentPrice: 42 }) },
    {
      hasWallet: () => true,
      getWalletAddress: () => WALLET,
      getWalletBalanceUsd: () =>
        input.walletReadFails === true
          ? Effect.fail(new Error("wallet RPC down"))
          : Effect.succeed(800),
      getWalletValuation: () => {
        if (input.walletReadFails === true) {
          return Effect.fail(new Error("wallet RPC down"));
        }
        if (input.coherentValuation !== undefined) {
          return Effect.succeed(input.coherentValuation);
        }
        return Effect.succeed({ walletBalanceUsd: 800, solPriceUsd: independentPrice });
      },
      getWalletHoldings: () => Effect.succeed(new Map()),
      getNativeSolBalance: () => Effect.succeed(5_000_000_000n),
      getTokenPrices: () =>
        Effect.succeed(
          independentPrice === null
            ? { [USDC_MINT]: 1, FakeToken: 1 }
            : { [SOL_MINT]: independentPrice, [USDC_MINT]: 1, FakeToken: 1 },
        ),
      getTokenDecimals: () => Effect.succeed(6),
      getPositionValueUsd: () => Effect.succeed(200),
      getPositions: () => Effect.succeed([{ id: POS_ID }]),
      getAllWalletPositions: () =>
        Effect.succeed([
          { poolAddress: POOL, positionPubKey: POS_ID, lowerBinId: 4980, upperBinId: 5020 },
        ]),
    },
  );
}

function fixturePosition(): PositionRecord {
  return makePosition({
    poolAddress: POOL,
    positionId: POS_ID,
    positionPubKey: POS_ID,
    depositedUsd: 200,
    currentValueUsd: 200,
    highestValueUsd: 200,
    timestamp: Date.now() - 3_600_000,
    entryPriceUsd: 42,
    entryAmountXUsd: 100,
    entryAmountYUsd: 100,
    entryOverheadUsd: 2,
  });
}

async function runScenario(input: {
  solPrice: number | null;
  solGateEnabled: boolean;
  seedSolBaseline: boolean;
  walletReadFails?: boolean | undefined;
  coherentValuation?:
    | {
        readonly walletBalanceUsd: number;
        readonly solPriceUsd: number | null;
      }
    | undefined;
  tokenSolPrice?: number | null | undefined;
}): Promise<{
  pause: { reason: string; resolvedAt: number | null } | null;
  equitySolMeta: string | null;
  solPriceMeta: string | null;
}> {
  const layer = makeTestLayer({
    adapter: solAdapter({
      solPrice: input.solPrice,
      walletReadFails: input.walletReadFails,
      coherentValuation: input.coherentValuation,
      tokenSolPrice: input.tokenSolPrice,
    }),
    configOverrides: {
      watchlistPools: [POOL],
      paperTrading: false,
      autonomousTokenMode: "canary",
      autoUpdate: false,
      taGateEnabled: false,
      scanIntervalMs: 3_600_000,
      maxDailyDrawdownPct: 5,
      paperPortfolioUsd: 100,
      solDailyDrawdownTelemetryEnabled: true,
      solDailyDrawdownEnabled: input.solGateEnabled,
      maxSolDailyDrawdownPct: 5,
    } satisfies Partial<AppConfig>,
  });
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (input.seedSolBaseline) {
      // Day-start seed: $1000 equity at $100/SOL = 10 SOL. USD equity is
      // still $1000 now (flat); only the SOL conversion price moved.
      yield* persistDailyEquityBaseline(db, SCOPE, {
        day: todayUtc(),
        equityUsd: 1000,
        equitySol: 10,
        solPriceUsd: 100,
      });
    }
    yield* db.savePosition(fixturePosition());
    yield* runProgramCycle(program, { fallbackMs: 2_500 });
    const pause = yield* db
      .getSafetyPause(WALLET, "primary")
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const equitySolMeta = yield* db
      .getMetadata(`dailyBaseline:${WALLET}:primary:equitySol`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const solPriceMeta = yield* db
      .getMetadata(`dailyBaseline:${WALLET}:primary:solPriceUsd`)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return { pause, equitySolMeta, solPriceMeta };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<Awaited<ReturnType<typeof runScenario>>, Error, never>>(
      Effect.provide(test, layer),
    ),
  );
}

describe("SOL daily drawdown gate (program E2E)", () => {
  it("arms daily_drawdown on a SOL-only breach with USD flat", async () => {
    const outcome = await runScenario({
      solPrice: 200,
      solGateEnabled: true,
      seedSolBaseline: true,
    });
    expect(outcome.pause?.reason).toBe("daily_drawdown");
    expect(outcome.pause?.resolvedAt).toBeNull();
  }, 20_000);

  it("stays quiet with the SOL gate disabled (telemetry never blocks)", async () => {
    const outcome = await runScenario({
      solPrice: 200,
      solGateEnabled: false,
      seedSolBaseline: true,
    });
    expect(outcome.pause).toBeNull();
  }, 20_000);

  it("stays quiet when the live SOL price is unavailable (fail-closed)", async () => {
    const outcome = await runScenario({
      solPrice: null,
      solGateEnabled: true,
      seedSolBaseline: true,
    });
    expect(outcome.pause).toBeNull();
  }, 20_000);

  it("seeds the SOL baseline at rollover from the live price (telemetry)", async () => {
    const outcome = await runScenario({
      solPrice: 200,
      solGateEnabled: false,
      seedSolBaseline: false,
    });
    // $1000 measured equity at $200/SOL, no closes today -> 5 SOL baseline.
    expect(Number(outcome.equitySolMeta)).toBeCloseTo(5, 9);
    expect(Number(outcome.solPriceMeta)).toBe(200);
    expect(outcome.pause).toBeNull();
  }, 20_000);

  it("uses the wallet valuation's coherent SOL price, not a newer independent price", async () => {
    // Cached wallet snapshot: $800 wallet + $200 mark = $1000 at the snapshot's
    // $100/SOL = 10 SOL (matches the seeded baseline). An independent price
    // read 20s later says $110/SOL (would fabricate 9.09% SOL drawdown > 5%).
    const outcome = await runScenario({
      solPrice: 110,
      solGateEnabled: true,
      seedSolBaseline: true,
      coherentValuation: { walletBalanceUsd: 800, solPriceUsd: 100 },
      tokenSolPrice: 110,
    });
    expect(outcome.pause).toBeNull();
  }, 20_000);

  it("leaves the daily baseline unseeded when the live wallet read fails (no stale/config fallback)", async () => {
    const outcome = await runScenario({
      solPrice: 200,
      solGateEnabled: true,
      seedSolBaseline: false,
      walletReadFails: true,
    });
    expect(outcome.equitySolMeta).toBeNull();
    expect(outcome.solPriceMeta).toBeNull();
    expect(outcome.pause).toBeNull();
  }, 20_000);

  it("does not arm or resolve daily_drawdown from a stale wallet when the live wallet read fails", async () => {
    const outcome = await runScenario({
      solPrice: 200,
      solGateEnabled: true,
      seedSolBaseline: true,
      walletReadFails: true,
    });
    // Baseline $1000; stale paperPortfolioUsd seed ($100) + $200 mark would
    // look like a 70% drawdown if treated as measured equity.
    expect(outcome.pause).toBeNull();
  }, 20_000);
});
