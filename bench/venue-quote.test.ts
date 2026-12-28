import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  VENUE_CAPABILITIES,
  venueById,
  type VenueSwapQuote,
  type VenueSwapRequest,
} from "../engine/venue.js";

function fakeSwap(outAmountFor: (request: VenueSwapRequest) => bigint) {
  const calls: VenueSwapRequest[] = [];
  return {
    calls,
    quoteSwap: (request: VenueSwapRequest): Effect.Effect<VenueSwapQuote, Error, never> =>
      Effect.sync(() => {
        calls.push(request);
        return {
          request,
          outAmountAtomic: outAmountFor(request),
          minimumOutAmountAtomic: outAmountFor(request),
          priceImpactBps: 0,
          quotedAt: 1,
          route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
          rawQuote: {},
        };
      }),
  };
}

const REQUEST = {
  inputMint: "MemeMint1111111111111111111111111111111111",
  outputMint: "So11111111111111111111111111111111111111112",
  inputAmountAtomic: 1_000_000n,
  inputDecimals: 6,
  outputDecimals: 9,
  inputPriceUsd: 2,
  outputPriceUsd: 150,
  slippageBps: 50,
} as const;

describe("venue descriptor quoting (quoteEnter / quoteExit per venue)", () => {
  for (const venue of VENUE_CAPABILITIES) {
    const descriptor = venueById(venue.id);

    it(`${venue.id}: quoteExit stamps venue identity and derives output impact`, async () => {
      const swap = fakeSwap(() => 12_000_000n);
      const quote = await Effect.runPromise(
        descriptor.quoteExit(
          { quoteSwap: swap.quoteSwap },
          { ...REQUEST, forMeasurementOnly: true },
        ),
      );
      expect(quote.venue).toBe(venue.id);
      expect(quote.chainId).toBe(descriptor.chainId);
      expect(quote.direction).toBe("exit");
      expect(quote.quotingEntryPoint).toBe(descriptor.quotingEntryPoint);
      expect(quote.outputAmountAtomic).toBe(12_000_000n);
      expect(quote.spotValueUsd).toBeCloseTo(2, 10);
      expect(quote.quotedOutputUsd).toBeCloseTo(1.8, 10);
      expect(quote.impactPct).toBeCloseTo(0.1, 10);
      expect(quote.forMeasurementOnly).toBe(true);
      expect(quote.swap.outAmountAtomic).toBe(12_000_000n);
      expect(swap.calls[0]).toMatchObject({
        inputMint: REQUEST.inputMint,
        outputMint: REQUEST.outputMint,
        amountAtomic: 1_000_000n,
        slippageBps: 50,
        forMeasurementOnly: true,
      });
    });

    it(`${venue.id}: quoteEnter produces an enter-direction quote`, async () => {
      const swap = fakeSwap((request) => request.amountAtomic * 2n);
      const quote = await Effect.runPromise(
        descriptor.quoteEnter({ quoteSwap: swap.quoteSwap }, REQUEST),
      );
      expect(quote.venue).toBe(venue.id);
      expect(quote.direction).toBe("enter");
      expect(quote.outputAmountAtomic).toBe(2_000_000n);
      expect(quote.forMeasurementOnly).toBe(false);
      expect(quote.impactPct).not.toBeNull();
    });
  }

  it("leaves impact null when a leg is unpriceable and propagates quote errors", async () => {
    const descriptor = venueById("meteora-dlmm");
    const swap = fakeSwap(() => 1n);
    const unpriceable = await Effect.runPromise(
      descriptor.quoteExit({ quoteSwap: swap.quoteSwap }, { ...REQUEST, outputPriceUsd: null }),
    );
    expect(unpriceable.quotedOutputUsd).toBeNull();
    expect(unpriceable.impactPct).toBeNull();
    const failing = await Effect.runPromise(
      descriptor.quoteExit({ quoteSwap: () => Effect.fail(new Error("quote down")) }, REQUEST).pipe(
        Effect.match({
          onFailure: (error) => error.message,
          onSuccess: () => "ok",
        }),
      ),
    );
    expect(failing).toBe("quote down");
  });
});
