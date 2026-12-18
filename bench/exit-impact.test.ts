// AX-X exit-impact gate (engine/exit-impact.ts + program execution tail).
//
// Failure modes written first (the gate must survive each):
//  1. A hot/runner entry whose worst-case exit leg sells >5% below spot
//     is SKIPPED audited ([exit-impact]) — never executed, no backoff.
//  2. A liquid leg (quote within tolerance) proceeds untouched.
//  3. A Jupiter quote failure / unpriceable leg fails OPEN (proceeds,
//     warn + `[exit-impact unavailable]` audit note) — infra must not
//     halt the lane.
//  4. The normal lane never probes (kernel lane gate).
//  5. Both-major pools (SOL/USDC) never probe — liquid by construction.
//  6. Disabled gate / infinite ceiling proceeds (mutation control: the
//     high-impact case must flip to executed when the gate is disabled).
//  7. Unknown impact (null prices/zero spot) never blocks.
import { describe, it, expect, vi } from "vitest";
import { Effect } from "effect";
import { program } from "../engine/program.js";
import { AuditService, type SwapQuote, type SwapRequest } from "../engine/services.js";
import {
  atomicAmountToUsd,
  computeExitImpactPct,
  exceedsExitImpactPct,
  probeExitImpactQuote,
  resolveExitImpactProbe,
  type ExitImpactProbeInput,
} from "../engine/exit-impact.js";
import {
  makePool,
  makeAdapter,
  makeDatapiStats,
  makeTestLayer,
  asOwner,
  type DecisionRow,
  runProgramCycle,
} from "./helpers.js";
import { SOL_MINT } from "../engine/constants.js";
import type { AppConfig } from "../engine/config-service.js";

const MEME_MINT = "MemeToken1111111111111111111111111111111111111";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function baseInput(overrides: Partial<ExitImpactProbeInput> = {}): ExitImpactProbeInput {
  return {
    lane: "hot-window",
    positionSizeUsd: 30,
    singleSided: false,
    solFundedQuoteDeposit: false,
    tokenXMint: SOL_MINT,
    tokenYMint: MEME_MINT,
    tokenXPriceUsd: 150,
    tokenYPriceUsd: 2,
    majorMints: new Set([SOL_MINT, USDC_MINT]),
    ...overrides,
  };
}

describe("resolveExitImpactProbe (lane + worst-case leg)", () => {
  it("probes a two-sided hot-window entry at the non-major leg's half", () => {
    const probe = resolveExitImpactProbe(baseInput());
    expect(probe).toEqual({
      sellMint: MEME_MINT,
      buyMint: SOL_MINT,
      sellAmountUsd: 15,
      sellPriceUsd: 2,
      buyPriceUsd: 150,
    });
  });

  it("never probes the normal or fallen-angel lane by default", () => {
    expect(resolveExitImpactProbe(baseInput({ lane: "normal" }))).toBeNull();
    expect(resolveExitImpactProbe(baseInput({ lane: "fallen-angel" }))).toBeNull();
    expect(resolveExitImpactProbe(baseInput({ lane: undefined }))).toBeNull();
  });

  it("probes the normal lane only when the opt-in flag is set", () => {
    const normal = resolveExitImpactProbe(baseInput({ lane: "normal", normalLaneEnabled: true }));
    expect(normal?.sellMint).toBe(MEME_MINT);
    expect(normal?.sellAmountUsd).toBe(15);
    expect(normal).toEqual(
      resolveExitImpactProbe(baseInput({ lane: "normal", allowNormalLane: true })),
    );
    // Undefined lane is the normal lane too when opted in.
    expect(
      resolveExitImpactProbe(baseInput({ lane: undefined, normalLaneEnabled: true })),
    ).not.toBeNull();
    // Hot/launch remain probed without the normal-lane flag; fallen-angel stays off.
    expect(resolveExitImpactProbe(baseInput({ lane: "hot-window" }))).not.toBeNull();
    expect(
      resolveExitImpactProbe(baseInput({ lane: "fallen-angel", normalLaneEnabled: true })),
    ).toBeNull();
  });

  it("probes a launch entry at 100% when single-sided", () => {
    const probe = resolveExitImpactProbe(baseInput({ lane: "launch", singleSided: true }));
    expect(probe?.sellAmountUsd).toBe(30);
  });

  it("probes a SOL-funded quote deposit at 100% (single-sided traversal)", () => {
    const probe = resolveExitImpactProbe(baseInput({ solFundedQuoteDeposit: true }));
    expect(probe?.sellAmountUsd).toBe(30);
  });

  it("skips both-major pools (liquid by construction)", () => {
    expect(
      resolveExitImpactProbe(baseInput({ tokenYMint: USDC_MINT, tokenYPriceUsd: 1 })),
    ).toBeNull();
  });

  it("sells tokenX when both legs are non-major", () => {
    const probe = resolveExitImpactProbe(
      baseInput({
        tokenXMint: MEME_MINT,
        tokenXPriceUsd: 3,
        tokenYMint: "OtherTok11111111111111111111111111111111111",
        tokenYPriceUsd: 4,
      }),
    );
    expect(probe?.sellMint).toBe(MEME_MINT);
    expect(probe?.sellAmountUsd).toBe(15);
  });

  it("returns null (no probe) for unpriceable sell legs and dead sizes", () => {
    expect(resolveExitImpactProbe(baseInput({ tokenYPriceUsd: null }))).toBeNull();
    expect(resolveExitImpactProbe(baseInput({ tokenYPriceUsd: 0 }))).toBeNull();
    expect(resolveExitImpactProbe(baseInput({ positionSizeUsd: 0 }))).toBeNull();
    expect(resolveExitImpactProbe(baseInput({ positionSizeUsd: undefined }))).toBeNull();
    expect(resolveExitImpactProbe(baseInput({ positionSizeUsd: Number.NaN }))).toBeNull();
  });

  it("carries a null buy price through (probe fails open downstream)", () => {
    const probe = resolveExitImpactProbe(baseInput({ tokenXPriceUsd: null }));
    expect(probe?.sellMint).toBe(MEME_MINT);
    expect(probe?.buyPriceUsd).toBeNull();
  });
});

describe("computeExitImpactPct / exceedsExitImpactPct", () => {
  it("computes the field loss: $29.73 spot -> $25.06 quoted is ~15.7%", () => {
    const impact = computeExitImpactPct(25.06, 29.73);
    expect(impact).not.toBeNull();
    expect(impact ?? Number.NaN).toBeCloseTo(0.157, 2);
    expect(exceedsExitImpactPct(impact, 0.05, true)).toBe(true);
  });

  it("blocks only strictly above the ceiling", () => {
    expect(exceedsExitImpactPct(0.05, 0.05, true)).toBe(false);
    expect(exceedsExitImpactPct(0.050001, 0.05, true)).toBe(true);
    expect(exceedsExitImpactPct(0.01, 0.05, true)).toBe(false);
  });

  it("never blocks on unknown inputs or a disabled/non-finite gate", () => {
    expect(computeExitImpactPct(null, 15)).toBeNull();
    expect(computeExitImpactPct(10, 0)).toBeNull();
    expect(computeExitImpactPct(-1, 15)).toBeNull();
    expect(exceedsExitImpactPct(null, 0.05, true)).toBe(false);
    expect(exceedsExitImpactPct(0.9, 0.05, false)).toBe(false);
    expect(exceedsExitImpactPct(0.9, undefined, true)).toBe(false);
    expect(exceedsExitImpactPct(0.9, Number.POSITIVE_INFINITY, true)).toBe(false);
  });

  it("a quoted zero is a real outcome (impact 1), quoted-above-spot is negative", () => {
    expect(computeExitImpactPct(0, 15)).toBe(1);
    expect(computeExitImpactPct(16, 15)).toBeLessThan(0);
  });
});

describe("atomicAmountToUsd", () => {
  it("converts atomic amounts at spot", () => {
    expect(atomicAmountToUsd(7_500_000_000n, 9, 2)).toBe(15);
    expect(atomicAmountToUsd(100_000_000n, 9, 150)).toBe(15);
  });

  it("rejects unpriceable shapes", () => {
    expect(atomicAmountToUsd(100n, 9, null)).toBeNull();
    expect(atomicAmountToUsd(100n, -1, 2)).toBeNull();
    expect(atomicAmountToUsd(-5n, 9, 2)).toBeNull();
    expect(atomicAmountToUsd(100n, 9, -2)).toBeNull();
  });
});

function fakeQuote(effect: Effect.Effect<SwapQuote, Error>) {
  const calls: SwapRequest[] = [];
  return {
    calls,
    quoteSwap: (request: SwapRequest) =>
      Effect.sync(() => {
        calls.push(request);
      }).pipe(Effect.flatMap(() => effect)),
  };
}

function quoteFor(request: SwapRequest, outAmountAtomic: bigint): SwapQuote {
  return {
    request,
    outAmountAtomic,
    minimumOutAmountAtomic: outAmountAtomic,
    priceImpactBps: 0,
    quotedAt: Date.now(),
    route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
    rawQuote: {},
  };
}

describe("probeExitImpactQuote", () => {
  const probe = resolveExitImpactProbe(baseInput());
  if (probe === null) throw new Error("fixture probe must resolve");
  const deps = {
    getTokenDecimals: () => Effect.succeed(9),
    maxSwapSlippageBps: 50,
  };

  it("classifies a 15.7%-impact quote as exceeds and quotes the worst-case leg", async () => {
    // Sell $15 of meme ($2) -> spot 0.1 SOL; quoted 0.0843 SOL = -15.7%.
    const { quoteSwap, calls } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 7_500_000_000n,
            slippageBps: 50,
          },
          84_300_000n,
        ),
      ),
    );
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
    );
    expect(outcome.status).toBe("exceeds");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.inputMint).toBe(MEME_MINT);
    expect(calls[0]?.outputMint).toBe(SOL_MINT);
    expect(calls[0]?.amountAtomic).toBe(7_500_000_000n);
  });

  it("classifies a 1%-impact quote as within", async () => {
    const { quoteSwap } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 7_500_000_000n,
            slippageBps: 50,
          },
          99_000_000n,
        ),
      ),
    );
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
    );
    expect(outcome.status).toBe("within");
  });

  it("fails open (unavailable) when the quote errors, is absent, or legs are unpriceable", async () => {
    const failing = fakeQuote(Effect.fail(new Error("Jupiter 429")));
    expect(
      (
        await Effect.runPromise(
          probeExitImpactQuote({ ...deps, quoteSwap: failing.quoteSwap }, probe, 0.05),
        )
      ).status,
    ).toBe("unavailable");
    expect(
      (
        await Effect.runPromise(
          probeExitImpactQuote({ ...deps, quoteSwap: undefined }, probe, 0.05),
        )
      ).status,
    ).toBe("unavailable");
    const noDecimals = {
      ...deps,
      quoteSwap: failing.quoteSwap,
      getTokenDecimals: () => Effect.fail(new Error("rpc down")),
    };
    expect((await Effect.runPromise(probeExitImpactQuote(noDecimals, probe, 0.05))).status).toBe(
      "unavailable",
    );
    const unpriceableBuy = { ...probe, buyPriceUsd: null };
    expect(
      (
        await Effect.runPromise(
          probeExitImpactQuote({ ...deps, quoteSwap: failing.quoteSwap }, unpriceableBuy, 0.05),
        )
      ).status,
    ).toBe("unavailable");
  });
});

// ─── Program integration: hot-window ENTER through the shared tail ─────────

const POOL = "PoolExitImpact11111111111111111111111111111111";
const SELL_MINT = "FakeToken1111111111111111111111111111111111"; // makePool default tokenY

function buildHotOverrides(opts: {
  exitImpactMaxPct?: number;
  exitImpactEnabled?: boolean;
}): Partial<AppConfig> {
  return {
    watchlistPools: [POOL],
    hotWindowEnabled: true,
    hotWindowEntrySizeUsd: 30,
    minPoolTvlUsd: 50_000,
    paperPortfolioUsd: 10_000,
    exitImpactEnabled: opts.exitImpactEnabled ?? true,
    exitImpactMaxPct: opts.exitImpactMaxPct ?? 0.05,
  };
}

function hotLayer(opts: {
  quote: (request: SwapRequest) => Effect.Effect<SwapQuote, Error>;
  exitImpactMaxPct?: number;
  exitImpactEnabled?: boolean;
}) {
  const enterSpy = vi.fn((_pool: string, _lower: number, _upper: number, sizeUsd: number) =>
    Effect.succeed({
      positionPubKey: "mock-pos",
      txSignature: "mock-tx",
      depositMode: "two-sided" as const,
      amountXUsd: sizeUsd / 2,
      amountYUsd: sizeUsd / 2,
      entryOverheadUsd: 2.96,
    }),
  );
  const layer = makeTestLayer({
    adapter: makeAdapter(
      {
        [POOL]: makePool({
          address: POOL,
          tokenXPriceUsd: 150,
          tokenYPriceUsd: 2,
        }),
      },
      {
        quoteSwap: opts.quote,
        enterPosition: enterSpy,
        getTokenDecimals: () => Effect.succeed(9),
      },
    ),
    datapi: {
      getPoolData: () =>
        Effect.succeed(
          makeDatapiStats({
            address: POOL,
            tvlUsd: 5_000,
            feeTvlRatio1h: 2,
            tokenXPriceUsd: 150,
            tokenYPriceUsd: 2,
          }),
        ),
    },
    configOverrides: buildHotOverrides(opts),
  });
  return { layer, enterSpy };
}

async function runOnce(
  layer: ReturnType<typeof makeTestLayer>,
): Promise<ReadonlyArray<DecisionRow>> {
  const test = Effect.gen(function* () {
    yield* runProgramCycle(program);
    const audit = yield* AuditService;
    return yield* audit.getRecentDecisions(50);
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<ReadonlyArray<DecisionRow>, Error, never>>(Effect.provide(test, layer)),
  );
}

// Spot out for the $15 worst-case sell at $150 SOL is 0.1 SOL = 1e8 atomic.
function impactQuote(fractionOfSpot: number) {
  return (request: SwapRequest): Effect.Effect<SwapQuote, Error> =>
    Effect.succeed(quoteFor(request, BigInt(Math.round(100_000_000 * fractionOfSpot))));
}

describe("exit-impact gate in the program tail (hot-window lane)", () => {
  it("skips a high-impact hot ENTER audited, without executing", async () => {
    const quoteSpy = vi.fn(impactQuote(0.843)); // -15.7% vs spot, the field loss
    const { layer, enterSpy } = hotLayer({ quote: quoteSpy });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact]"))).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(enterSpy).not.toHaveBeenCalled();
    expect(quoteSpy).toHaveBeenCalledTimes(1);
    const req = quoteSpy.mock.calls[0]?.[0];
    expect(req?.inputMint).toBe(SELL_MINT);
    expect(req?.outputMint).toBe(SOL_MINT);
    expect(req?.amountAtomic).toBe(7_500_000_000n);
  }, 15_000);

  it("proceeds when the quoted impact is within tolerance", async () => {
    const { layer } = hotLayer({ quote: impactQuote(0.99) });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact]"))).toBe(false);
  }, 15_000);

  it("fails OPEN with an audit note when the quote errors", async () => {
    const { layer } = hotLayer({
      quote: () => Effect.fail(new Error("Jupiter quote failed: 429")),
    });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact unavailable"))).toBe(true);
  }, 15_000);

  it("mutation control: an infinite ceiling disables the gate (high-impact entry proceeds)", async () => {
    const { layer } = hotLayer({
      quote: impactQuote(0.843),
      exitImpactMaxPct: Number.POSITIVE_INFINITY,
    });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact]"))).toBe(false);
  }, 15_000);

  it("mutation control: EXIT_IMPACT_ENABLED=false never probes", async () => {
    const quoteSpy = vi.fn(impactQuote(0.843));
    const { layer } = hotLayer({ quote: quoteSpy, exitImpactEnabled: false });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(quoteSpy).not.toHaveBeenCalled();
  }, 15_000);
});

describe("exit-impact gate in the program tail (normal lane opt-in)", () => {
  const NORMAL_POOL = "PoolExitImpactNormal111111111111111111111111";
  function normalLayer(opts: {
    quote: (request: SwapRequest) => Effect.Effect<SwapQuote, Error>;
    normalLaneEnabled: boolean;
  }) {
    const enterSpy = vi.fn((_pool: string, _lower: number, _upper: number, sizeUsd: number) =>
      Effect.succeed({
        positionPubKey: "mock-normal-pos",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: sizeUsd / 2,
        amountYUsd: sizeUsd / 2,
        entryOverheadUsd: 2.96,
      }),
    );
    const layer = makeTestLayer({
      adapter: makeAdapter(
        {
          [NORMAL_POOL]: makePool({
            address: NORMAL_POOL,
            tokenXPriceUsd: 150,
            tokenYPriceUsd: 2,
            tvlUsd: 100_000,
            fees24hUsd: 300,
            volume24hUsd: 30_000,
          }),
        },
        {
          quoteSwap: opts.quote,
          enterPosition: enterSpy,
          getTokenDecimals: () => Effect.succeed(9),
        },
      ),
      datapi: {
        getPoolData: () =>
          Effect.succeed(
            makeDatapiStats({
              address: NORMAL_POOL,
              tvlUsd: 200_000,
              volume24hUsd: 40_000,
              fees24hUsd: 400,
              tokenXPriceUsd: 150,
              tokenYPriceUsd: 2,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [NORMAL_POOL],
        paperTrading: true,
        paperPortfolioUsd: 10_000,
        minPoolTvlUsd: 10_000,
        exitImpactEnabled: true,
        exitImpactNormalLaneEnabled: opts.normalLaneEnabled,
        exitImpactMaxPct: 0.05,
      },
    });
    return { layer, enterSpy };
  }

  it("does not probe the normal lane when the opt-in flag is off", async () => {
    const quoteSpy = vi.fn(impactQuote(0.843));
    const { layer } = normalLayer({ quote: quoteSpy, normalLaneEnabled: false });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(true);
    expect(quoteSpy).not.toHaveBeenCalled();
  }, 15_000);

  it("skips a thin normal-lane alt ENTER when the opt-in probe sees high impact", async () => {
    const quoteSpy = vi.fn(impactQuote(0.843));
    const { layer, enterSpy } = normalLayer({ quote: quoteSpy, normalLaneEnabled: true });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact]"))).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(enterSpy).not.toHaveBeenCalled();
    expect(quoteSpy).toHaveBeenCalledTimes(1);
  }, 15_000);
});

describe("exit-impact SOL-budget reservation (SOL-funded canary)", () => {
  const POOL_IMPACT = "PoolExitImpactBudgetA111111111111111111111";
  const POOL_OK = "PoolExitImpactBudgetB111111111111111111111";
  const OTHER_SELL_MINT = "OtherToken11111111111111111111111111111111";
  const WALLET = "WalletExitImpactBudget1111111111111111111";

  it("a skipped exit-impact ENTER does not consume the remaining cycle SOL budget", async () => {
    // $30 entry at $150/SOL needs 0.18 + 0.202 + 0.05 = 0.432 SOL. Free SOL
    // is 0.5 SOL (0.52 − 0.02 gas reserve): exactly one full entry fits. If
    // the skipped first pool leaked its reservation, pool B would be resized
    // to zero / [wallet-reserve]-skipped instead of entering.
    const enterSpy = vi.fn((poolAddress: string, _lower: number, _upper: number, sizeUsd: number) =>
      Effect.succeed({
        positionPubKey: poolAddress === POOL_IMPACT ? "pos-impact" : "pos-ok",
        txSignature: "mock-tx",
        depositMode: "two-sided" as const,
        amountXUsd: sizeUsd / 2,
        amountYUsd: sizeUsd / 2,
        entryOverheadUsd: 2.96,
      }),
    );
    const quote = (request: SwapRequest): Effect.Effect<SwapQuote, Error> => {
      // SOL-funded probe sells the full $30 deposit ($2 token): spot out is
      // $30/$150 SOL = 0.2 SOL = 200_000_000 lamports (amountAtomic * 2 / 150).
      const spotLamports = (Number(request.amountAtomic) * 2) / 150;
      const fraction = request.inputMint === SELL_MINT ? 0.843 : 0.99;
      return Effect.succeed(quoteFor(request, BigInt(Math.round(spotLamports * fraction))));
    };
    const adapter = makeAdapter(
      {
        [POOL_IMPACT]: makePool({
          address: POOL_IMPACT,
          tokenXPriceUsd: 150,
          tokenY: SELL_MINT,
          tokenYPriceUsd: 2,
        }),
        [POOL_OK]: makePool({
          address: POOL_OK,
          tokenXPriceUsd: 150,
          tokenY: OTHER_SELL_MINT,
          tokenYPriceUsd: 2,
        }),
      },
      {
        hasWallet: () => true,
        getWalletAddress: () => WALLET,
        getWalletBalanceUsd: () => Effect.succeed(10_000),
        getWalletHoldings: () => Effect.succeed(new Map()),
        getNativeSolBalance: () => Effect.succeed(520_000_000n),
        getTokenPrices: () =>
          Effect.succeed({ [SOL_MINT]: 150, [SELL_MINT]: 2, [OTHER_SELL_MINT]: 2 }),
        getAllWalletPositions: () => Effect.succeed([]),
        quoteSwap: quote,
        enterPosition: enterSpy,
        getTokenDecimals: () => Effect.succeed(9),
      },
    );
    const layer = makeTestLayer({
      adapter,
      datapi: {
        getPoolData: (address: string) =>
          Effect.succeed(
            makeDatapiStats({
              address,
              tvlUsd: 5_000,
              feeTvlRatio1h: 2,
              tokenXPriceUsd: 150,
              tokenYPriceUsd: 2,
            }),
          ),
      },
      configOverrides: {
        watchlistPools: [POOL_IMPACT, POOL_OK],
        paperTrading: false,
        autonomousTokenMode: "canary",
        hotWindowEnabled: true,
        hotWindowEntrySizeUsd: 30,
        minPoolTvlUsd: 50_000,
        exitImpactEnabled: true,
        exitImpactMaxPct: 0.05,
      },
    });
    const decisions = await runOnce(layer);
    expect(
      decisions.some((d) => d.poolAddress === POOL_IMPACT && d.reasoning.includes("[exit-impact]")),
    ).toBe(true);
    expect(
      decisions.some((d) => d.poolAddress === POOL_IMPACT && d.action === "ENTER" && d.executed),
    ).toBe(false);
    expect(
      decisions.some((d) => d.poolAddress === POOL_OK && d.reasoning.includes("[wallet-reserve]")),
    ).toBe(false);
    expect(
      decisions.some((d) => d.poolAddress === POOL_OK && d.action === "ENTER" && d.executed),
      JSON.stringify(
        decisions.map((d) => `${d.poolAddress}:${d.action}:${d.executed}:${d.reasoning}`),
      ),
    ).toBe(true);
    expect(enterSpy).toHaveBeenCalledTimes(1);
    expect(enterSpy.mock.calls[0]?.[0]).toBe(POOL_OK);
    expect(enterSpy.mock.calls[0]?.[3]).toBe(30);
  }, 15_000);
});
