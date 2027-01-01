import { describe, it, expect, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type VersionedTransactionResponse,
} from "@solana/web3.js";
import bs58 from "bs58";
import {
  AdapterService,
  type JsonValue,
  type SwapQuote,
  type SwapRequest,
} from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { SwapValidationError } from "../engine/errors.js";
import { probeExitImpactQuote, resolveExitImpactProbe } from "../engine/exit-impact.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD,
  parseJupiterV2ShadowEvidence,
} from "../engine/jupiter-v2-evidence.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUPITER_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const TEST_BLOCKHASH = "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw";
const walletKeypair = Keypair.generate();
const walletPrivateKey = bs58.encode(walletKeypair.secretKey);

function makeAdapterLayer(
  overrides: Parameters<typeof defaultAppConfig>[0] = {},
  dbPath = ":memory:",
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      walletPrivateKey,
      solanaRpcUrl: "https://example.com",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: dbPath,
      autoUpdate: false,
      updateCheckIntervalMs: 216_000_000,
      ...overrides,
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(dbPath))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function buildLayer(): Layer.Layer<AdapterService, never, never> {
  return makeAdapterLayer();
}

function buildLayerNoWallet(): Layer.Layer<AdapterService, never, never> {
  return makeAdapterLayer({ walletPrivateKey: "" });
}

// Concrete owner types for the Jupiter swap HTTP fixtures. These back the
// adapter&#39;s `swapToken` / quote boundaries instead of an open `Record`.
type JupiterQuoteJson = {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  slippageBps: number;
  priceImpactPct: string;
  routePlan: Array<{
    swapInfo: {
      inputMint: string;
      outputMint: string;
      inAmount: string;
      outAmount: string;
    };
    percent: number;
  }>;
};

type SwapRequestBody = {
  wrapAndUnwrapSol?: boolean;
  asLegacyTransaction?: boolean;
};

type CapturedSwap = {
  quoteUrl: string;
  swapBody: SwapRequestBody;
};

function swapEffect(
  layer: Layer.Layer<AdapterService, never, never>,
  outputMint: string,
  amountAtomic: bigint,
  prefetchedQuote?: JsonValue,
): Effect.Effect<string, Error, never> {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    return yield* adapter.swapUSDCForToken(outputMint, amountAtomic, prefetchedQuote);
  }).pipe(Effect.provide(layer));
}

function quoteEffect(
  layer: Layer.Layer<AdapterService, never, never>,
  outputMint: string,
  amountAtomic: bigint,
): Effect.Effect<JsonValue, Error, never> {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    return yield* adapter.quoteSwapUSDCForToken(outputMint, amountAtomic);
  }).pipe(Effect.provide(layer));
}

function genericSwapEffect(
  layer: Layer.Layer<AdapterService, never, never>,
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
) {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    if (
      !adapter.quoteSwap ||
      !adapter.prepareSwap ||
      !adapter.simulateSwap ||
      !adapter.submitSwap
    ) {
      return yield* Effect.fail(new Error("generic swap API unavailable"));
    }
    const quote = yield* adapter.quoteSwap({
      inputMint,
      outputMint,
      amountAtomic,
      slippageBps: 50,
    });
    const prepared = yield* adapter.prepareSwap(quote);
    yield* adapter.simulateSwap(prepared);
    return yield* adapter.submitSwap(prepared);
  }).pipe(Effect.provide(layer));
}

function genericSwapAndReadBalanceEffect(
  layer: Layer.Layer<AdapterService, never, never>,
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
) {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    const before = yield* adapter.getNativeSolBalance();
    const cached = yield* adapter.getNativeSolBalance();
    if (
      !adapter.quoteSwap ||
      !adapter.prepareSwap ||
      !adapter.simulateSwap ||
      !adapter.submitSwap
    ) {
      return yield* Effect.fail(new Error("generic swap API unavailable"));
    }
    const quote = yield* adapter.quoteSwap({
      inputMint,
      outputMint,
      amountAtomic,
      slippageBps: 50,
    });
    const prepared = yield* adapter.prepareSwap(quote);
    yield* adapter.simulateSwap(prepared);
    const outcome = yield* adapter.submitSwap(prepared).pipe(Effect.result);
    const after = yield* adapter.getNativeSolBalance();
    return { before, cached, after, outcome };
  }).pipe(Effect.provide(layer));
}

function jupiterQuote(
  inputMint: string,
  outputMint: string,
  amountAtomic: bigint,
  overrides: Partial<JupiterQuoteJson> = {},
): JupiterQuoteJson {
  return {
    inputMint,
    outputMint,
    inAmount: amountAtomic.toString(),
    outAmount: "990000",
    otherAmountThreshold: "980000",
    slippageBps: 50,
    priceImpactPct: "0.001",
    routePlan: [
      {
        swapInfo: {
          inputMint,
          outputMint,
          inAmount: amountAtomic.toString(),
          outAmount: "990000",
        },
        percent: 100,
      },
    ],
    ...overrides,
  };
}

async function runSwap(
  layer: Layer.Layer<AdapterService, never, never>,
  outputMint: string,
  amountAtomic: bigint,
): Promise<string> {
  return Effect.runPromise(swapEffect(layer, outputMint, amountAtomic));
}

async function expectSwapFailure(
  layer: Layer.Layer<AdapterService, never, never>,
  outputMint: string,
  amountAtomic: bigint,
  expectedCauseMessage: string,
  prefetchedQuote?: JsonValue,
): Promise<void> {
  const result = await Effect.runPromise(
    swapEffect(layer, outputMint, amountAtomic, prefetchedQuote).pipe(Effect.result),
  );
  if (result._tag !== "Failure") {
    expect.fail("expected swap to fail, but it succeeded");
  }
  const err = result.failure;
  if (!(err instanceof Object) || !("message" in err)) {
    expect.fail("expected error object with message");
  }
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  const cause = (err as { cause?: unknown }).cause;
  if (!(cause instanceof Object) || !("message" in cause)) {
    expect.fail("expected error cause with message");
  }
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  expect((err as { message: string }).message).toContain("swapUSDCForToken failed:");
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  expect((cause as { message: string }).message).toBe(expectedCauseMessage);
}

describe("AdapterService.swapUSDCForToken", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns tx signature on successful Jupiter swap", async () => {
    const validSwapTx = new Transaction({
      feePayer: walletKeypair.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
    })
      .add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }))
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64");

    const captured: CapturedSwap = { quoteUrl: "", swapBody: {} };

    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("/swap/v1/quote")) {
        captured.quoteUrl = u;
        return new Response(
          JSON.stringify(
            jupiterQuote("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", SOL_MINT, 1_000_000n),
          ),
          { status: 200 },
        );
      }
      if (u.includes("/swap/v1/swap")) {
        // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
        captured.swapBody = JSON.parse((init?.body as string | undefined) ?? "{}");
        return new Response(JSON.stringify({ swapTransaction: validSwapTx }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("mock-sig");
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({
      context: { slot: 1 },
      value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
    });
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
      context: { slot: 1 },
      value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
    });

    try {
      const sig = await runSwap(buildLayer(), SOL_MINT, 1_000_000n);
      expect(sig).toBe("mock-sig");
      expect(captured.quoteUrl).toContain("slippageBps=50");
      expect(captured.quoteUrl).toContain("asLegacyTransaction=false");
      expect(captured.swapBody.wrapAndUnwrapSol).toBe(true);
      expect(captured.swapBody.asLegacyTransaction).toBe(false);
    } finally {
      restore();
    }
  });

  it("fails when no wallet is configured", async () => {
    const restore = mockFetch(async () => new Response("unexpected", { status: 500 }));

    try {
      await expectSwapFailure(buildLayerNoWallet(), SOL_MINT, 1_000_000n, "No wallet configured");
    } finally {
      restore();
    }
  });

  it("fails for non-positive amounts without calling Jupiter", async () => {
    const fetchImpl = vi.fn(async () => new Response("unexpected", { status: 500 }));
    const restore = mockFetch(fetchImpl);

    try {
      await expectSwapFailure(
        buildLayer(),
        SOL_MINT,
        0n,
        "Cannot swap USDC for non-positive amount: 0",
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("fails when Jupiter quote request returns non-OK", async () => {
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("/swap/v1/quote")) {
        return new Response("quote error", { status: 502 });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      await expectSwapFailure(buildLayer(), SOL_MINT, 1_000_000n, "Jupiter quote failed: 502");
    } finally {
      restore();
    }
  });

  it("fails when Jupiter swap build request returns non-OK", async () => {
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(
            jupiterQuote("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", SOL_MINT, 1_000_000n),
          ),
          { status: 200 },
        );
      }
      if (u.includes("/swap/v1/swap")) {
        return new Response("swap error", { status: 503 });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      await expectSwapFailure(buildLayer(), SOL_MINT, 1_000_000n, "Jupiter swap build failed: 503");
    } finally {
      restore();
    }
  });

  it("fails when swap response is missing swapTransaction", async () => {
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(
            jupiterQuote("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", SOL_MINT, 1_000_000n),
          ),
          { status: 200 },
        );
      }
      if (u.includes("/swap/v1/swap")) {
        return new Response(JSON.stringify({ transaction: "ignored" }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      await expectSwapFailure(
        buildLayer(),
        SOL_MINT,
        1_000_000n,
        "Jupiter swap: no transaction returned",
      );
    } finally {
      restore();
    }
  });

  it("fails when Jupiter quote returns an empty route without building a swap", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const u = String(url as unknown);
      if (u.includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(
            jupiterQuote("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", SOL_MINT, 1_000_000n, {
              routePlan: [],
            }),
          ),
          { status: 200 },
        );
      }
      return new Response("unexpected", { status: 500 });
    });
    const restore = mockFetch(fetchImpl);

    try {
      await expectSwapFailure(
        buildLayer(),
        SOL_MINT,
        1_000_000n,
        "Jupiter quote returned no usable route",
      );
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      expect(String(fetchImpl.mock.calls[0]?.[0] as unknown)).toContain("/swap/v1/quote");
    } finally {
      restore();
    }
  });

  it("fails quote for non-positive amounts", async () => {
    const result = await Effect.runPromise(
      quoteEffect(buildLayer(), SOL_MINT, 0n).pipe(Effect.result),
    );
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    const err = result.failure;
    expect(err instanceof Object && "message" in err).toBe(true);
    // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
    expect((err as { message: string }).message).toContain(
      "quoteSwapUSDCForToken failed: SwapQuoteError: Cannot quote swap for non-positive amount: 0",
    );
  });

  it("fails when prefetched quote outputMint does not match", async () => {
    const fetchImpl = vi.fn(async () => new Response("unexpected", { status: 500 }));
    const restore = mockFetch(fetchImpl);

    try {
      await expectSwapFailure(
        buildLayer(),
        SOL_MINT,
        1_000_000n,
        "Jupiter quote does not match request: outputMint=So11111111111111111111111111111111111111112, amount=1000000",
        {
          inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          outputMint: "OtherMint1111111111111111111111111111111111",
          inAmount: "1000000",
          routePlan: [{ swapInfo: {} }],
        },
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("fails when prefetched quote amount does not match", async () => {
    const fetchImpl = vi.fn(async () => new Response("unexpected", { status: 500 }));
    const restore = mockFetch(fetchImpl);

    try {
      await expectSwapFailure(
        buildLayer(),
        SOL_MINT,
        1_000_000n,
        "Jupiter quote does not match request: outputMint=So11111111111111111111111111111111111111112, amount=1000000",
        {
          inputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          outputMint: SOL_MINT,
          inAmount: "2000000",
          routePlan: [{ swapInfo: {} }],
        },
      );
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

describe("AdapterService.quoteSwap measurement-only quotes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const inputMint = USDC_MINT;
  const outputMint = SOL_MINT;
  const amountAtomic = 1_000_000n;

  function quoteRequest(forMeasurementOnly: boolean): SwapRequest {
    return { inputMint, outputMint, amountAtomic, slippageBps: 50, forMeasurementOnly };
  }

  function runQuote(
    layer: Layer.Layer<AdapterService, never, never>,
    request: SwapRequest,
  ): Effect.Effect<SwapQuote, Error, never> {
    return Effect.gen(function* () {
      const adapter = yield* AdapterService;
      if (!adapter.quoteSwap) {
        return yield* Effect.fail(new Error("generic swap API unavailable"));
      }
      return yield* adapter.quoteSwap(request);
    }).pipe(Effect.provide(layer));
  }

  function mockImpactQuote(priceImpactPct: string) {
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      // SAFETY: the URL is produced by the Jupiter client under test.
      if (String(url as unknown).includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(jupiterQuote(inputMint, outputMint, amountAtomic, { priceImpactPct })),
          { status: 200 },
        );
      }
      return new Response("must not prepare", { status: 500 });
    });
    return { fetchImpl, restore: mockFetch(fetchImpl) };
  }

  it.each([
    ["3.9% (INFR)", "0.039", 390],
    ["5.9% (BCAT)", "0.059", 590],
  ])(
    "returns a %s measurement quote while the default path still rejects it",
    async (_label, priceImpactPct, expectedBps) => {
      const { fetchImpl, restore } = mockImpactQuote(priceImpactPct);
      try {
        const layer = buildLayer();
        const measured = await Effect.runPromise(
          runQuote(layer, quoteRequest(true)).pipe(Effect.result),
        );
        expect(measured._tag).toBe("Success");
        if (measured._tag === "Success") {
          expect(measured.success.priceImpactBps).toBe(expectedBps);
          expect(measured.success.outAmountAtomic).toBe(990_000n);
          expect(measured.success.request.forMeasurementOnly).toBe(true);
        }

        const rejected = await Effect.runPromise(
          runQuote(layer, quoteRequest(false)).pipe(Effect.result),
        );
        expect(rejected._tag).toBe("Failure");
        if (rejected._tag === "Failure") {
          expect(rejected.failure).toBeInstanceOf(SwapValidationError);
          if (rejected.failure instanceof SwapValidationError) {
            expect(rejected.failure.reason).toBe("price_impact_exceeded");
          }
        }
        expect(fetchImpl).toHaveBeenCalledTimes(2);
      } finally {
        restore();
      }
    },
  );

  it("reproduces the paper HOT_WINDOW INFR/BCAT bug: both quotes are measurable", async () => {
    // The exact paper report (v0.27.0): thin pools INFR ~3.9% and BCAT ~5.9%
    // had their exit-impact probes swallowed as "unavailable".
    let quoteCount = 0;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: the URL is produced by the Jupiter client under test.
      if (String(url as unknown).includes("/swap/v1/quote")) {
        const priceImpactPct = quoteCount === 0 ? "0.039" : "0.059";
        quoteCount += 1;
        return new Response(
          JSON.stringify(jupiterQuote(inputMint, outputMint, amountAtomic, { priceImpactPct })),
          { status: 200 },
        );
      }
      return new Response("must not prepare", { status: 500 });
    });
    try {
      const layer = makeAdapterLayer({ paperTrading: true });
      const impacts = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const infr = yield* adapter.quoteSwap(quoteRequest(true));
          const bcat = yield* adapter.quoteSwap(quoteRequest(true));
          return [infr.priceImpactBps, bcat.priceImpactBps] as const;
        }).pipe(Effect.provide(layer)),
      );
      expect(impacts).toEqual([390, 590]);
    } finally {
      restore();
    }
  });

  it("re-enforces the hard cap before building an execution transaction", async () => {
    const { fetchImpl, restore } = mockImpactQuote("0.059");
    try {
      const layer = makeAdapterLayer({ paperTrading: true });
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap || !adapter.prepareSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap(quoteRequest(true));
          return yield* adapter.prepareSwap(quote);
        }).pipe(Effect.provide(layer), Effect.result),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(SwapValidationError);
        if (result.failure instanceof SwapValidationError) {
          expect(result.failure.reason).toBe("price_impact_exceeded");
          expect(result.failure.stage).toBe("quote");
          expect(result.failure.message).toContain("exceeds 100bps");
        }
      }
      // Only the quote call happened: no /swap build transaction was requested.
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(
        fetchImpl.mock.calls.some(([url]) =>
          // SAFETY: the URL is produced by the Jupiter client under test.
          String(url as unknown).includes("/swap/v1/swap"),
        ),
      ).toBe(false);
    } finally {
      restore();
    }
  });
});

// Regression (CodeRabbit on PR #1117): missing/non-numeric/negative
// `priceImpactPct` is invalid impact DATA — `malformed_payload`, never a
// confirmed `price_impact_exceeded` cap refusal. `exit-impact.ts` maps the
// former to "unavailable" (proceed fail-open) and the latter to "exceeds".
describe("AdapterService.quoteSwap price-impact payload validation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const inputMint = USDC_MINT;
  const outputMint = SOL_MINT;
  const amountAtomic = 1_000_000n;
  const MEME_MINT = "MemeToken1111111111111111111111111111111111111";

  type QuoteMutation = (quote: JupiterQuoteJson) => JupiterQuoteJson;

  const invalidImpactPayloads: ReadonlyArray<readonly [string, QuoteMutation]> = [
    [
      "missing",
      (quote) => {
        // SAFETY: test fixture mutation: the optional view only lets this
        // case remove the provider field to model a missing priceImpactPct.
        delete (quote as { priceImpactPct?: string }).priceImpactPct;
        return quote;
      },
    ],
    ["non-numeric", (quote) => ({ ...quote, priceImpactPct: "not-a-number" })],
    ["blank", (quote) => ({ ...quote, priceImpactPct: "   " })],
    ["negative", (quote) => ({ ...quote, priceImpactPct: "-0.001" })],
  ];

  function quoteOnce(
    layer: Layer.Layer<AdapterService, never, never>,
    forMeasurementOnly: boolean,
  ): Effect.Effect<SwapQuote, Error, never> {
    return Effect.gen(function* () {
      const adapter = yield* AdapterService;
      if (!adapter.quoteSwap) {
        return yield* Effect.fail(new Error("generic swap API unavailable"));
      }
      return yield* adapter.quoteSwap({
        inputMint,
        outputMint,
        amountAtomic,
        slippageBps: 50,
        forMeasurementOnly,
      });
    }).pipe(Effect.provide(layer));
  }

  it.each(invalidImpactPayloads)(
    "rejects a %s priceImpactPct as malformed_payload, never price_impact_exceeded",
    async (_label, mutate) => {
      const fetchImpl = vi.fn(async (url: string | URL | Request) => {
        // SAFETY: the URL is produced by the Jupiter client under test.
        if (String(url as unknown).includes("/swap/v1/quote")) {
          return new Response(
            JSON.stringify(mutate(jupiterQuote(inputMint, outputMint, amountAtomic))),
            { status: 200 },
          );
        }
        return new Response("must not prepare", { status: 500 });
      });
      const restore = mockFetch(fetchImpl);
      try {
        const layer = makeAdapterLayer({ paperTrading: true });
        // Both the execution path and the measurement-only probe path reject
        // invalid impact data: only the CAP is relaxed for measurement quotes.
        for (const forMeasurementOnly of [false, true]) {
          const result = await Effect.runPromise(
            quoteOnce(layer, forMeasurementOnly).pipe(Effect.result),
          );
          if (result._tag !== "Failure") {
            throw new Error(`expected a malformed quote rejection (${String(forMeasurementOnly)})`);
          }
          expect(result.failure).toBeInstanceOf(SwapValidationError);
          if (result.failure instanceof SwapValidationError) {
            expect(result.failure.reason).toBe("malformed_payload");
            expect(result.failure.message).toContain("missing or invalid");
          }
        }
        // No /swap build or send path was ever reached.
        expect(
          fetchImpl.mock.calls.some(([url]) =>
            // SAFETY: the URL is produced by the Jupiter client under test.
            String(url as unknown).includes("/swap/v1/swap"),
          ),
        ).toBe(false);
      } finally {
        restore();
      }
    },
  );

  it("maps a malformed impact rejection to exit-impact 'unavailable', never 'exceeds'", async () => {
    const probe = resolveExitImpactProbe({
      lane: "hot-window",
      positionSizeUsd: 30,
      singleSided: false,
      solFundedQuoteDeposit: false,
      tokenXMint: SOL_MINT,
      tokenYMint: MEME_MINT,
      tokenXPriceUsd: 150,
      tokenYPriceUsd: 2,
      majorMints: new Set([SOL_MINT, USDC_MINT]),
    });
    if (probe === null) throw new Error("probe fixture must resolve");
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: the URL is produced by the Jupiter client under test.
      if (String(url as unknown).includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(
            jupiterQuote(MEME_MINT, SOL_MINT, 7_500_000_000n, { priceImpactPct: "-0.001" }),
          ),
          { status: 200 },
        );
      }
      return new Response("must not prepare", { status: 500 });
    });
    try {
      const layer = makeAdapterLayer({ paperTrading: true });
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          const quoteSwap = adapter.quoteSwap;
          if (!quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          return yield* probeExitImpactQuote(
            { quoteSwap, getTokenDecimals: () => Effect.succeed(9), maxSwapSlippageBps: 50 },
            probe,
            0.05,
          );
        }).pipe(Effect.provide(layer)),
      );
      expect(outcome.status).toBe("unavailable");
      expect(outcome.status === "unavailable" ? outcome.reason : "").toContain(
        "Jupiter sell quote failed",
      );
    } finally {
      restore();
    }
  });
});

describe("AdapterService bounded exit settlement impact cap", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const inputMint = USDC_MINT;
  const outputMint = SOL_MINT;
  const amountAtomic = 1_000_000n;

  function request(overrides: Partial<SwapRequest> = {}): SwapRequest {
    return {
      inputMint,
      outputMint,
      amountAtomic,
      slippageBps: 50,
      ...overrides,
    };
  }

  function mockQuoteImpact(
    priceImpactPct: string,
    mints: { readonly inputMint?: string; readonly outputMint?: string } = {},
  ) {
    const quoteInputMint = mints.inputMint ?? inputMint;
    const quoteOutputMint = mints.outputMint ?? outputMint;
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      // SAFETY: the URL is produced by the Jupiter client under test.
      if (String(url as unknown).includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(
            jupiterQuote(quoteInputMint, quoteOutputMint, amountAtomic, { priceImpactPct }),
          ),
          { status: 200 },
        );
      }
      return new Response("must not build", { status: 500 });
    });
    return { fetchImpl, restore: mockFetch(fetchImpl) };
  }

  function runQuote(
    layer: Layer.Layer<AdapterService, never, never>,
    req: SwapRequest,
  ): Effect.Effect<SwapQuote, Error, never> {
    return Effect.gen(function* () {
      const adapter = yield* AdapterService;
      if (!adapter.quoteSwap) {
        return yield* Effect.fail(new Error("generic swap API unavailable"));
      }
      return yield* adapter.quoteSwap(req);
    }).pipe(Effect.provide(layer));
  }

  function quoteFixture(priceImpactPct: string, overrides: Partial<SwapRequest> = {}): SwapQuote {
    const req = request(overrides);
    return {
      request: req,
      outAmountAtomic: 990_000n,
      minimumOutAmountAtomic: 980_000n,
      priceImpactBps: Number(priceImpactPct) * 10_000,
      quotedAt: Date.now(),
      route: [{ inputMint, outputMint }],
      rawQuote: jupiterQuote(inputMint, outputMint, amountAtomic, { priceImpactPct }),
    };
  }

  it("keeps the 100 bps hard cap for normal swaps at the 101 bps boundary", async () => {
    const { restore } = mockQuoteImpact("0.0101");
    try {
      const layer = makeAdapterLayer();
      const result = await Effect.runPromise(runQuote(layer, request()).pipe(Effect.result));
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure).toBeInstanceOf(SwapValidationError);
        if (result.failure instanceof SwapValidationError) {
          expect(result.failure.reason).toBe("price_impact_exceeded");
          expect(result.failure.message).toBe("Swap price impact exceeds 100bps");
        }
      }
    } finally {
      restore();
    }
  });

  it("ignores the exit settlement override on SOL -> Token entries and non-SOL swaps at 101 bps", async () => {
    const layer = makeAdapterLayer();
    const tokenA = Keypair.generate().publicKey.toBase58();
    const cases = [
      // SOL -> Token (entry direction) is never a settlement unwind.
      request({ inputMint: SOL_MINT, outputMint: USDC_MINT, exitSettlementMaxImpactBps: 350 }),
      // TokenA -> USDC (non-SOL output) is not a Token -> SOL settlement sale.
      request({ inputMint: tokenA, outputMint: USDC_MINT, exitSettlementMaxImpactBps: 350 }),
    ];
    for (const req of cases) {
      const { restore } = mockQuoteImpact("0.0101", {
        inputMint: req.inputMint,
        outputMint: req.outputMint,
      });
      try {
        const result = await Effect.runPromise(runQuote(layer, req).pipe(Effect.result));
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure") {
          expect(result.failure).toBeInstanceOf(SwapValidationError);
          if (result.failure instanceof SwapValidationError) {
            expect(result.failure.reason).toBe("price_impact_exceeded");
            expect(result.failure.message).toBe("Swap price impact exceeds 100bps");
          }
        }
      } finally {
        restore();
      }
    }

    // prepareSwap revalidates the raw payload: a smuggled override on an
    // entry-direction quote still fails at the 100 bps hard cap.
    const entryQuote: SwapQuote = {
      request: request({
        inputMint: SOL_MINT,
        outputMint: USDC_MINT,
        exitSettlementMaxImpactBps: 350,
      }),
      outAmountAtomic: 990_000n,
      minimumOutAmountAtomic: 980_000n,
      priceImpactBps: 220,
      quotedAt: Date.now(),
      route: [{ inputMint: SOL_MINT, outputMint: USDC_MINT }],
      rawQuote: jupiterQuote(SOL_MINT, USDC_MINT, amountAtomic, { priceImpactPct: "0.022" }),
    };
    const prep = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.prepareSwap) return yield* Effect.fail(new Error("missing prepareSwap"));
        return yield* adapter.prepareSwap(entryQuote);
      }).pipe(Effect.provide(layer), Effect.result),
    );
    expect(prep._tag).toBe("Failure");
    if (prep._tag === "Failure" && prep.failure instanceof SwapValidationError) {
      expect(prep.failure.reason).toBe("price_impact_exceeded");
      expect(prep.failure.message).toBe("Swap price impact exceeds 100bps");
    }
  });

  it("accepts exactly 100 bps under the default hard cap", async () => {
    const { restore } = mockQuoteImpact("0.01");
    try {
      const layer = makeAdapterLayer();
      const result = await Effect.runPromise(runQuote(layer, request()).pipe(Effect.result));
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") {
        expect(result.success.priceImpactBps).toBe(100);
        expect(result.success.request.exitSettlementMaxImpactBps).toBeUndefined();
      }
    } finally {
      restore();
    }
  });

  it("allows a bounded exit settlement override on quoteSwap and clamps it at 500 bps", async () => {
    const layer = makeAdapterLayer();
    const allowed = mockQuoteImpact("0.022");
    try {
      const result = await Effect.runPromise(
        runQuote(layer, request({ exitSettlementMaxImpactBps: 350 })).pipe(Effect.result),
      );
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") {
        expect(result.success.priceImpactBps).toBe(220);
        expect(result.success.request.exitSettlementMaxImpactBps).toBe(350);
      }
    } finally {
      allowed.restore();
    }

    const clamped = mockQuoteImpact("0.0501");
    try {
      const result = await Effect.runPromise(
        runQuote(layer, request({ exitSettlementMaxImpactBps: 600 })).pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure" && result.failure instanceof SwapValidationError) {
        expect(result.failure.reason).toBe("price_impact_exceeded");
        expect(result.failure.message).toBe("Swap price impact exceeds 500bps");
      }
    } finally {
      clamped.restore();
    }

    const atCeiling = mockQuoteImpact("0.05");
    try {
      const result = await Effect.runPromise(
        runQuote(layer, request({ exitSettlementMaxImpactBps: 600 })).pipe(Effect.result),
      );
      expect(result._tag).toBe("Success");
      if (result._tag === "Success") {
        expect(result.success.priceImpactBps).toBe(500);
      }
    } finally {
      atCeiling.restore();
    }
  });

  it("ignores non-finite or negative exit settlement overrides (falls back to 100 bps)", async () => {
    const layer = makeAdapterLayer();
    for (const override of [-50, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { restore } = mockQuoteImpact("0.0101");
      try {
        const result = await Effect.runPromise(
          runQuote(layer, request({ exitSettlementMaxImpactBps: override })).pipe(Effect.result),
        );
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure" && result.failure instanceof SwapValidationError) {
          expect(result.failure.reason).toBe("price_impact_exceeded");
          expect(result.failure.message).toBe("Swap price impact exceeds 100bps");
        }
      } finally {
        restore();
      }
    }
  });

  it("re-enforces the 500 bps clamp in prepareSwap, simulateSwap, and submitSwap", async () => {
    const layer = makeAdapterLayer();
    const overCapQuote = quoteFixture("0.0501", { exitSettlementMaxImpactBps: 600 });
    const preparedOverCap = {
      quote: overCapQuote,
      transactionBase64: "prepared",
      transactionFormat: "versioned" as const,
      preparedAt: Date.now(),
    };

    const prepared = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.prepareSwap) return yield* Effect.fail(new Error("missing prepareSwap"));
        return yield* adapter.prepareSwap(overCapQuote);
      }).pipe(Effect.provide(layer), Effect.result),
    );
    expect(prepared._tag).toBe("Failure");
    if (prepared._tag === "Failure" && prepared.failure instanceof SwapValidationError) {
      expect(prepared.failure.reason).toBe("price_impact_exceeded");
      expect(prepared.failure.message).toBe("Swap price impact exceeds 500bps");
    }

    const simulated = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.simulateSwap) return yield* Effect.fail(new Error("missing simulateSwap"));
        return yield* adapter.simulateSwap(preparedOverCap);
      }).pipe(Effect.provide(layer), Effect.result),
    );
    expect(simulated._tag).toBe("Failure");
    if (simulated._tag === "Failure" && simulated.failure instanceof SwapValidationError) {
      expect(simulated.failure.reason).toBe("price_impact_exceeded");
      expect(simulated.failure.message).toBe("Swap price impact exceeds 500bps");
    }

    const submitted = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.submitSwap) return yield* Effect.fail(new Error("missing submitSwap"));
        return yield* adapter.submitSwap(preparedOverCap);
      }).pipe(Effect.provide(layer), Effect.result),
    );
    expect(submitted._tag).toBe("Failure");
    if (submitted._tag === "Failure" && submitted.failure instanceof SwapValidationError) {
      expect(submitted.failure.reason).toBe("price_impact_exceeded");
      expect(submitted.failure.message).toBe("Swap price impact exceeds 500bps");
    }
  });

  it("allows an in-cap bounded override (499 bps <= 500) through prepare/simulate/submit validation", async () => {
    const layer = makeAdapterLayer();
    const quote = quoteFixture("0.0499", { exitSettlementMaxImpactBps: 600 });
    const restore = mockFetch(async () => new Response("build failed", { status: 500 }));
    try {
      const prep = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.prepareSwap) return yield* Effect.fail(new Error("missing prepareSwap"));
          return yield* adapter.prepareSwap(quote);
        }).pipe(Effect.provide(layer), Effect.result),
      );
      expect(prep._tag).toBe("Failure");
      if (prep._tag === "Failure") {
        expect(prep.failure).not.toBeInstanceOf(SwapValidationError);
        expect(prep.failure.message).toContain("Jupiter swap build failed: 500");
      }

      const prepared = {
        quote,
        transactionBase64: "prepared",
        transactionFormat: "versioned" as const,
        preparedAt: Date.now(),
      };
      const simulated = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.simulateSwap) return yield* Effect.fail(new Error("missing simulateSwap"));
          return yield* adapter.simulateSwap(prepared);
        }).pipe(Effect.provide(layer), Effect.result),
      );
      expect(simulated._tag).toBe("Failure");
      if (simulated._tag === "Failure" && simulated.failure instanceof SwapValidationError) {
        expect(simulated.failure.reason).toBe("malformed_payload");
        expect(simulated.failure.message).toContain("not prepared by this adapter");
      }

      const submitted = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.submitSwap) return yield* Effect.fail(new Error("missing submitSwap"));
          return yield* adapter.submitSwap(prepared);
        }).pipe(Effect.provide(layer), Effect.result),
      );
      expect(submitted._tag).toBe("Failure");
      if (submitted._tag === "Failure" && submitted.failure instanceof SwapValidationError) {
        expect(submitted.failure.reason).toBe("simulation_required");
      }
    } finally {
      restore();
    }
  });

  it("fails closed without a confirmed impact refusal when the quote_impact kernel is unavailable", async () => {
    const layer = makeAdapterLayer();
    const { restore } = mockQuoteImpact("0.022");
    const previous = process.env.PRISM_BLOOD_BIN;
    process.env.PRISM_BLOOD_BIN = join(tmpdir(), "definitely-missing-quote-impact-bin");
    try {
      const result = await Effect.runPromise(
        runQuote(layer, request({ exitSettlementMaxImpactBps: 350 })).pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") return;
      expect(result.failure).not.toBeInstanceOf(SwapValidationError);
      expect(result.failure.message).toContain("Swap price impact kernel unavailable");
    } finally {
      if (previous === undefined) delete process.env.PRISM_BLOOD_BIN;
      else process.env.PRISM_BLOOD_BIN = previous;
      restore();
    }
  });

  it("ignores an exit settlement override on a measurement-only quote at execution stages", async () => {
    const layer = makeAdapterLayer();
    const { restore } = mockQuoteImpact("0.022");
    try {
      const measured = await Effect.runPromise(
        runQuote(
          layer,
          request({ forMeasurementOnly: true, exitSettlementMaxImpactBps: 350 }),
        ).pipe(Effect.result),
      );
      expect(measured._tag).toBe("Success");
      if (measured._tag !== "Success") return;
      expect(measured.success.priceImpactBps).toBe(220);

      const prep = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.prepareSwap) return yield* Effect.fail(new Error("missing prepareSwap"));
          return yield* adapter.prepareSwap(measured.success);
        }).pipe(Effect.provide(layer), Effect.result),
      );
      expect(prep._tag).toBe("Failure");
      if (prep._tag === "Failure" && prep.failure instanceof SwapValidationError) {
        expect(prep.failure.reason).toBe("price_impact_exceeded");
        expect(prep.failure.message).toBe("Swap price impact exceeds 100bps");
      }
    } finally {
      restore();
    }
  });
});

describe("AdapterService generic Jupiter swaps", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("quotes, prepares, simulates, and submits a generic SOL-funded route", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const message = new TransactionMessage({
      payerKey: walletKeypair.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [],
    }).compileToV0Message();
    const transactionBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString(
      "base64",
    );
    const captured: CapturedSwap = {
      quoteUrl: "",
      swapBody: {},
    };
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      const requestUrl = String(url as unknown);
      if (requestUrl.includes("/swap/v1/quote")) {
        captured.quoteUrl = requestUrl;
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
      }
      // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
      captured.swapBody = JSON.parse((init?.body as string | undefined) ?? "{}");
      return new Response(JSON.stringify({ swapTransaction: transactionBase64 }));
    });
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({
      context: { slot: 1 },
      value: { err: null, logs: ["Program success"], unitsConsumed: 42, innerInstructions: [] },
    });
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig");
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
      context: { slot: 2 },
      value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
    });

    try {
      await expect(
        Effect.runPromise(genericSwapEffect(buildLayer(), SOL_MINT, outputMint, amountAtomic)),
      ).resolves.toBe("sig");
      expect(captured.quoteUrl).toContain(`inputMint=${SOL_MINT}`);
      expect(captured.quoteUrl).toContain(`outputMint=${outputMint}`);
      expect(captured.swapBody.asLegacyTransaction).toBe(false);
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("reports a failed simulation with the instruction error and program log tail", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const message = new TransactionMessage({
      payerKey: walletKeypair.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [],
    }).compileToV0Message();
    const transactionBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString(
      "base64",
    );
    const restore = mockFetch(async (url: string | URL | Request, init?: RequestInit) => {
      // SAFETY: the fixture URL is a string; only its route decides the response.
      const requestUrl = String(url as unknown);
      if (requestUrl.includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
      }
      // SAFETY: the swap build body is produced by the adapter itself.
      JSON.parse((init?.body as string | undefined) ?? "{}");
      return new Response(JSON.stringify({ swapTransaction: transactionBase64 }));
    });
    const programLogs = [
      "Program log: Instruction: Swap",
      "Program log: AnchorError occurred. Error Code: ExceededSlippage. Error Number: 6001.",
      "Program JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4 failed: custom program error: 0x1771",
    ];
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({
      context: { slot: 1 },
      value: {
        err: { InstructionError: [3, { Custom: 6001 }] },
        logs: programLogs,
        unitsConsumed: 90_000,
        innerInstructions: [],
      },
    });
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig");

    try {
      const failure = await Effect.runPromise(
        genericSwapEffect(buildLayer(), SOL_MINT, outputMint, amountAtomic).pipe(Effect.flip),
      );
      const text = String(failure);
      expect(text).toContain('{"InstructionError":[3,{"Custom":6001}]}');
      expect(text).toContain("ExceededSlippage");
      expect(text).toContain("custom program error: 0x1771");
      expect(text).not.toContain("[object Object]");
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("resolves a submitted swap with the signature only after confirmation succeeds", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const message = new TransactionMessage({
      payerKey: walletKeypair.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [],
    }).compileToV0Message();
    const transactionBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString(
      "base64",
    );
    const restore = mockFetch(async (url: string | URL | Request) =>
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      String(url as unknown).includes("/swap/v1/quote")
        ? new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)))
        : new Response(JSON.stringify({ swapTransaction: transactionBase64 })),
    );
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({
      context: { slot: 1 },
      value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
    });
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("delayed-sig");
    let releaseConfirmation: (() => void) | undefined;
    const confirmation = new Promise<{
      context: { slot: number };
      value: Array<{
        slot: number;
        confirmations: number;
        err: null;
        confirmationStatus: "confirmed";
      }>;
    }>((resolve) => {
      releaseConfirmation = () =>
        resolve({
          context: { slot: 2 },
          value: [{ slot: 2, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
        });
    });
    const confirmSpy = vi
      .spyOn(Connection.prototype, "getSignatureStatuses")
      .mockImplementation(() => confirmation);
    let settled = false;

    try {
      const result = Effect.runPromise(
        genericSwapEffect(buildLayer(), SOL_MINT, outputMint, amountAtomic),
      ).then((signature) => {
        settled = true;
        return signature;
      });
      await vi.waitFor(() =>
        expect(confirmSpy).toHaveBeenCalledWith(["delayed-sig"], {
          searchTransactionHistory: true,
        }),
      );
      expect(settled).toBe(false);
      releaseConfirmation?.();
      await expect(result).resolves.toBe("delayed-sig");
      expect(settled).toBe(true);
    } finally {
      releaseConfirmation?.();
      restore();
    }
  });

  it.each([
    ["stale", { advanceMs: 30_001, quoteOverrides: {} }],
    ["excessive impact", { advanceMs: 0, quoteOverrides: { priceImpactPct: "0.0101" } }],
    ["mint mismatch", { advanceMs: 0, quoteOverrides: { outputMint: SOL_MINT } }],
  ])("does not prepare or send a %s quote", async (_name, scenario) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-30T00:00:00Z"));
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const fetchSpy = vi.fn(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      if (String(url as unknown).includes("/swap/v1/quote")) {
        return new Response(
          JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic, scenario.quoteOverrides)),
        );
      }
      return new Response("must not prepare", { status: 500 });
    });
    const restore = mockFetch(fetchSpy);
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap || !adapter.prepareSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint,
            amountAtomic,
            slippageBps: 50,
          });
          vi.setSystemTime(Date.now() + scenario.advanceMs);
          return yield* adapter.prepareSwap(quote);
        }).pipe(Effect.provide(buildLayer()), Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("rejects a malformed transaction payload before simulation or submission", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      if (String(url as unknown).includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)));
      }
      return new Response(JSON.stringify({ swapTransaction: "not-base64!!" }));
    });
    const simulateSpy = vi.spyOn(Connection.prototype, "simulateTransaction");
    const sendSpy = vi.spyOn(Connection.prototype, "sendRawTransaction");

    try {
      const result = await Effect.runPromise(
        genericSwapEffect(buildLayer(), SOL_MINT, outputMint, amountAtomic).pipe(Effect.result),
      );
      expect(result._tag).toBe("Failure");
      expect(simulateSpy).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("returns no price evidence when only a configured fallback exists", async () => {
    const restore = mockFetch(async () => new Response("price unavailable", { status: 503 }));

    try {
      const evidence = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.getTokenPriceEvidence) {
            return yield* Effect.fail(new Error("price evidence API unavailable"));
          }
          return yield* adapter.getTokenPriceEvidence([SOL_MINT]);
        }).pipe(Effect.provide(buildLayer())),
      );
      expect(evidence).toEqual([]);
    } finally {
      restore();
    }
  });

  it("maps confirmed RPC signature status into the typed swap status", async () => {
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
      context: { slot: 42 },
      value: [
        {
          slot: 42,
          confirmations: 1,
          err: null,
          confirmationStatus: "confirmed",
        },
      ],
    });

    const status = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.getSwapStatus) {
          return yield* Effect.fail(new Error("swap status API unavailable"));
        }
        return yield* adapter.getSwapStatus("mock-signature");
      }).pipe(Effect.provide(buildLayer())),
    );

    expect(status).toEqual({ state: "confirmed", error: null });
  });

  it("returns output and fee from a confirmed transaction", async () => {
    const response: VersionedTransactionResponse = {
      slot: 1,
      transaction: {
        message: new TransactionMessage({
          payerKey: walletKeypair.publicKey,
          recentBlockhash: "11111111111111111111111111111111",
          instructions: [],
        }).compileToV0Message(),
        signatures: [],
      },
      blockTime: null,
      meta: {
        fee: 5_000,
        preBalances: [1_000_000_000],
        postBalances: [1_001_000_000],
        err: null,
        innerInstructions: null,
        logMessages: null,
        preTokenBalances: null,
        postTokenBalances: null,
      },
    };
    vi.spyOn(Connection.prototype, "getTransaction").mockResolvedValue(response);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.getConfirmedSwapOutput) {
          return yield* Effect.fail(new Error("swap output API unavailable"));
        }
        return yield* adapter.getConfirmedSwapOutput("mock-sig");
      }).pipe(Effect.provide(buildLayer())),
    );

    expect(result).toEqual({ outputAtomic: 1_000_000n, feeAtomic: 5_000n });
  });

  it("returns null when the confirmed transaction is unavailable", async () => {
    vi.spyOn(Connection.prototype, "getTransaction").mockResolvedValue(null);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.getConfirmedSwapOutput) {
          return yield* Effect.fail(new Error("swap output API unavailable"));
        }
        return yield* adapter.getConfirmedSwapOutput("mock-sig");
      }).pipe(Effect.provide(buildLayer())),
    );

    expect(result).toBeNull();
  });

  it("returns the confirmed tx fee even when native SOL decreased (prep swap)", async () => {
    // Entry-prep swaps buy pool tokens: native SOL always drops (input and/or
    // fee), so getConfirmedSwapOutput returns null. The fee-only reader must
    // still surface meta.fee or every prep receipt feeUsd is null.
    const response: VersionedTransactionResponse = {
      slot: 1,
      transaction: {
        message: new TransactionMessage({
          payerKey: walletKeypair.publicKey,
          recentBlockhash: "11111111111111111111111111111111",
          instructions: [],
        }).compileToV0Message(),
        signatures: [],
      },
      blockTime: null,
      meta: {
        fee: 7_500,
        preBalances: [2_000_000_000],
        postBalances: [1_500_000_000],
        err: null,
        innerInstructions: null,
        logMessages: null,
        preTokenBalances: null,
        postTokenBalances: null,
      },
    };
    vi.spyOn(Connection.prototype, "getTransaction").mockResolvedValue(response);

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.getConfirmedSwapFee) {
          return yield* Effect.fail(new Error("swap fee API unavailable"));
        }
        const output = adapter.getConfirmedSwapOutput
          ? yield* adapter.getConfirmedSwapOutput("mock-sig")
          : "missing";
        const fee = yield* adapter.getConfirmedSwapFee("mock-sig");
        return { output, fee };
      }).pipe(Effect.provide(buildLayer())),
    );

    expect(result.output).toBeNull();
    expect(result.fee).toEqual({ feeAtomic: 7_500n });
  });

  it("returns null fee when the confirmed transaction is unavailable", async () => {
    vi.spyOn(Connection.prototype, "getTransaction").mockResolvedValue(null);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (!adapter.getConfirmedSwapFee) {
          return yield* Effect.fail(new Error("swap fee API unavailable"));
        }
        return yield* adapter.getConfirmedSwapFee("mock-sig");
      }).pipe(Effect.provide(buildLayer())),
    );
    expect(result).toBeNull();
  });

  it("invalidates balance caches when confirmation reports an on-chain failure", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const message = new TransactionMessage({
      payerKey: walletKeypair.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [],
    }).compileToV0Message();
    const transactionBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString(
      "base64",
    );
    const restore = mockFetch(async (url: string | URL | Request) =>
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      String(url as unknown).includes("/swap/v1/quote")
        ? new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)))
        : new Response(JSON.stringify({ swapTransaction: transactionBase64 })),
    );
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({
      context: { slot: 1 },
      value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
    });
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("sig");
    const getBalanceSpy = vi
      .spyOn(Connection.prototype, "getBalance")
      .mockResolvedValue(1_000_000_000);
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue({
      context: { slot: 2 },
      value: [
        {
          slot: 2,
          confirmations: 1,
          err: new Error("confirmation failed"),
          confirmationStatus: "confirmed",
        },
      ],
    });

    try {
      const result = await Effect.runPromise(
        genericSwapAndReadBalanceEffect(buildLayer(), SOL_MINT, outputMint, amountAtomic),
      );
      expect(result.before).toBe(1_000_000_000n);
      expect(result.cached).toBe(result.before);
      expect(result.after).toBe(result.before);
      expect(result.outcome._tag).toBe("Failure");
      expect(getBalanceSpy).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  it("remains pending until confirmTransaction settles, and rejects on confirmation failure", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const message = new TransactionMessage({
      payerKey: walletKeypair.publicKey,
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [],
    }).compileToV0Message();
    const transactionBase64 = Buffer.from(new VersionedTransaction(message).serialize()).toString(
      "base64",
    );
    const restore = mockFetch(async (url: string | URL | Request) =>
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      String(url as unknown).includes("/swap/v1/quote")
        ? new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)))
        : new Response(JSON.stringify({ swapTransaction: transactionBase64 })),
    );
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue({
      context: { slot: 1 },
      value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
    });
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockResolvedValue("pending-sig");
    let releaseConfirmation: (() => void) | undefined;
    const confirmation = new Promise<{
      context: { slot: number };
      value: Array<{
        slot: number;
        confirmations: number;
        err: Error;
        confirmationStatus: "confirmed";
      }>;
    }>((resolve) => {
      releaseConfirmation = () =>
        resolve({
          context: { slot: 2 },
          value: [
            {
              slot: 2,
              confirmations: 1,
              err: new Error("confirmation failed"),
              confirmationStatus: "confirmed",
            },
          ],
        });
    });
    const confirmSpy = vi
      .spyOn(Connection.prototype, "getSignatureStatuses")
      .mockImplementation(() => confirmation);
    let settled = false;

    try {
      const result = Effect.runPromise(
        genericSwapEffect(buildLayer(), SOL_MINT, outputMint, amountAtomic).pipe(Effect.result),
      ).then((outcome) => {
        settled = true;
        return outcome;
      });
      await vi.waitFor(() =>
        expect(confirmSpy).toHaveBeenCalledWith(["pending-sig"], {
          searchTransactionHistory: true,
        }),
      );
      expect(settled).toBe(false);
      releaseConfirmation?.();
      const outcome = await result;
      expect(settled).toBe(true);
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag !== "Failure") return;
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      expect((outcome.failure as { message?: string }).message).toContain("confirmation failed");
    } finally {
      releaseConfirmation?.();
      restore();
    }
  });

  it("fails swapToken when prefetched quote inputMint does not match", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      String(url as unknown).includes("/swap/v1/quote")
        ? new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)))
        : new Response("unexpected", { status: 500 }),
    );
    const restore = mockFetch(fetchImpl);

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint,
            amountAtomic,
            slippageBps: 50,
          });
          const swapToken = adapter.swapToken;
          if (!swapToken) return yield* Effect.fail(new Error("swapToken unavailable"));
          return yield* swapToken(
            "WrongMint1111111111111111111111111111111111",
            quote.request.outputMint,
            quote.request.amountAtomic,
            quote.rawQuote,
          );
        }).pipe(Effect.provide(buildLayer())),
      );
      expect(result).toBe("unexpected-success");
    } catch (err) {
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      expect((err as { message?: string }).message).toContain(
        "Jupiter quote does not match request",
      );
    } finally {
      restore();
    }
  });

  it("fails swapToken when prefetched quote outputMint does not match", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      String(url as unknown).includes("/swap/v1/quote")
        ? new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)))
        : new Response("unexpected", { status: 500 }),
    );
    const restore = mockFetch(fetchImpl);

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint,
            amountAtomic,
            slippageBps: 50,
          });
          const swapToken = adapter.swapToken;
          if (!swapToken) return yield* Effect.fail(new Error("swapToken unavailable"));
          return yield* swapToken(
            quote.request.inputMint,
            "WrongMint1111111111111111111111111111111111",
            quote.request.amountAtomic,
            quote.rawQuote,
          );
        }).pipe(Effect.provide(buildLayer())),
      );
      expect(result).toBe("unexpected-success");
    } catch (err) {
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      expect((err as { message?: string }).message).toContain(
        "Jupiter quote does not match request",
      );
    } finally {
      restore();
    }
  });

  it("fails swapToken when prefetched quote amount does not match", async () => {
    const outputMint = Keypair.generate().publicKey.toBase58();
    const amountAtomic = 1_000_000n;
    const fetchImpl = vi.fn(async (url: string | URL | Request) =>
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      String(url as unknown).includes("/swap/v1/quote")
        ? new Response(JSON.stringify(jupiterQuote(SOL_MINT, outputMint, amountAtomic)))
        : new Response("unexpected", { status: 500 }),
    );
    const restore = mockFetch(fetchImpl);

    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint,
            amountAtomic,
            slippageBps: 50,
          });
          const swapToken = adapter.swapToken;
          if (!swapToken) return yield* Effect.fail(new Error("swapToken unavailable"));
          return yield* swapToken(
            quote.request.inputMint,
            quote.request.outputMint,
            2_000_000n,
            quote.rawQuote,
          );
        }).pipe(Effect.provide(buildLayer())),
      );
      expect(result).toBe("unexpected-success");
    } catch (err) {
      // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
      expect((err as { message?: string }).message).toContain(
        "Jupiter quote does not match request",
      );
    } finally {
      restore();
    }
  });
});

describe("AdapterService shadow /order probe single-flight", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("drops overlapping detached shadow probes while one is in flight and resumes after it completes", async () => {
    const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
    let shadowFetches = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: mock fetch receives a URL string from the Jupiter quote client.
      const target = String(url as unknown);
      if (target.includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(USDC, SOL_MINT, 1_000_000n)), {
          status: 200,
        });
      }
      if (target.includes("/swap/v2/order")) {
        shadowFetches += 1;
        if (shadowFetches === 1) await firstGate;
        return new Response("{}", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });
    const layer = makeAdapterLayer({ jupiterSwapV2Mode: "shadow" });
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const request = {
            inputMint: USDC,
            outputMint: SOL_MINT,
            amountAtomic: 1_000_000n,
            slippageBps: 50,
          };
          const first = yield* adapter.quoteSwap(request);
          // Let the detached fiber enter fetch.
          let waited = 0;
          while (shadowFetches < 1 && waited < 200) {
            yield* Effect.sleep(5);
            waited += 5;
          }
          const inFlightAfterFirst = shadowFetches;
          const second = yield* adapter.quoteSwap(request);
          yield* Effect.sleep(30);
          const afterOverlappingQuote = shadowFetches;
          releaseFirst();
          // Wait for the first probe to finish and reset the single-flight slot.
          let attempts = 0;
          let thirdBurstFetches = shadowFetches;
          while (thirdBurstFetches < 2 && attempts < 20) {
            yield* Effect.sleep(10);
            yield* adapter.quoteSwap(request);
            yield* Effect.sleep(10);
            thirdBurstFetches = shadowFetches;
            attempts += 1;
          }
          return {
            inFlightAfterFirst,
            afterOverlappingQuote,
            thirdBurstFetches,
            firstOut: first.outAmountAtomic,
            secondOut: second.outAmountAtomic,
          };
        }).pipe(Effect.provide(layer)),
      );
      expect(result.inFlightAfterFirst).toBe(1);
      expect(result.afterOverlappingQuote).toBe(1);
      expect(result.thirdBurstFetches).toBeGreaterThanOrEqual(2);
      expect(result.firstOut).toBe(990_000n);
      expect(result.secondOut).toBe(990_000n);
    } finally {
      releaseFirst();
      restore();
    }
  });
});

function readShadowEvidenceRaw(dbPath: string): string | null {
  if (!existsSync(dbPath)) return null;
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    return null;
  }
  try {
    // SAFETY: the SELECT projects exactly the `value` TEXT column.
    const row = db
      .query("SELECT value FROM metadata WHERE key = ?")
      .get(JUPITER_V2_SHADOW_EVIDENCE_METADATA_FIELD) as { readonly value: string } | null;
    return row?.value ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

function adapterShadowOrderFixture(): JsonValue {
  // SAFETY: committed Jupiter V2 fixture JSON is trusted test data with a JSON object shape.
  const fixture = JSON.parse(
    readFileSync(join(import.meta.dirname, "fixtures", "jupiter-v2", "metis-order.json"), "utf8"),
  ) as { readonly [key: string]: JsonValue };
  const message = new TransactionMessage({
    payerKey: walletKeypair.publicKey,
    recentBlockhash: TEST_BLOCKHASH,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
      new TransactionInstruction({
        programId: new PublicKey(JUPITER_PROGRAM_ID),
        keys: [
          { pubkey: walletKeypair.publicKey, isSigner: true, isWritable: true },
          { pubkey: new PublicKey(USDC_MINT), isSigner: false, isWritable: false },
        ],
        data: Buffer.from([1, 2, 3, 4]),
      }),
    ],
  }).compileToV0Message();
  const transaction = Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
  return {
    ...fixture,
    transaction,
    taker: walletKeypair.publicKey.toBase58(),
    inAmount: "1000000000",
    outAmount: "6666666667",
    otherAmountThreshold: "6633333333",
  };
}

describe("AdapterService shadow /order evidence persistence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("persists evidence fail-open without altering the v1 quote path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-adapter-shadow-evidence-"));
    const dbPath = join(dir, "adapter.db");
    const orderFixture = adapterShadowOrderFixture();
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: mock fetch receives a URL string from the Jupiter quote client.
      const target = String(url as unknown);
      if (target.includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(USDC_MINT, SOL_MINT, 1_000_000_000n)), {
          status: 200,
        });
      }
      if (target.includes("/swap/v2/order")) {
        return new Response(JSON.stringify(orderFixture), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });
    const layer = makeAdapterLayer({ jupiterSwapV2Mode: "shadow" }, dbPath);
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 1_000_000_000n,
            slippageBps: 50,
          });
          let raw: string | null = null;
          let waited = 0;
          while (raw === null && waited < 2_000) {
            yield* Effect.sleep(10);
            waited += 10;
            raw = readShadowEvidenceRaw(dbPath);
          }
          return { outAmountAtomic: quote.outAmountAtomic, raw };
        }).pipe(Effect.provide(layer)),
      );
      expect(result.outAmountAtomic).toBe(990_000n);
      expect(result.raw).not.toBeNull();
      const parsed = parseJupiterV2ShadowEvidence(result.raw);
      expect(parsed.status).toBe("valid");
      expect(parsed.store.entries).toHaveLength(1);
      expect(parsed.store.entries[0]).toMatchObject({
        router: "metis",
        decision: "v2",
        invariantOk: true,
        verified: true,
        priorityFeeLamports: 5_000,
        fallbackReason: null,
      });
      expect(result.raw).not.toContain("https://");
      expect(result.raw).not.toContain(walletPrivateKey);
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps v1 quotes working when the shadow probe fails and records the fallback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-adapter-shadow-fallback-"));
    const dbPath = join(dir, "adapter.db");
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: mock fetch receives a URL string from the Jupiter quote client.
      const target = String(url as unknown);
      if (target.includes("/swap/v1/quote")) {
        return new Response(JSON.stringify(jupiterQuote(USDC_MINT, SOL_MINT, 1_000_000_000n)), {
          status: 200,
        });
      }
      if (target.includes("/swap/v2/order")) {
        throw new Error("shadow order socket hang up");
      }
      return new Response("unexpected", { status: 500 });
    });
    const layer = makeAdapterLayer({ jupiterSwapV2Mode: "shadow" }, dbPath);
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          const quote = yield* adapter.quoteSwap({
            inputMint: USDC_MINT,
            outputMint: SOL_MINT,
            amountAtomic: 1_000_000_000n,
            slippageBps: 50,
          });
          let raw: string | null = null;
          let waited = 0;
          while (raw === null && waited < 2_000) {
            yield* Effect.sleep(10);
            waited += 10;
            raw = readShadowEvidenceRaw(dbPath);
          }
          return { outAmountAtomic: quote.outAmountAtomic, raw };
        }).pipe(Effect.provide(layer)),
      );
      expect(result.outAmountAtomic).toBe(990_000n);
      const parsed = parseJupiterV2ShadowEvidence(result.raw);
      expect(parsed.status).toBe("valid");
      expect(parsed.store.entries).toHaveLength(1);
      expect(parsed.store.entries[0]).toMatchObject({
        router: null,
        decision: "fallback-v1",
        invariantOk: false,
        verified: false,
        fallbackReason: "v2_transport_error",
      });
    } finally {
      restore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("AdapterService.quoteSwap onlyDirectRoutes (PRIS-234)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("adds onlyDirectRoutes=true only when the caller opts in", async () => {
    const urls: string[] = [];
    const restore = mockFetch(async (url: string | URL | Request) => {
      // SAFETY: the mocked Jupiter URL is plain text for assertions.
      const u = String(url as unknown);
      if (u.includes("/swap/v1/quote")) {
        urls.push(u);
        return new Response(JSON.stringify(jupiterQuote(SOL_MINT, USDC_MINT, 1_000_000n)), {
          status: 200,
        });
      }
      return new Response("unexpected", { status: 500 });
    });
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const adapter = yield* AdapterService;
          if (!adapter.quoteSwap) {
            return yield* Effect.fail(new Error("generic swap API unavailable"));
          }
          yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint: USDC_MINT,
            amountAtomic: 1_000_000n,
            slippageBps: 50,
          });
          yield* adapter.quoteSwap({
            inputMint: SOL_MINT,
            outputMint: USDC_MINT,
            amountAtomic: 1_000_000n,
            slippageBps: 50,
            onlyDirectRoutes: true,
          });
        }).pipe(Effect.provide(buildLayer())),
      );
      expect(urls).toHaveLength(2);
      expect(urls[0]).not.toContain("onlyDirectRoutes");
      expect(urls[1]).toContain("onlyDirectRoutes=true");
    } finally {
      restore();
    }
  });
});
