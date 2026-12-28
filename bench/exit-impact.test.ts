// AX-X exit-impact gate (engine/exit-impact.ts + program execution tail).
//
// Failure modes written first (the gate must survive each):
//  1. A hot/runner entry whose worst-case exit leg sells >5% below spot
//     is SKIPPED audited ([exit-impact]) — never executed, no backoff.
//  2. A liquid leg (quote within tolerance) proceeds untouched.
//  3. A Jupiter quote failure / unpriceable leg fails OPEN (proceeds,
//     warn + `[exit-impact unavailable]` audit note) — infra must not
//     halt the lane. A CONFIRMED price-impact-cap refusal from the quote
//     seam is NOT infra: it must refuse (exceeds), never fail open.
//  4. The normal lane never probes (kernel lane gate).
//  5. Both-major pools (SOL/USDC) never probe — liquid by construction.
//  6. Disabled gate / infinite ceiling proceeds (mutation control: the
//     high-impact case must flip to executed when the gate is disabled).
//  7. Unknown impact (null prices/zero spot) never blocks.
import { describe, it, expect, vi } from "vitest";
import * as Effect from "effect/Effect";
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
import { exitImpactLegsFixedUsd } from "../scripts/blood/oracle-exit-impact.js";
import { evaluateExitImpactBlocksKernel } from "../engine/blood-exit-impact-kernels.js";
import {
  makePool,
  makeAdapter,
  makeDatapiStats,
  makeTestLayer,
  asOwner,
  type DecisionRow,
  runProgramCycle,
} from "./helpers.js";
import { SwapQuoteError, SwapValidationError } from "../engine/errors.js";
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

describe("integer exit-impact guard (1e-12 USD fixed legs + fractional-bp cap, Blood primary)", () => {
  type FixedGuardInput = {
    readonly quotedOutputAtomic: bigint;
    readonly buyDecimals: number;
    readonly buyPriceUsd: number;
    readonly spotValueUsd: number;
    readonly maxPct: number | undefined;
    readonly enabled: boolean | undefined;
  };
  const fixedInput = (overrides: {
    quotedOutputAtomic?: bigint;
    buyDecimals?: number;
    buyPriceUsd?: number;
    spotValueUsd?: number;
    maxPct?: number | undefined;
    enabled?: boolean | undefined;
  }): FixedGuardInput => ({
    quotedOutputAtomic: 950_000_000_000n,
    buyDecimals: 12,
    buyPriceUsd: 1,
    spotValueUsd: 1,
    maxPct: 0.05,
    enabled: true,
    ...overrides,
  });
  const guardBlocks = async (input: FixedGuardInput): Promise<boolean> => {
    const legs = exitImpactLegsFixedUsd(input);
    const verdict = await evaluateExitImpactBlocksKernel({
      spotFixed: legs.spot,
      quotedFixed: legs.quoted,
      maxPct: input.maxPct,
      enabled: input.enabled,
    });
    return verdict.status === "unavailable" ? true : verdict.blocked;
  };

  it("exposes quantized 1e-12 USD legs for the parity oracle", () => {
    const legs = exitImpactLegsFixedUsd({
      quotedOutputAtomic: 25_060_000n,
      buyDecimals: 6,
      buyPriceUsd: 1,
      spotValueUsd: 29.73,
    });
    expect(legs.spot).toBe(29_730_000_000_000n);
    expect(legs.quoted).toBe(25_060_000_000_000n);
  });

  it("classifies the 2026-12-14 WEIGHTS field vector", async () => {
    const field = fixedInput({
      quotedOutputAtomic: 25_060_000n,
      buyDecimals: 6,
      spotValueUsd: 29.73,
    });
    expect(await guardBlocks(field)).toBe(true);
    expect(await guardBlocks({ ...field, quotedOutputAtomic: 28_500_000n })).toBe(false);
  });

  it("keeps full price precision: a 1.49e-12 unit price is not rounded to 1e-12", async () => {
    // Spot $10, buyDecimals 6, unit price 1.49e-12, quoted 7e18 atomic = $10.43
    // (a premium). Rounding the unit price to 1e-12 first would value it at $7
    // and wrongly block at the 5% cap.
    const legs = exitImpactLegsFixedUsd({
      quotedOutputAtomic: 7_000_000_000_000_000_000n,
      buyDecimals: 6,
      buyPriceUsd: 1.49e-12,
      spotValueUsd: 10,
    });
    expect(legs.spot).toBe(10_000_000_000_000n);
    expect(legs.quoted).toBe(10_430_000_000_000n);
    expect(
      await guardBlocks({
        quotedOutputAtomic: 7_000_000_000_000_000_000n,
        buyDecimals: 6,
        buyPriceUsd: 1.49e-12,
        spotValueUsd: 10,
        maxPct: 0.05,
        enabled: true,
      }),
    ).toBe(false);
  });

  it("preserves fractional-basis-point ceilings at the exact boundary", async () => {
    const spotFixed = 10_000_000_000_000n; // $10.00 in 1e-12 USD units
    const at = (impact: number) => spotFixed - BigInt(Math.round(impact * 1e13));
    // 0.05004 (500.4 bps): exactly at the cap passes.
    expect(
      await guardBlocks(
        fixedInput({ quotedOutputAtomic: at(0.05004), spotValueUsd: 10, maxPct: 0.05004 }),
      ),
    ).toBe(false);
    // 0.05006 (500.6 bps) must not round up to 0.0501: 0.05008 still blocks.
    expect(
      await guardBlocks(
        fixedInput({ quotedOutputAtomic: at(0.05008), spotValueUsd: 10, maxPct: 0.05006 }),
      ),
    ).toBe(true);
    expect(
      await guardBlocks(
        fixedInput({ quotedOutputAtomic: at(0.05006), spotValueUsd: 10, maxPct: 0.05006 }),
      ),
    ).toBe(false);
  });

  it("exact boundary: at the cap passes, one 1e-12 USD unit below blocks", async () => {
    const spotFixed = 1_000_000_000_000n; // $1.00 in 1e-12 USD units
    const atCap = spotFixed - (spotFixed * 500n) / 10_000n; // $0.95 = exactly 5%
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: atCap }))).toBe(false);
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: atCap - 1n }))).toBe(true);
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: atCap + 1n }))).toBe(false);
    // Zero cap blocks any strict shortfall, even one fixed unit.
    expect(await guardBlocks(fixedInput({ maxPct: 0, quotedOutputAtomic: atCap }))).toBe(true);
    expect(await guardBlocks(fixedInput({ maxPct: 0, quotedOutputAtomic: spotFixed }))).toBe(false);
  });

  it("premiums, unpriceable legs and disabled/non-finite caps never block", async () => {
    const spot = 1_000_000_000_000n;
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: spot }))).toBe(false);
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: spot + 1n }))).toBe(false);
    expect(await guardBlocks(fixedInput({ spotValueUsd: 0 }))).toBe(false);
    expect(await guardBlocks(fixedInput({ spotValueUsd: -1 }))).toBe(false);
    expect(await guardBlocks(fixedInput({ buyPriceUsd: 0 }))).toBe(false);
    expect(await guardBlocks(fixedInput({ buyDecimals: -1 }))).toBe(false);
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: -5n }))).toBe(false);
    expect(await guardBlocks(fixedInput({ enabled: false }))).toBe(false);
    expect(await guardBlocks(fixedInput({ maxPct: undefined }))).toBe(false);
    expect(await guardBlocks(fixedInput({ maxPct: Number.POSITIVE_INFINITY }))).toBe(false);
    // A quoted zero is a real outcome: 100% impact blocks above a 5% cap.
    expect(await guardBlocks(fixedInput({ quotedOutputAtomic: 0n }))).toBe(true);
  });

  it("seeded sweep: the integer decision matches the float decision", async () => {
    let state = 0x5eed_0517;
    const rand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };
    const caps = [0, 0.001, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1] as const;
    const decimalsChoices = [0, 5, 6, 8, 9] as const;
    let compared = 0;
    let blocked = 0;
    for (let i = 0; i < 600; i += 1) {
      const cap = caps[i % caps.length] ?? 0.05;
      const spotUsd = 0.5 + rand() * 499.5;
      const buyPriceUsd = 0.0001 + rand() * 250;
      const buyDecimals = decimalsChoices[Math.floor(rand() * decimalsChoices.length)] ?? 9;
      // Half uniform ratios, half offset just above/below the cap (outside the 1e-9
      // float band where binary rounding can disagree with exact fixed-point).
      const targetImpact =
        i % 2 === 0 ? rand() * 1.2 - 0.05 : cap + (rand() < 0.5 ? -1 : 1) * (1e-4 + rand() * 0.05);
      const quotedUsd = Math.max(0, spotUsd * (1 - targetImpact));
      const quotedOutputAtomic = BigInt(
        Math.max(0, Math.round((quotedUsd / buyPriceUsd) * 10 ** buyDecimals)),
      );
      const input = {
        quotedOutputAtomic,
        buyDecimals,
        buyPriceUsd,
        spotValueUsd: spotUsd,
        maxPct: cap,
        enabled: true,
      };
      const integerDecision = await guardBlocks(input);
      const floatQuoted = atomicAmountToUsd(quotedOutputAtomic, buyDecimals, buyPriceUsd);
      const floatImpact = computeExitImpactPct(floatQuoted, spotUsd);
      if (floatImpact === null) {
        expect(integerDecision).toBe(false);
        compared += 1;
        continue;
      }
      if (Math.abs(floatImpact - cap) <= 1e-9) continue;
      expect(integerDecision).toBe(exceedsExitImpactPct(floatImpact, cap, true));
      compared += 1;
      if (integerDecision) blocked += 1;
    }
    expect(compared).toBeGreaterThan(550);
    expect(blocked).toBeGreaterThan(50);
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

  // Regression: paper HOT_WINDOW quotes of 3.9% (INFR) and 5.9% (BCAT) were
  // rejected by the execution impact cap inside quoteSwap, swallowed here as
  // "unavailable", and the thin pools failed OPEN past the gate. Measurement
  // quotes must return the real outAmount and be classified on it.
  it("requests a measurement-only quote and measures the 3.9% INFR shortfall", async () => {
    const { quoteSwap, calls } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 7_500_000_000n,
            slippageBps: 50,
          },
          96_100_000n,
        ),
      ),
    );
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
    );
    expect(outcome.status).toBe("within");
    if (outcome.status !== "within") throw new Error("expected a measured within verdict");
    expect(outcome.impactPct).toBeCloseTo(0.039, 10);
    expect(outcome.quotedOutputUsd).toBeCloseTo(14.415, 10);
    expect(calls[0]?.forMeasurementOnly).toBe(true);
  });

  it("classifies the 5.9% BCAT shortfall as exceeds with the exact measured impact", async () => {
    const { quoteSwap, calls } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 7_500_000_000n,
            slippageBps: 50,
          },
          94_100_000n,
        ),
      ),
    );
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
    );
    expect(outcome.status).toBe("exceeds");
    if (outcome.status !== "exceeds") throw new Error("expected a measured exceeds verdict");
    expect(outcome.impactPct).toBeCloseTo(0.059, 10);
    expect(outcome.quotedOutputUsd).toBeCloseTo(14.115, 10);
    expect(calls[0]?.forMeasurementOnly).toBe(true);
  });

  it("uses the measured impact against the configured ceiling (3.9% exceeds a 3% cap)", async () => {
    const { quoteSwap } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 7_500_000_000n,
            slippageBps: 50,
          },
          96_100_000n,
        ),
      ),
    );
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.03),
    );
    expect(outcome.status).toBe("exceeds");
  });

  it("refuses (exceeds, never unavailable) on a typed price-impact cap refusal", async () => {
    const refusal = new SwapValidationError({
      stage: "quote",
      reason: "price_impact_exceeded",
      message: "Swap price impact exceeds 100bps",
    });
    const { quoteSwap } = fakeQuote(Effect.fail(refusal));
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
    );
    expect(outcome.status).toBe("exceeds");
    if (outcome.status !== "exceeds") throw new Error("expected a refusal to map to exceeds");
    expect(outcome.impactPct).toBeNull();
    expect(outcome.quotedOutputUsd).toBeNull();
    expect(outcome.reason).toContain("price-impact cap");
  });

  it("refuses (exceeds) on a provider-shaped PRICE_IMPACT_EXCEEDED code", async () => {
    const custom = Object.assign(new Error("Jupiter provider rejected the quote"), {
      code: "PRICE_IMPACT_EXCEEDED",
    });
    const { quoteSwap } = fakeQuote(Effect.fail(custom));
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
    );
    expect(outcome.status).toBe("exceeds");
  });

  it("keeps genuine infra failures fail-open as unavailable", async () => {
    for (const failure of [
      new SwapQuoteError({ message: "Jupiter quote request failed: aborted (timeout)" }),
      new SwapQuoteError({ message: "Jupiter quote failed: 503", status: 503 }),
      new Error("429 Too Many Requests"),
    ]) {
      const { quoteSwap } = fakeQuote(Effect.fail(failure));
      const outcome = await Effect.runPromise(
        probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
      );
      expect(outcome.status).toBe("unavailable");
      expect(outcome.status === "unavailable" ? outcome.reason : "").toContain(
        "Jupiter sell quote failed",
      );
    }
  });

  // Regression (CodeRabbit on PR #1117): invalid impact DATA (missing,
  // non-numeric, negative priceImpactPct) is an adapter `malformed_payload`,
  // never a confirmed cap refusal — the probe must stay unavailable, not
  // claim the entry exceeds.
  it("treats malformed/missing price-impact quote data as unavailable, never a cap refusal", async () => {
    for (const failure of [
      new SwapValidationError({
        stage: "quote",
        reason: "malformed_payload",
        message: "Swap price impact is missing or invalid",
      }),
      new Error("Swap price impact is missing or invalid"),
      Object.assign(new Error("Jupiter quote validation failed"), {
        reason: "malformed_payload",
        errorCode: "PRICE_IMPACT_MISSING",
      }),
    ]) {
      const { quoteSwap } = fakeQuote(Effect.fail(failure));
      const outcome = await Effect.runPromise(
        probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
      );
      expect(outcome.status).toBe("unavailable");
      expect(outcome.status === "unavailable" ? outcome.reason : "").toContain(
        "Jupiter sell quote failed",
      );
    }
  });

  // Regression (CodeRabbit on PR #1117): a Jupiter 503 body whose provider
  // message mentions price impact ("Price impact service overloaded") is an
  // infrastructure failure. Infra status/transport evidence is inspected
  // BEFORE refusal text, and the fallback text pattern no longer matches a
  // bare "over" substring.
  it("keeps a 503 'Price impact service overloaded' body fail-open (direct and wrapped)", async () => {
    const direct = new SwapQuoteError({
      message: "Jupiter quote failed: 503",
      status: 503,
      errorCode: "Price impact service overloaded",
    });
    const wrapped = new Error("Jupiter sell quote failed: 503", { cause: direct });
    const textOnly = new Error("Price impact service overloaded");
    for (const failure of [direct, wrapped, textOnly]) {
      const { quoteSwap } = fakeQuote(Effect.fail(failure));
      const outcome = await Effect.runPromise(
        probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
      );
      expect(outcome.status).toBe("unavailable");
      expect(outcome.status === "unavailable" ? outcome.reason : "").toContain(
        "Jupiter sell quote failed",
      );
    }
  });

  it("still refuses explicit price-impact-cap text phrasings", async () => {
    for (const message of [
      "Swap price impact exceeds 100bps",
      "price impact exceeded the maximum",
      "price impact too high for this route",
      "quote rejected: price impact above cap",
      "PRICE_IMPACT_EXCEEDED",
    ]) {
      const { quoteSwap } = fakeQuote(Effect.fail(new Error(message)));
      const outcome = await Effect.runPromise(
        probeExitImpactQuote({ ...deps, quoteSwap }, probe, 0.05),
      );
      expect(outcome.status).toBe("exceeds");
    }
  });

  it("values a low-price buy leg at full price precision (premium quote is within)", async () => {
    const { quoteSwap } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 5_000_000n,
            slippageBps: 50,
          },
          7_000_000_000_000_000_000n,
        ),
      ),
    );
    const lowPriceProbe = { ...probe, sellAmountUsd: 10, buyPriceUsd: 1.49e-12 };
    const outcome = await Effect.runPromise(
      probeExitImpactQuote(
        { ...deps, quoteSwap, getTokenDecimals: () => Effect.succeed(6) },
        lowPriceProbe,
        0.05,
      ),
    );
    expect(outcome.status).toBe("within");
  });

  it("reports unavailable when the fixed-leg conversion fails", async () => {
    const { quoteSwap } = fakeQuote(
      Effect.succeed(
        quoteFor(
          {
            inputMint: MEME_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 1_000_000_000n,
            slippageBps: 50,
          },
          0n,
        ),
      ),
    );
    // A spot value below half a 1e-12 USD fixed unit converts to null; the
    // guard must fail open as unavailable, not as a silent "within".
    const tinyProbe = { ...probe, sellAmountUsd: 1e-13, sellPriceUsd: 1e-13 };
    const outcome = await Effect.runPromise(
      probeExitImpactQuote({ ...deps, quoteSwap }, tinyProbe, 0.05),
    );
    expect(outcome.status).toBe("unavailable");
    expect(outcome.status === "unavailable" ? outcome.reason : "").toContain("fixed USD");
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
    expect(req?.forMeasurementOnly).toBe(true);
  }, 15_000);

  it("measures a 5.9%-impact exit leg through a measurement quote instead of failing open", async () => {
    // Reproduces the paper HOT_WINDOW failure end to end: an execution-grade
    // adapter rejects >1% impact quotes; only the measurement flag lets the
    // guard see the 5.9% shortfall and refuse the entry.
    const quoteSpy = vi.fn((request: SwapRequest): Effect.Effect<SwapQuote, Error> => {
      if (request.forMeasurementOnly !== true) {
        return Effect.fail(
          new SwapValidationError({
            stage: "quote",
            reason: "price_impact_exceeded",
            message: "Swap price impact exceeds 100bps",
          }),
        );
      }
      return Effect.succeed(quoteFor(request, 94_100_000n));
    });
    const { layer, enterSpy } = hotLayer({ quote: quoteSpy });
    const decisions = await runOnce(layer);
    const refusal = decisions.find((d) => d.reasoning.includes("[exit-impact]"));
    expect(refusal?.reasoning).toContain("5.9%");
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(enterSpy).not.toHaveBeenCalled();
    expect(quoteSpy.mock.calls[0]?.[0]?.forMeasurementOnly).toBe(true);
  }, 15_000);

  it("refuses (never fails open) when quoteSwap rejects with a price-impact cap error", async () => {
    const { layer, enterSpy } = hotLayer({
      quote: () =>
        Effect.fail(
          new SwapValidationError({
            stage: "quote",
            reason: "price_impact_exceeded",
            message: "Swap price impact exceeds 100bps",
          }),
        ),
    });
    const decisions = await runOnce(layer);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact]"))).toBe(true);
    expect(decisions.some((d) => d.action === "ENTER" && d.executed)).toBe(false);
    expect(decisions.some((d) => d.reasoning.includes("[exit-impact unavailable"))).toBe(false);
    expect(enterSpy).not.toHaveBeenCalled();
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
              volume24hUsd: 200_000,
              fees24hUsd: 2_000,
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
