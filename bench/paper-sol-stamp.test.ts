/**
 * Paper entry SOL stamp (#594). A paper ENTER used to fall back to the static
 * `SOL_PRICE_USD` config value when the cycle had no validated SOL price, and
 * stamped that fallback as the position's `entrySolPriceUsd`.
 *
 * That value is not a measurement, and it is later paired with a VALIDATED live
 * exit price in the SOL-denominated launch take-profit
 * (`proceeds_usd / exitSol >= deposited_usd / entrySol * (1 + tp)`). Mixing an
 * unvalidated entry price with a live exit price turns the denomination ratio
 * into a phantom SOL move: with the shipped `SOL_PRICE_USD=150` against a ~$59
 * market, a +15%-SOL take-profit fired at a 54.6% LOSS. Paper is also the only
 * surface where a SOL-denominated take-profit can be A/B-measured at all, so
 * the phantom made that comparison impossible.
 *
 * The rule now matches live ENTER (#620): the entry stamp is the validated
 * cycle price or NULL.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { executePaper } from "../engine/cycle/paper-execution.js";
import { launchEquityTakeProfitTriggered } from "../engine/cycle/launch-helpers.js";
import type { PositionRecord } from "../engine/db-service.js";
import type { AgentDecision } from "../engine/types.js";

const POOL = "PaperSolStampPool11111111111111111111111111111";
const CONFIG_SOL_PRICE = 150;
const LIVE_SOL_PRICE = 59.1;

const pool = {
  activeBinId: 5000,
  binStep: 10,
  tokenXSymbol: "SOL",
  tokenYSymbol: "USDC",
  currentPrice: 150,
};

function strategy() {
  return {
    computeMetrics: () => {
      throw new Error("not used");
    },
    checkVolumeAuthenticity: () => ({ score: 1, flags: [] }),
    computeBinUtilization: () => 1,
    computeFeeIlRatio: () => 1,
    recommendBinRange: (active: number) => ({ lowerBinId: active - 20, upperBinId: active + 20 }),
    passesPreFilter: () => true,
  };
}

function enterDecision(): AgentDecision {
  return {
    action: "ENTER",
    poolAddress: POOL,
    confidence: 0.8,
    reasoning: "paper SOL stamp test",
    positionSizeUsd: 100,
  };
}

/** Run one paper ENTER and return the tracked position it stamped. */
async function paperEnter(cycleSolPriceUsd?: number): Promise<PositionRecord> {
  const trackedPositions = new Map<string, PositionRecord>();
  const db = {
    savePosition: () => Effect.void,
    savePositionEvent: () => Effect.void,
    closePosition: () => Effect.void,
    markClosePendingVerification: () => Effect.void,
    clearClosePendingVerification: () => Effect.void,
    getPendingCloseVerificationPositions: () => Effect.succeed([]),
    markPaperExited: () => Effect.void,
    recordSignalOutcome: () => Effect.void,
  };
  await Effect.runPromise(
    executePaper(
      {
        rugExitLossPct: 0.5,
        rugTokenBlockMs: 604_800_000,
        stablecoinMints: new Set<string>(),
        runnerSwapCostPct: 0.005,
        feeCaptureHarvestCostUsd: 0.01,
        feeCaptureConversionCostPct: 0.05,
        harvestTxCostUsdEst: 0.001,
        solPriceUsd: CONFIG_SOL_PRICE,
        ...(cycleSolPriceUsd !== undefined ? { cycleSolPriceUsd } : undefined),
        // SAFETY: the fixture stubs every DbApi member the ENTER path touches and
        // the run is asserted through the tracked-position map, not the db.
        db: db as never,
        trackedPositions,
        strategy: strategy(),
        entryStrategySpec: "spot",
      },
      enterDecision(),
      pool,
    ),
  );
  const [position] = Array.from(trackedPositions.values());
  if (position === undefined) throw new Error("paper ENTER produced no tracked position");
  return position;
}

describe("paper entry SOL stamp (#594)", () => {
  it("stamps NULL without a validated cycle price instead of the config fallback", async () => {
    // The bug: the config SOL_PRICE_USD=150 was stamped as a measurement, and
    // the SOL take-profit then fired at a 54.6% loss against a $59 exit price.
    expect((await paperEnter()).entrySolPriceUsd).toBeNull();
  });

  it("stamps the validated cycle price when the cycle has one", async () => {
    expect((await paperEnter(LIVE_SOL_PRICE)).entrySolPriceUsd).toBe(LIVE_SOL_PRICE);
  });

  it("cannot fire a SOL-denominated take-profit from an unmeasured entry stamp", async () => {
    const position = await paperEnter();
    const fire = (multiple: number): boolean =>
      launchEquityTakeProfitTriggered({
        currentValueUsd: position.depositedUsd * multiple,
        cumulativeFeesClaimedUsd: 0,
        cumulativeRewardsClaimedUsd: 0,
        depositedUsd: position.depositedUsd,
        thresholdPct: 0.15,
        denomination: "sol",
        entrySolPriceUsd: position.entrySolPriceUsd ?? null,
        exitSolPriceUsd: LIVE_SOL_PRICE,
      });
    // At a 54.6% loss the pre-fix stamp (config 150 vs live 59.1) reported a
    // take-profit hit; an unknown entry price must disable the trigger instead.
    expect(fire(0.454)).toBe(false);
    expect(fire(1.5)).toBe(false);
  });
});

describe("paper entry SOL stamp on a REUSED live identity (#594)", () => {
  it("clears the previous entry's stamp on the row instead of letting COALESCE keep it", async () => {
    // Reuse path: a paper-exited live row is hydrated, the next paper ENTER on
    // that pool takes the same position id, and savePosition upserts with
    // COALESCE — so a NULL stamp cannot overwrite the stored one. The bug: the
    // row kept the PREVIOUS entry's stamp (here the 150 config fixture) while
    // the position tracked NULL, and a restart re-hydrated the phantom stamp
    // that the SOL-denominated take-profit divides live proceeds by.
    const { DbLive } = await import("../engine/db-service.js");
    const { DbService } = await import("../engine/services.js");
    const { makePosition } = await import("./helpers.js");
    const { Effect } = await import("effect");

    const out = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          const liveRow = makePosition({
            positionId: "live-reused",
            positionPubKey: "live-reused",
            poolAddress: POOL,
            depositedUsd: 100,
            currentValueUsd: 100,
            paperExitedAt: 1,
            entrySolPriceUsd: CONFIG_SOL_PRICE,
          });
          yield* db.savePosition(liveRow);
          const trackedPositions = new Map<string, PositionRecord>([[liveRow.positionId, liveRow]]);
          const deps = {
            rugExitLossPct: 0.5,
            rugTokenBlockMs: 604_800_000,
            stablecoinMints: new Set<string>(),
            runnerSwapCostPct: 0.005,
            feeCaptureHarvestCostUsd: 0.01,
            feeCaptureConversionCostPct: 0.05,
            harvestTxCostUsdEst: 0.001,
            solPriceUsd: CONFIG_SOL_PRICE,
            // SAFETY: DbLive satisfies DbApi; the cast only satisfies the
            // fixture-shaped dep type the paper executor declares.
            db: db as never,
            trackedPositions,
            strategy: strategy(),
            entryStrategySpec: "spot" as const,
          };
          // SAFETY: the fixture supplies every member the ENTER path reads
          // (rug/stablecoin/runner-cost knobs, db, tracked map, strategy).
          yield* executePaper(deps as never, enterDecision(), pool);
          const stored = yield* db.getPosition("live-reused");
          const tracked = trackedPositions.get("live-reused");
          return {
            stored: stored?.entrySolPriceUsd ?? null,
            tracked: tracked?.entrySolPriceUsd ?? null,
          };
        }),
        DbLive(":memory:"),
      ),
    );

    expect(out.tracked).toBeNull();
    // The invariant: the row's stamp always describes the row's own entry.
    expect(out.stored).toBeNull();
  });
});
