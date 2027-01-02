/**
 * F3 — structured shadow exit-impact ladder.
 *
 * Failure modes enumerated before the code:
 *  - the ladder changes an ENTER/EXIT verdict (it must be observation-only);
 *  - a quote failure rejects the caller instead of degrading to unavailable;
 *  - the ladder probes both-major pools where the exit leg is liquid;
 *  - quotes are unbounded and storm the provider (per-cycle cap + spacing);
 *  - impact sign/scale drifts from the gate's fraction convention (bps).
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  probeExitImpactLadder,
  resolveExitImpactLadderProbe,
  takeExitImpactLadderShadowBudget,
} from "../engine/exit-impact.js";
import type { SwapQuote, SwapRequest } from "../engine/services.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";

const MEME_MINT = "Memecoin111111111111111111111111111111111111";
const SELL_PRICE_USD = 1;
const BUY_PRICE_USD = 140;
const SELL_DECIMALS = 6;
const BUY_DECIMALS = 9;

function quoteAt(fraction: number) {
  return (request: SwapRequest): Effect.Effect<SwapQuote, Error> =>
    Effect.sync(() => {
      const sizeUsd = Number(request.amountAtomic) / 10 ** SELL_DECIMALS;
      const outAmountAtomic = BigInt(
        Math.round(((sizeUsd * fraction) / BUY_PRICE_USD) * 10 ** BUY_DECIMALS),
      );
      return {
        request,
        outAmountAtomic,
        minimumOutAmountAtomic: outAmountAtomic,
        priceImpactBps: 0,
        quotedAt: Date.now(),
        route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
        rawQuote: {},
      };
    });
}

function deps(quoteSwap = quoteAt(0.98)) {
  return {
    quoteSwap,
    getTokenDecimals: (mint: string) =>
      Effect.succeed(mint === MEME_MINT ? SELL_DECIMALS : BUY_DECIMALS),
    maxSwapSlippageBps: 100,
  };
}

const PROBE = {
  sellMint: MEME_MINT,
  buyMint: SOL_MINT,
  sellPriceUsd: SELL_PRICE_USD,
  buyPriceUsd: BUY_PRICE_USD,
};

describe("resolveExitImpactLadderProbe", () => {
  it("quotes the non-major leg against the major leg", () => {
    expect(
      resolveExitImpactLadderProbe({
        tokenXMint: MEME_MINT,
        tokenYMint: SOL_MINT,
        tokenXPriceUsd: SELL_PRICE_USD,
        tokenYPriceUsd: BUY_PRICE_USD,
        majorMints: new Set([SOL_MINT, USDC_MINT]),
      }),
    ).toEqual(PROBE);
  });

  it("skips both-major pools and unpriceable legs", () => {
    expect(
      resolveExitImpactLadderProbe({
        tokenXMint: SOL_MINT,
        tokenYMint: USDC_MINT,
        tokenXPriceUsd: BUY_PRICE_USD,
        tokenYPriceUsd: 1,
        majorMints: new Set([SOL_MINT, USDC_MINT]),
      }),
    ).toBeNull();
    expect(
      resolveExitImpactLadderProbe({
        tokenXMint: MEME_MINT,
        tokenYMint: SOL_MINT,
        tokenXPriceUsd: null,
        tokenYPriceUsd: BUY_PRICE_USD,
        majorMints: new Set([SOL_MINT]),
      }),
    ).toBeNull();
  });
});

describe("probeExitImpactLadder", () => {
  it("quotes the fixed $100/$250/$500/$1000 ladder and reports impact bps", async () => {
    const observation = await Effect.runPromise(
      probeExitImpactLadder(deps(), {
        poolAddress: "PoolLadder11111111111111111111111111111111",
        lane: "launch",
        probe: PROBE,
      }),
    );
    expect(observation.poolAddress).toBe("PoolLadder11111111111111111111111111111111");
    expect(observation.lane).toBe("launch");
    expect(observation.quotes.map((quote) => quote.sizeUsd)).toEqual([100, 250, 500, 1000]);
    for (const quote of observation.quotes) {
      expect(quote.status).toBe("measured");
      expect(quote.impactBps).toBe(200);
      expect(quote.quotedOutputUsd).toBeCloseTo(quote.sizeUsd * 0.98, 3);
    }
  });

  it("degrades a transport failure to unavailable instead of failing", async () => {
    const observation = await Effect.runPromise(
      probeExitImpactLadder(
        deps(() => Effect.fail(new Error("429 too many requests"))),
        { poolAddress: "PoolLadder22222222222222222222222222222222", lane: null, probe: PROBE },
      ),
    );
    expect(observation.quotes).toHaveLength(4);
    for (const quote of observation.quotes) {
      expect(quote.status).toBe("unavailable");
      expect(quote.impactBps).toBeNull();
      expect(quote.reason).toContain("429");
    }
  });

  it("returns unavailable rungs when the adapter has no quote seam", async () => {
    const observation = await Effect.runPromise(
      probeExitImpactLadder(
        { ...deps(), quoteSwap: undefined },
        { poolAddress: "PoolLadder33333333333333333333333333333333", lane: "normal", probe: PROBE },
      ),
    );
    expect(observation.quotes.every((quote) => quote.status === "unavailable")).toBe(true);
  });
});

describe("takeExitImpactLadderShadowBudget", () => {
  const empty = { cycleId: null, runsThisCycle: 0, lastRunAtMs: 0 };

  it("allows two probes per cycle and then refuses", () => {
    const first = takeExitImpactLadderShadowBudget(empty, { cycleId: "c1", nowMs: 10_000 });
    expect(first.allowed).toBe(true);
    const second = takeExitImpactLadderShadowBudget(first.next, { cycleId: "c1", nowMs: 50_000 });
    expect(second.allowed).toBe(true);
    const third = takeExitImpactLadderShadowBudget(second.next, { cycleId: "c1", nowMs: 90_000 });
    expect(third.allowed).toBe(false);
  });

  it("enforces minimum spacing across cycles", () => {
    const first = takeExitImpactLadderShadowBudget(empty, { cycleId: "c1", nowMs: 10_000 });
    const tooSoon = takeExitImpactLadderShadowBudget(first.next, {
      cycleId: "c2",
      nowMs: 20_000,
    });
    expect(tooSoon.allowed).toBe(false);
    const spaced = takeExitImpactLadderShadowBudget(first.next, {
      cycleId: "c2",
      nowMs: 40_000,
    });
    expect(spaced.allowed).toBe(true);
    expect(spaced.next).toEqual({ cycleId: "c2", runsThisCycle: 1, lastRunAtMs: 40_000 });
  });

  it("tolerates uninitialized runtime state", () => {
    const decision = takeExitImpactLadderShadowBudget(
      // SAFETY: partial runtime objects in tests leave these fields undefined.
      { cycleId: null, runsThisCycle: Number.NaN, lastRunAtMs: Number.NaN },
      { cycleId: "c1", nowMs: 1 },
    );
    expect(decision.allowed).toBe(true);
    expect(decision.next.runsThisCycle).toBe(1);
  });
});
