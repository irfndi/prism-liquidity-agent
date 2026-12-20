import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { SOL_MINT } from "../engine/constants.js";
import { program } from "../engine/program.js";
import type { ScreenedPool, ScreenerApi, SwapQuote } from "../engine/services.js";
import { asOwner, makeAdapter, makeTestLayer, runProgramCycle } from "./helpers.js";

const MINT_COUNT = 5;

function screenedPools(): ReadonlyArray<ScreenedPool> {
  return Array.from({ length: MINT_COUNT }, (_, i) => ({
    address: `RoutePool${i}111111111111111111111111111111`,
    tvlUsd: 500_000,
    volume24hUsd: 100_000,
    fees24hUsd: 1_000,
    apr: 100,
    feeIlRatio: 2,
    volumeAuth: 1,
    binUtilization: 1,
    tokenX: `RouteMint${i}111111111111111111111111111111`,
    tokenY: SOL_MINT,
  }));
}

describe("live scan-cycle route-probe starvation guard", () => {
  it("caps fresh route probes per cycle and caches negative results across cycles", async () => {
    const screened = screenedPools();
    const screener: ScreenerApi = {
      screenPools: () => Effect.succeed(screened),
    };
    let currentQuotes: string[] = [];
    const quotesByCycle: string[][] = [];
    const quotesPerMint = new Map<string, number>();
    const adapter = makeAdapter(
      {},
      {
        getTokenPriceEvidence: (mints) =>
          Effect.succeed(
            mints
              .filter((mint) => mint !== SOL_MINT)
              .map((mint) => ({
                mint,
                priceUsd: 1,
                observedAt: Date.now(),
                fallbackUsed: false as const,
              })),
          ),
        getTokenPrices: (mints) =>
          Effect.succeed(
            Object.fromEntries(mints.map((mint) => [mint, mint === SOL_MINT ? 150 : 1])),
          ),
        getTokenDecimals: () => Effect.succeed(6),
        quoteSwap: (request): Effect.Effect<SwapQuote, Error> =>
          Effect.suspend(() => {
            currentQuotes.push(`${request.inputMint}:${request.outputMint}`);
            const mint = request.inputMint === SOL_MINT ? request.outputMint : request.inputMint;
            quotesPerMint.set(mint, (quotesPerMint.get(mint) ?? 0) + 1);
            return Effect.fail(new Error("no route"));
          }),
      },
    );
    const layer = makeTestLayer({
      adapter,
      screener,
      configOverrides: {
        paperTrading: true,
        autonomousTokenMode: "shadow",
        candidateMinPoolAgeMs: 0,
        scanIntervalMs: 40,
        autoUpdate: false,
        agentHttpPort: 0,
      },
    });

    const originalInfo = console.info;
    console.info = (...args: Parameters<typeof console.info>) => {
      if (args[0] === "Scan cycle complete") {
        quotesByCycle.push([...currentQuotes]);
        currentQuotes = [];
      }
      return originalInfo.apply(console, args);
    };
    try {
      await Effect.runPromise(
        Effect.provide(
          asOwner<Effect.Effect<void, Error, never>>(
            runProgramCycle(program, { cycles: 4, fallbackMs: 5_000, settleMs: 50 }),
          ),
          layer,
        ),
      );
    } finally {
      console.info = originalInfo;
    }

    // 5 uncached mints at 2 per cycle -> 4 quotes, 4 quotes, 2 quotes, then 0
    // because the negative results are cached (never re-quoted next cycle).
    expect(quotesByCycle.map((quotes) => quotes.length)).toEqual([4, 4, 2, 0]);
    expect(quotesByCycle.flat()).toHaveLength(10);
    expect(quotesPerMint.size).toBe(MINT_COUNT);
    expect([...quotesPerMint.values()]).toEqual(Array.from({ length: MINT_COUNT }, () => 2));
  }, 15_000);
});
