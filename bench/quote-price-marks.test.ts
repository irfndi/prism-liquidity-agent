import { describe, it, expect } from "vitest";
import * as Effect from "effect/Effect";
import { program } from "../engine/program.js";
import { DbService } from "../engine/services.js";
import type { PositionRecord } from "../engine/db-service.js";
import {
  makePool,
  makePosition,
  makeTestLayer,
  makeAdapter,
  makeDatapiStats,
  asOwner,
  runProgramCycle,
} from "./helpers.js";

const POOL = "QuotePool1111111111111111111111111111111111111";
const SOL_MINT = "So11111111111111111111111111111111111111112";

function solQuotedPosition(): PositionRecord {
  const position = makePosition({
    poolAddress: POOL,
    depositedUsd: 1000,
    currentValueUsd: 1000,
    entryPriceUsd: 150,
    entryAmountXUsd: 500,
    entryAmountYUsd: 500,
  });
  position.tokenXSymbol = "MEME";
  position.tokenYSymbol = "SOL";
  // Anchor stamped at ENTER when SOL was $100 (pool price 150 SOL/MEME).
  position.valuationAnchorPriceUsd = 150;
  position.valuationAnchorBinId = 5000;
  position.valuationAnchorValueUsd = 1000;
  position.valuationAnchorQuotePriceUsd = 100;
  return position;
}

async function runOneCycle(currentQuotePriceUsd: number | null): Promise<PositionRecord | null> {
  const layer = makeTestLayer({
    adapter: makeAdapter({
      [POOL]: makePool({
        address: POOL,
        tokenX: "MemeMint111111111111111111111111111111111111",
        tokenY: SOL_MINT,
        tokenXSymbol: "MEME",
        tokenYSymbol: "SOL",
        activeBinId: 5000,
        binStep: 10,
        // Pool price in QUOTE terms unchanged at 150 (SOL/MEME).
        currentPrice: 150,
        tvlUsd: 200_000,
      }),
    }),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tokenXPriceUsd: 30_000,
            tokenYPriceUsd: currentQuotePriceUsd,
          }),
        ),
    },
    configOverrides: { watchlistPools: [POOL], paperTrading: true },
  });
  const position = solQuotedPosition();
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    yield* db.savePosition(position);
    yield* runProgramCycle(program);
    return yield* db.getPosition(position.positionId);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<PositionRecord | null, Error, never>>(Effect.provide(test, layer)),
  );
}

describe("paper marks reprice with the quote token (#325, full program cycle)", () => {
  it("SOL doubling reprices current_value_usd ×2 in the DB row", async () => {
    const saved = await runOneCycle(200);
    expect(saved).not.toBeNull();
    expect(saved!.currentValueUsd).toBeCloseTo(2000, 6);
    expect(saved!.valuationAnchorQuotePriceUsd).toBe(100);
  }, 15_000);

  it("unknown current quote price keeps the legacy mark exactly", async () => {
    const saved = await runOneCycle(null);
    expect(saved).not.toBeNull();
    expect(saved!.currentValueUsd).toBeCloseTo(1000, 6);
  }, 15_000);
});
