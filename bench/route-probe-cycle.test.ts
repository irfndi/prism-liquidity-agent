import { describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { SOL_MINT } from "../engine/constants.js";
import { SwapQuoteError, SwapValidationError } from "../engine/errors.js";
import { program } from "../engine/program.js";
import type { ScreenedPool, ScreenerApi, SwapQuote, SwapRequest } from "../engine/services.js";
import type { TokenCandidateRecord } from "../engine/types.js";
import {
  asOwner,
  isScanCycleCompleteLine,
  makeAdapter,
  makeTestLayer,
  runProgramCycle,
} from "./helpers.js";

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

function healthyPriceEvidence(mints: ReadonlyArray<string>) {
  return mints.map((mint) => ({
    mint,
    priceUsd: mint === SOL_MINT ? 150 : 1,
    observedAt: Date.now(),
    fallbackUsed: false as const,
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
      if (isScanCycleCompleteLine(args)) {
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
      if (isScanCycleCompleteLine(args)) {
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

  it("accumulates healthy scans and reaches eligibility for all 5 candidates across 10 cycles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    try {
      const screened = screenedPools();
      const screener: ScreenerApi = { screenPools: () => Effect.succeed(screened) };
      const adapter = makeAdapter(
        {},
        {
          getTokenPriceEvidence: (mints) => Effect.succeed(healthyPriceEvidence(mints)),
          getTokenPrices: (mints) =>
            Effect.succeed(
              Object.fromEntries(mints.map((mint) => [mint, mint === SOL_MINT ? 150 : 1])),
            ),
          getTokenDecimals: () => Effect.succeed(6),
          quoteSwap: (request): Effect.Effect<SwapQuote, Error> =>
            Effect.suspend(() => Effect.succeed(quoteSuccess(request))),
        },
      );
      const savedCandidates: TokenCandidateRecord[] = [];
      const layer = makeTestLayer({
        adapter,
        screener,
        configOverrides: {
          paperTrading: true,
          autonomousTokenMode: "shadow",
          candidateMinPoolAgeMs: 0,
          candidateMinHealthyScans: 2,
          scanIntervalMs: 40,
          autoUpdate: false,
          agentHttpPort: 0,
        },
        wrapDb: (base) => ({
          saveTokenCandidate: (candidate) => {
            savedCandidates.push(candidate);
            return base.saveTokenCandidate(candidate);
          },
        }),
      });
      const originalInfo = console.info;
      console.info = (...args: Parameters<typeof console.info>) => {
        if (isScanCycleCompleteLine(args)) {
          vi.setSystemTime(Date.now() + 11 * 60_000);
        }
        return originalInfo.apply(console, args);
      };
      try {
        await Effect.runPromise(
          Effect.provide(
            asOwner<Effect.Effect<void, Error, never>>(
              runProgramCycle(program, { cycles: 10, fallbackMs: 15_000, settleMs: 50 }),
            ),
            layer,
          ),
        );
      } finally {
        console.info = originalInfo;
      }

      const histories = new Map<string, TokenCandidateRecord[]>();
      for (const candidate of savedCandidates) {
        const history = histories.get(candidate.id) ?? [];
        history.push(candidate);
        histories.set(candidate.id, history);
      }
      expect(histories.size).toBe(MINT_COUNT);
      for (const history of histories.values()) {
        const counts = history.map((candidate) => candidate.healthyScanCount);
        for (let i = 1; i < counts.length; i += 1) {
          expect(counts[i]!).toBeGreaterThanOrEqual(counts[i - 1]!);
        }
        const firstEligible = history.findIndex((candidate) => candidate.state === "eligible");
        expect(firstEligible).toBeGreaterThanOrEqual(0);
        expect(
          history.slice(firstEligible).every((candidate) => candidate.state === "eligible"),
        ).toBe(true);
        expect(history.at(-1)?.healthyScanCount).toBeGreaterThanOrEqual(2);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it("keeps an eligible candidate eligible when its expired positive cache is deferred", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    try {
      const screened = screenedPools();
      const screener: ScreenerApi = { screenPools: () => Effect.succeed(screened) };
      let currentQuotes = 0;
      const quotesByCycle: number[] = [];
      const adapter = makeAdapter(
        {},
        {
          getTokenPriceEvidence: (mints) => Effect.succeed(healthyPriceEvidence(mints)),
          getTokenPrices: (mints) =>
            Effect.succeed(
              Object.fromEntries(mints.map((mint) => [mint, mint === SOL_MINT ? 150 : 1])),
            ),
          getTokenDecimals: () => Effect.succeed(6),
          quoteSwap: (request): Effect.Effect<SwapQuote, Error> =>
            Effect.suspend(() => {
              currentQuotes += 1;
              return Effect.succeed(quoteSuccess(request));
            }),
        },
      );
      const savedCandidates: TokenCandidateRecord[] = [];
      const layer = makeTestLayer({
        adapter,
        screener,
        configOverrides: {
          paperTrading: true,
          autonomousTokenMode: "shadow",
          candidateMinPoolAgeMs: 0,
          candidateMinHealthyScans: 2,
          candidateMinObservationMs: 0,
          scanIntervalMs: 40,
          autoUpdate: false,
          agentHttpPort: 0,
        },
        wrapDb: (base) => ({
          saveTokenCandidate: (candidate) => {
            savedCandidates.push(candidate);
            return base.saveTokenCandidate(candidate);
          },
        }),
      });
      const originalInfo = console.info;
      let completedCycles = 0;
      console.info = (...args: Parameters<typeof console.info>) => {
        if (isScanCycleCompleteLine(args)) {
          completedCycles += 1;
          quotesByCycle.push(currentQuotes);
          currentQuotes = 0;
          // After cycle 4 all caches are fresh; a 60-minute jump expires all
          // five while the 2-mint cap can probe only two in cycle 5.
          vi.setSystemTime(Date.now() + (completedCycles === 4 ? 60 : 11) * 60_000);
        }
        return originalInfo.apply(console, args);
      };
      try {
        await Effect.runPromise(
          Effect.provide(
            asOwner<Effect.Effect<void, Error, never>>(
              runProgramCycle(program, { cycles: 5, fallbackMs: 15_000, settleMs: 50 }),
            ),
            layer,
          ),
        );
      } finally {
        console.info = originalInfo;
      }

      // Cycle 5 probed only the 2-mint cap (4 directional quotes); the other
      // 3 candidates had expired positive caches and were deferred.
      expect(quotesByCycle[4]).toBe(4);
      const cycleFiveCandidates = savedCandidates.slice(-MINT_COUNT);
      expect(cycleFiveCandidates).toHaveLength(MINT_COUNT);
      expect(cycleFiveCandidates.every((candidate) => candidate.state === "eligible")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it("demotes a candidate when a probed or negatively cached route is unavailable", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
    try {
      const screener: ScreenerApi = { screenPools: () => Effect.succeed(screenedPools(1)) };
      let currentQuotes = 0;
      const quotesByCycle: number[] = [];
      let unroutable = false;
      const adapter = makeAdapter(
        {},
        {
          getTokenPriceEvidence: (mints) => Effect.succeed(healthyPriceEvidence(mints)),
          getTokenPrices: (mints) =>
            Effect.succeed(
              Object.fromEntries(mints.map((mint) => [mint, mint === SOL_MINT ? 150 : 1])),
            ),
          getTokenDecimals: () => Effect.succeed(6),
          quoteSwap: (request): Effect.Effect<SwapQuote, Error> =>
            Effect.suspend(() => {
              currentQuotes += 1;
              if (unroutable) {
                return Effect.fail(
                  new SwapValidationError({
                    stage: "quote",
                    reason: "route_mismatch",
                    message: "Jupiter quote returned no usable route",
                  }),
                );
              }
              return Effect.succeed(quoteSuccess(request));
            }),
        },
      );
      const savedCandidates: TokenCandidateRecord[] = [];
      const layer = makeTestLayer({
        adapter,
        screener,
        configOverrides: {
          paperTrading: true,
          autonomousTokenMode: "shadow",
          candidateMinPoolAgeMs: 0,
          candidateMinHealthyScans: 2,
          candidateMinObservationMs: 0,
          scanIntervalMs: 40,
          autoUpdate: false,
          agentHttpPort: 0,
        },
        wrapDb: (base) => ({
          saveTokenCandidate: (candidate) => {
            savedCandidates.push(candidate);
            return base.saveTokenCandidate(candidate);
          },
        }),
      });
      const originalInfo = console.info;
      let completedCycles = 0;
      console.info = (...args: Parameters<typeof console.info>) => {
        if (isScanCycleCompleteLine(args)) {
          completedCycles += 1;
          quotesByCycle.push(currentQuotes);
          currentQuotes = 0;
          if (completedCycles === 1) {
            vi.setSystemTime(Date.now() + 11 * 60_000);
          } else if (completedCycles === 2) {
            // Expire the positive cache before switching the route to
            // definitively unroutable.
            unroutable = true;
            vi.setSystemTime(Date.now() + 60 * 60_000);
          } else {
            // Stay inside the 5-minute negative-cache TTL for cycle 4.
            vi.setSystemTime(Date.now() + 60_000);
          }
        }
        return originalInfo.apply(console, args);
      };
      try {
        await Effect.runPromise(
          Effect.provide(
            asOwner<Effect.Effect<void, Error, never>>(
              runProgramCycle(program, { cycles: 4, fallbackMs: 15_000, settleMs: 50 }),
            ),
            layer,
          ),
        );
      } finally {
        console.info = originalInfo;
      }

      expect(quotesByCycle).toEqual([2, 0, 2, 0]);
      expect(savedCandidates.at(-3)?.state).toBe("eligible");
      const lastTwoCycles = savedCandidates.slice(-2);
      expect(lastTwoCycles.every((candidate) => candidate.state === "observing")).toBe(true);
      expect(lastTwoCycles.every((candidate) => candidate.healthyScanCount === 0)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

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
