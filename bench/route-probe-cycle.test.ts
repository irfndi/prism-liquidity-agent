import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { SOL_MINT } from "../engine/constants.js";
import { SwapQuoteError, SwapValidationError } from "../engine/errors.js";
import { program } from "../engine/program.js";
import type { ScreenedPool, ScreenerApi, SwapQuote, SwapRequest } from "../engine/services.js";
import { asOwner, makeAdapter, makeTestLayer, runProgramCycle } from "./helpers.js";

const MINT_COUNT = 5;

function screenedPools(count = MINT_COUNT): ReadonlyArray<ScreenedPool> {
  return Array.from({ length: count }, (_, i) => ({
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

function quoteSuccess(request: SwapRequest): SwapQuote {
  return {
    request,
    outAmountAtomic: 1_000_000n,
    minimumOutAmountAtomic: 1_000_000n,
    priceImpactBps: 0,
    quotedAt: Date.now(),
    route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
    rawQuote: {},
  };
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
            return Effect.fail(
              new SwapValidationError({
                stage: "quote",
                reason: "route_mismatch",
                message: "Jupiter quote returned no usable route",
              }),
            );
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

  it("does not cache transient route-probe failures and recovers on the next cycle", async () => {
    const screener: ScreenerApi = {
      screenPools: () => Effect.succeed(screenedPools(1)),
    };
    let quoteCalls = 0;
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
            quoteCalls += 1;
            currentQuotes += 1;
            if (quoteCalls <= 2) {
              return Effect.fail(
                new SwapQuoteError({ message: "Jupiter quote failed: 429", status: 429 }),
              );
            }
            return Effect.succeed(quoteSuccess(request));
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

    const quotesByCycle: number[] = [];
    let currentQuotes = 0;
    const originalInfo = console.info;
    console.info = (...args: Parameters<typeof console.info>) => {
      if (args[0] === "Scan cycle complete") {
        quotesByCycle.push(currentQuotes);
        currentQuotes = 0;
      }
      return originalInfo.apply(console, args);
    };
    try {
      await Effect.runPromise(
        Effect.provide(
          asOwner<Effect.Effect<void, Error, never>>(
            runProgramCycle(program, { cycles: 3, fallbackMs: 5_000, settleMs: 50 }),
          ),
          layer,
        ),
      );
    } finally {
      console.info = originalInfo;
    }
    expect(quoteCalls).toBe(4);
    // Cycle 1: transient 429 -> not cached (2 probes). Cycle 2: success caches
    // both directions (2 probes). Cycle 3: cached positive -> zero probes.
    expect(quotesByCycle).toEqual([2, 2, 0]);
  }, 15_000);

  it("keeps probing every mint fairly when candidate order shuffles each cycle", async () => {
    const basePools = screenedPools();
    let screenCall = 0;
    const screener: ScreenerApi = {
      screenPools: () => {
        const shift = screenCall % basePools.length;
        screenCall += 1;
        return Effect.succeed([...basePools.slice(shift), ...basePools.slice(0, shift)]);
      },
    };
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
            const mint = request.inputMint === SOL_MINT ? request.outputMint : request.inputMint;
            quotesPerMint.set(mint, (quotesPerMint.get(mint) ?? 0) + 1);
            return Effect.fail(
              new SwapQuoteError({ message: "Jupiter quote failed: 429", status: 429 }),
            );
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

    await Effect.runPromise(
      Effect.provide(
        asOwner<Effect.Effect<void, Error, never>>(
          runProgramCycle(program, { cycles: 5, fallbackMs: 8_000, settleMs: 50 }),
        ),
        layer,
      ),
    );

    // 5 cycles × 2 fresh mints/cycle × 2 directions = 20 probes, split evenly
    // across all 5 mints regardless of per-cycle reordering and uncached
    // transient failures.
    expect(quotesPerMint.size).toBe(MINT_COUNT);
    expect([...quotesPerMint.values()]).toEqual(Array.from({ length: MINT_COUNT }, () => 4));
  }, 15_000);
});
