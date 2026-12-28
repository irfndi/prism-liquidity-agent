import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { evaluateExitImpactBlocksKernel } from "../engine/blood-exit-impact-kernels.js";
import { probeExitImpactQuote } from "../engine/exit-impact.js";
import type { SwapQuote, SwapRequest } from "../engine/services.js";
import { SOL_MINT } from "../engine/constants.js";

const FLAGS_OFF_ENV = {
  ...process.env,
  PRISM_BLOOD_KERNEL_WORKER: undefined,
  PRISM_BLOOD_KERNEL_SHADOW: undefined,
};

const MISSING_BIN_ENV = {
  ...process.env,
  PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-exit-impact-bin"),
};

const MEME_MINT = "MemeToken1111111111111111111111111111111111111";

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

describe("exit-impact Blood primary", () => {
  it("dispatches with both flags off and returns exact verdicts", async () => {
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 29_730_000_000_000n,
          quotedFixed: 25_060_000_000_000n,
          maxPct: 0.05,
          enabled: true,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ status: "ok", blocked: true });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 10_000_000_000_000n,
          quotedFixed: 9_499_600_000_000n,
          maxPct: 0.05004,
          enabled: true,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 10_000_000_000_000n,
          quotedFixed: 9_499_599_999_999n,
          maxPct: 0.05004,
          enabled: true,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ status: "ok", blocked: true });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 29_730_000_000_000n,
          quotedFixed: 28_500_000_000_000n,
          maxPct: 0.05,
          enabled: true,
        },
        { env: FLAGS_OFF_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
  });

  it("keeps the blind domain off the worker without dispatching", async () => {
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 29_730_000_000_000n,
          quotedFixed: 25_060_000_000_000n,
          maxPct: 0.05,
          enabled: false,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 29_730_000_000_000n,
          quotedFixed: 25_060_000_000_000n,
          maxPct: Number.POSITIVE_INFINITY,
          enabled: true,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 0n,
          quotedFixed: 0n,
          maxPct: 0.05,
          enabled: true,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 29_730_000_000_000n,
          quotedFixed: 29_730_000_000_001n,
          maxPct: 0.05,
          enabled: true,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
    expect(
      await evaluateExitImpactBlocksKernel(
        {
          spotFixed: 29_730_000_000_000n,
          quotedFixed: 25_060_000_000_000n,
          maxPct: 1.5,
          enabled: true,
        },
        { env: MISSING_BIN_ENV },
      ),
    ).toEqual({ status: "ok", blocked: false });
  });

  it("fails CLOSED when the kernel is unavailable or the legs leave the domain", async () => {
    const unavailable = await evaluateExitImpactBlocksKernel(
      {
        spotFixed: 29_730_000_000_000n,
        quotedFixed: 25_060_000_000_000n,
        maxPct: 0.05,
        enabled: true,
      },
      { env: MISSING_BIN_ENV },
    );
    expect(unavailable.status).toBe("unavailable");
    const outOfDomain = await evaluateExitImpactBlocksKernel(
      {
        spotFixed: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
        quotedFixed: 25_060_000_000_000n,
        maxPct: 0.05,
        enabled: true,
      },
      { env: MISSING_BIN_ENV },
    );
    expect(outOfDomain.status).toBe("unavailable");
  });

  it("probe classifies a VenueQuote through the kernel and fails closed when it is unavailable", async () => {
    const probe = {
      sellMint: MEME_MINT,
      buyMint: SOL_MINT,
      sellAmountUsd: 15,
      sellPriceUsd: 2,
      buyPriceUsd: 150,
    };
    const quoteSwap = (request: SwapRequest): Effect.Effect<SwapQuote, Error> =>
      Effect.succeed(quoteFor(request, 96_666_667n)); // $14.50 = ~3.3% impact
    const deps = {
      quoteSwap,
      getTokenDecimals: () => Effect.succeed(9),
      maxSwapSlippageBps: 50,
    };
    const within = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, env: FLAGS_OFF_ENV }, probe, 0.05),
    );
    expect(within.status).toBe("within");
    const failedClosed = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, env: MISSING_BIN_ENV }, probe, 0.05),
    );
    expect(failedClosed.status).toBe("exceeds");
    if (failedClosed.status === "exceeds") {
      expect(failedClosed.reason ?? "").toContain("unavailable");
    }
  });
});
