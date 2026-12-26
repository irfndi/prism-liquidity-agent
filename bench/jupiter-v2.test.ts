import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fc from "fast-check";
import { Effect } from "effect";
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  MessageV1,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type MessageV0,
  type TransactionConfig,
} from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createInitializeAccount2Instruction,
  createInitializeAccount3Instruction,
  createInitializeAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ConfigLive,
  ConfigService,
  clearConfigWarnings,
  configDefaultFor,
  configWarnings,
} from "../engine/config-service.js";
import {
  getJupiterClientMetrics,
  jupiterFetch,
  resetJupiterGateForTest,
  setJupiterGateForTest,
} from "../engine/jupiter-client.js";
import {
  DEFAULT_JUPITER_V2_BASE_URL,
  DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS,
  JupiterV2VerificationError,
  assertRfqTransactionUnmodified,
  compareV2AgainstV1Route,
  computeJupiterV2NetOutputBreakdown,
  computeNetExpectedSwapOutput,
  executeJupiterV2Order,
  fetchJupiterV2Build,
  fetchJupiterV2Order,
  parseJupiterV2BuildResponse,
  parseJupiterV2ExecuteResponse,
  parseJupiterV2ExpireAtMs,
  parseJupiterV2OrderResponse,
  runJupiterV2ShadowComparison,
  verifyJupiterV2Transaction,
  type JupiterV2OrderQuote,
  type JupiterV2ShadowComparisonInput,
  type JupiterV2ShadowEvidenceEntry,
} from "../engine/jupiter-v2.js";
import {
  verifyRemoteSwapTransaction,
  verifySimulatedSwapDeltas,
} from "../engine/swap-tx-verify.js";
import { SOL_MINT } from "../engine/constants.js";
import type { JsonValue } from "../engine/types.js";
import { asFetch } from "./helpers.js";

const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUPITER_PROGRAM_ID = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const TEST_BLOCKHASH = "4wBqpZM9xaSheZzJSMawUKKwhdpChKbZ5eu5ky4Vigw";
const NOW_MS = Date.UTC(2026, 11, 20, 12, 0, 0);
const WALLET = Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, index) => index + 1));
const FIXTURE_DIR = join(import.meta.dirname, "fixtures", "jupiter-v2");

function readFixture<T = unknown>(name: string): T {
  // SAFETY: committed fixture JSON is trusted test data with the requested shape.
  return JSON.parse(readFileSync(join(FIXTURE_DIR, name), "utf8")) as T;
}

function fixtureRecord(name: string): Record<string, JsonValue> {
  return readFixture<Record<string, JsonValue>>(name);
}

function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function base64Tx(tx: Transaction | VersionedTransaction): string {
  const bytes =
    tx instanceof Transaction
      ? tx.serialize({ requireAllSignatures: false, verifySignatures: false })
      : tx.serialize();
  return encodeBase64(bytes);
}

function buildV0(
  instructions: ReadonlyArray<TransactionInstruction>,
  options: {
    readonly payer?: PublicKey;
    readonly recentBlockhash?: string;
    readonly lookups?: ReadonlyArray<AddressLookupTableAccount>;
  } = {},
): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: options.payer ?? WALLET.publicKey,
    recentBlockhash: options.recentBlockhash ?? TEST_BLOCKHASH,
    instructions: [...instructions],
  }).compileToV0Message(options.lookups ? [...options.lookups] : []);
  return new VersionedTransaction(message);
}

function buildV1(
  instructions: ReadonlyArray<TransactionInstruction>,
  transactionConfig: TransactionConfig,
): VersionedTransaction {
  const legacy = new TransactionMessage({
    payerKey: WALLET.publicKey,
    recentBlockhash: TEST_BLOCKHASH,
    instructions: [...instructions],
  }).compileToLegacyMessage();
  const message = new MessageV1({
    header: legacy.header,
    staticAccountKeys: legacy.staticAccountKeys,
    recentBlockhash: legacy.recentBlockhash,
    compiledInstructions: legacy.compiledInstructions,
    transactionConfig,
  });
  return new VersionedTransaction(message);
}

function swapInstruction(
  extraKeys: ReadonlyArray<{
    readonly pubkey: PublicKey;
    readonly isSigner?: boolean;
    readonly isWritable?: boolean;
  }> = [],
): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(JUPITER_PROGRAM_ID),
    keys: [
      { pubkey: WALLET.publicKey, isSigner: true, isWritable: true },
      ...extraKeys.map((key) => ({
        pubkey: key.pubkey,
        isSigner: key.isSigner ?? false,
        isWritable: key.isWritable ?? true,
      })),
    ],
    data: Buffer.from([1, 2, 3, 4]),
  });
}

function validSwapInstructions(): TransactionInstruction[] {
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
    swapInstruction(),
  ];
}

function baseVerifyInput() {
  return {
    wallet: WALLET.publicKey,
    inputMint: USDC_MINT,
    outputMint: SOL_MINT,
    inAmountAtomic: 1_000_000_000n,
    minimumOutAmountAtomic: 6_600_000_000n,
    maxPriorityFeeLamports: 500_000,
    maxComputeUnitPriceMicroLamports: 500_000,
    nowMs: NOW_MS,
  };
}

function validSimulationMetadata(inputMint = USDC_MINT, outputMint = SOL_MINT) {
  const received = 6_660_000_000;
  const fee = 5_000;
  if (outputMint === SOL_MINT) {
    return {
      preBalances: [10_000_000_000],
      postBalances: [10_000_000_000 + received - fee],
      fee,
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: inputMint,
          owner: WALLET.publicKey.toBase58(),
          uiTokenAmount: { amount: "1000000000" },
        },
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: inputMint,
          owner: WALLET.publicKey.toBase58(),
          uiTokenAmount: { amount: "0" },
        },
      ],
    };
  }
  return {
    preBalances: [10_000_000_000],
    postBalances: [10_000_000_000 - fee],
    fee,
    preTokenBalances: [
      {
        accountIndex: 1,
        mint: inputMint,
        owner: WALLET.publicKey.toBase58(),
        uiTokenAmount: { amount: "1000000000" },
      },
      {
        accountIndex: 2,
        mint: outputMint,
        owner: WALLET.publicKey.toBase58(),
        uiTokenAmount: { amount: "0" },
      },
    ],
    postTokenBalances: [
      {
        accountIndex: 1,
        mint: inputMint,
        owner: WALLET.publicKey.toBase58(),
        uiTokenAmount: { amount: "0" },
      },
      {
        accountIndex: 2,
        mint: outputMint,
        owner: WALLET.publicKey.toBase58(),
        uiTokenAmount: { amount: "6600000000" },
      },
    ],
  };
}

function tokenInstruction(
  programId: PublicKey,
  tag: number,
  keys: TransactionInstruction["keys"],
): TransactionInstruction {
  const data = Buffer.alloc(10);
  data[0] = tag;
  data.writeBigUInt64LE(1_000n, 1);
  data[9] = 6;
  return new TransactionInstruction({ programId, keys, data });
}

function v1Quote(outAmountAtomic: bigint) {
  return {
    request: {
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      slippageBps: 50,
    },
    outAmountAtomic,
    minimumOutAmountAtomic: (outAmountAtomic * 9_950n) / 10_000n,
    priceImpactBps: 4,
    quotedAt: NOW_MS,
    route: [{ inputMint: USDC_MINT, outputMint: SOL_MINT }],
    rawQuote: {
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      outAmount: outAmountAtomic.toString(),
      otherAmountThreshold: ((outAmountAtomic * 9_950n) / 10_000n).toString(),
      slippageBps: 50,
      priceImpactPct: "0.0004",
    },
  };
}

async function loadRuntimeConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

// ─── Parsers / fixtures ─────────────────────────────────────────────────────

describe("Jupiter Swap V2 schemas and committed fixtures", () => {
  it("parses Metis / JupiterZ / Dflow / OKX /order fixtures strictly", () => {
    const cases: ReadonlyArray<readonly [string, string, bigint, number, number]> = [
      ["metis-order.json", "metis", 6_666_666_667n, 0, 5_000],
      ["jupiterz-order.json", "jupiterz", 6_650_000_000n, 10, 12_000],
      ["dflow-order.json", "dflow", 6_640_000_000n, 25, 8_000],
      ["okx-order.json", "okx", 6_630_000_000n, 20, 9_000],
    ];
    for (const [file, router, outAmount, feeBps, priorityFee] of cases) {
      const parsed = parseJupiterV2OrderResponse(readFixture(file));
      expect(parsed.ok, file).toBe(true);
      if (!parsed.ok) continue;
      expect(parsed.value.router).toBe(router);
      expect(parsed.value.outAmount).toBe(outAmount);
      expect(parsed.value.feeBps).toBe(feeBps);
      expect(parsed.value.prioritizationFeeLamports).toBe(priorityFee);
      expect(parsed.value.otherAmountThreshold).toBeGreaterThan(0n);
      expect(parsed.value.otherAmountThreshold).toBeLessThanOrEqual(parsed.value.outAmount);
      expect(parsed.value.requestId).toContain(router);
      expect(parsed.value.priceImpactBps).not.toBeNull();
      expect(parsed.value.transaction.length).toBeGreaterThan(0);
      // Decodes as a real Solana transaction.
      const decoded = VersionedTransaction.deserialize(
        Buffer.from(parsed.value.transaction, "base64"),
      );
      expect(decoded.version).toBe(0);
    }
    const rfq = parseJupiterV2OrderResponse(readFixture("jupiterz-order.json"));
    expect(rfq.ok).toBe(true);
    if (rfq.ok) {
      expect(rfq.value.expireAt).toBe("2099-01-01T00:00:00.000Z");
      expect(rfq.value.quoteId).toBe("rfq-quote-1");
      expect(rfq.value.maker).not.toBeNull();
    }
  });

  it("fails closed on malformed/hostile order payloads (no silent coercion)", () => {
    expect(parseJupiterV2OrderResponse(readFixture("order-malformed.json")).ok).toBe(false);
    const valid = fixtureRecord("metis-order.json");
    expect(parseJupiterV2OrderResponse({ ...valid, outAmount: 6_666_666_667 }).ok).toBe(false);
    expect(parseJupiterV2OrderResponse({ ...valid, transaction: "" }).ok).toBe(false);
    expect(parseJupiterV2OrderResponse({ ...valid, requestId: undefined }).ok).toBe(false);
    expect(parseJupiterV2OrderResponse({ ...valid, router: "unknown" }).ok).toBe(false);
    expect(
      parseJupiterV2OrderResponse({ ...valid, otherAmountThreshold: valid.outAmount }).ok,
    ).toBe(true);
    expect(
      parseJupiterV2OrderResponse({ ...valid, otherAmountThreshold: "9999999999999" }).ok,
    ).toBe(false);
    // Request mismatch fails closed.
    expect(
      parseJupiterV2OrderResponse(valid, { inputMint: SOL_MINT, outputMint: USDC_MINT }).ok,
    ).toBe(false);
  });

  it("parses /build raw instructions and rejects hostile build payloads", () => {
    const parsed = parseJupiterV2BuildResponse(readFixture("build-response.json"));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.swapInstruction.programId).toBe(JUPITER_PROGRAM_ID);
    expect(parsed.value.computeBudgetInstructions).toHaveLength(2);
    expect(parsed.value.computeUnitPrice).toBe(50_000n);
    expect(parsed.value.blockhashWithMetadata).toEqual({
      blockhash: TEST_BLOCKHASH,
      lastValidBlockHeight: 345678900,
    });
    expect(parseJupiterV2BuildResponse(readFixture("build-hostile.json")).ok).toBe(false);
    const hostile = fixtureRecord("build-response.json");
    expect(
      parseJupiterV2BuildResponse({ ...hostile, computeBudgetInstructions: [{ bad: true }] }).ok,
    ).toBe(false);
    expect(parseJupiterV2BuildResponse({ ...hostile, swapInstruction: null }).ok).toBe(false);
  });

  it("parses /execute success/failure and rejects malformed responses", () => {
    const success = parseJupiterV2ExecuteResponse(readFixture("execute-success.json"));
    expect(success.ok).toBe(true);
    if (success.ok) {
      expect(success.value.status).toBe("Success");
      expect(success.value.signature).not.toBeNull();
      expect(success.value.totalOutputAmount).toBe(6_660_000_000n);
      expect(success.value.swapEvents).toHaveLength(1);
    }
    const failure = parseJupiterV2ExecuteResponse(readFixture("execute-failure.json"));
    expect(failure.ok).toBe(true);
    if (failure.ok) {
      expect(failure.value.status).toBe("Failed");
      expect(failure.value.error).toBe("Transaction failed to land");
      expect(failure.value.code).toBe(-1000);
      expect(failure.value.signature).toBeNull();
    }
    expect(parseJupiterV2ExecuteResponse(readFixture("execute-malformed.json")).ok).toBe(false);
    expect(parseJupiterV2ExecuteResponse({ status: "Failed", code: -1 }).ok).toBe(false);
  });

  it("parses expireAt ISO timestamps and epoch seconds/milliseconds cleanly", () => {
    expect(parseJupiterV2ExpireAtMs("2099-01-01T00:00:00.000Z")).toBe(Date.UTC(2099, 0, 1));
    expect(parseJupiterV2ExpireAtMs(" 1893456000 ")).toBe(1_893_456_000_000);
    expect(parseJupiterV2ExpireAtMs("1893456000000")).toBe(1_893_456_000_000);
    expect(parseJupiterV2ExpireAtMs("")).toBeNull();
    expect(parseJupiterV2ExpireAtMs("0")).toBeNull();
    expect(parseJupiterV2ExpireAtMs("-1")).toBeNull();
    expect(parseJupiterV2ExpireAtMs("not-a-date")).toBeNull();
  });
});

// ─── Config knobs (disabled by default) ─────────────────────────────────────

describe("Jupiter Swap V2 config knobs", () => {
  beforeEach(() => {
    clearConfigWarnings();
    resetJupiterGateForTest();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("defaults to off with validated base URL and priority-fee cap", async () => {
    const cfg = await loadRuntimeConfig();
    expect(cfg.jupiterSwapV2Mode).toBe("off");
    expect(cfg.jupiterSwapV2BaseUrl).toBe(DEFAULT_JUPITER_V2_BASE_URL);
    expect(cfg.jupiterSwapV2MaxPriorityFeeLamports).toBe(
      DEFAULT_JUPITER_V2_MAX_PRIORITY_FEE_LAMPORTS,
    );
    expect(configDefaultFor("JUPITER_SWAP_V2_MODE")).toBe("off");
    expect(configDefaultFor("JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS")).toBe("500000");
    expect(configDefaultFor("JUPITER_SWAP_V2_BASE_URL")).toBe(DEFAULT_JUPITER_V2_BASE_URL);
  });

  it("accepts shadow mode + cap override and rejects unknown mode / non-HTTPS URL", async () => {
    vi.stubEnv("JUPITER_SWAP_V2_MODE", "shadow");
    vi.stubEnv("JUPITER_SWAP_V2_BASE_URL", "https://swap-v2.example.test/base/");
    vi.stubEnv("JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS", "750000");
    const valid = await loadRuntimeConfig();
    expect(valid.jupiterSwapV2Mode).toBe("shadow");
    expect(valid.jupiterSwapV2BaseUrl).toBe("https://swap-v2.example.test/base");
    expect(valid.jupiterSwapV2MaxPriorityFeeLamports).toBe(750_000);

    clearConfigWarnings();
    vi.stubEnv("JUPITER_SWAP_V2_MODE", "live");
    vi.stubEnv("JUPITER_SWAP_V2_BASE_URL", "http://insecure.example.test");
    const rejected = await loadRuntimeConfig();
    expect(rejected.jupiterSwapV2Mode).toBe("off");
    expect(rejected.jupiterSwapV2BaseUrl).toBe(DEFAULT_JUPITER_V2_BASE_URL);
    expect(configWarnings.some((warning) => warning.name === "JUPITER_SWAP_V2_MODE")).toBe(true);
    expect(configWarnings.some((warning) => warning.name === "JUPITER_SWAP_V2_BASE_URL")).toBe(
      true,
    );
  });
});

// ─── HTTP client + telemetry buckets (single choke point) ───────────────────

function jsonResponse(body: JsonValue, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function requestUrl(input: string | URL | Request): string {
  if (input instanceof URL) return input.toString();
  if (input instanceof Request) return input.url;
  return input;
}

function requestBodyText(init: RequestInit | undefined): string {
  const body = init?.body;
  if (Object.prototype.toString.call(body) !== "[object String]") return "";
  // SAFETY: the String tag check above establishes a string primitive.
  return body as string;
}

describe("Jupiter V2 HTTP client routing + bucket telemetry", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetJupiterGateForTest();
    setJupiterGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetJupiterGateForTest();
  });

  it("routes /order through jupiterFetch with zero referral/platform fee defaults", async () => {
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        requests.push(requestUrl(input));
        return jsonResponse(readFixture("metis-order.json"));
      }),
    );
    const result = await fetchJupiterV2Order({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      taker: WALLET.publicKey.toBase58(),
      slippageBps: 50,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.router).toBe("metis");
    expect(requests).toHaveLength(1);
    const url = new URL(requests[0]!);
    expect(url.origin + url.pathname).toBe("https://api.jup.ag/swap/v2/order");
    expect(url.searchParams.get("inputMint")).toBe(USDC_MINT);
    expect(url.searchParams.get("outputMint")).toBe(SOL_MINT);
    expect(url.searchParams.get("amount")).toBe("1000000000");
    expect(url.searchParams.get("taker")).toBe(WALLET.publicKey.toBase58());
    expect(url.searchParams.get("slippageBps")).toBe("50");
    expect(url.searchParams.has("referralFee")).toBe(false);
    expect(url.searchParams.has("referralAccount")).toBe(false);
    expect(url.searchParams.has("platformFeeBps")).toBe(false);
    expect(getJupiterClientMetrics().buckets["v2-order"].requests).toBe(1);
  });

  it("validates referralFee combinations and explicit referral fee requests", async () => {
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        requests.push(requestUrl(input));
        return jsonResponse(readFixture("metis-order.json"));
      }),
    );
    const missingAccount = await fetchJupiterV2Order({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      referralFee: 50,
    });
    expect(missingAccount.ok).toBe(false);
    if (!missingAccount.ok) expect(missingAccount.error.kind).toBe("invalid_request");
    const tooLow = await fetchJupiterV2Order({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      referralFee: 10,
      referralAccount: Keypair.generate().publicKey.toBase58(),
    });
    expect(tooLow.ok).toBe(false);
    expect(requests).toHaveLength(0);

    const referralAccount = Keypair.generate().publicKey.toBase58();
    const ok = await fetchJupiterV2Order({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      referralAccount,
      referralFee: 50,
      slippageBps: 50,
      taker: WALLET.publicKey.toBase58(),
    });
    expect(ok.ok).toBe(true);
    const url = new URL(requests[0]!);
    expect(url.searchParams.get("referralAccount")).toBe(referralAccount);
    expect(url.searchParams.get("referralFee")).toBe("50");
  });

  it("/build defaults platformFeeBps to 0 (omitted) and requires feeAccount when positive", async () => {
    const requests: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        requests.push(requestUrl(input));
        return jsonResponse(readFixture("build-response.json"));
      }),
    );
    const feeAccount = Keypair.generate().publicKey.toBase58();
    const missingFeeAccount = await fetchJupiterV2Build({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      taker: WALLET.publicKey.toBase58(),
      platformFeeBps: 50,
    });
    expect(missingFeeAccount.ok).toBe(false);
    expect(requests).toHaveLength(0);

    const plain = await fetchJupiterV2Build({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      taker: WALLET.publicKey.toBase58(),
      slippageBps: 50,
    });
    expect(plain.ok).toBe(true);
    const plainUrl = new URL(requests[0]!);
    expect(plainUrl.origin + plainUrl.pathname).toBe("https://api.jup.ag/swap/v2/build");
    expect(plainUrl.searchParams.has("platformFeeBps")).toBe(false);
    expect(plainUrl.searchParams.has("feeAccount")).toBe(false);

    const withFee = await fetchJupiterV2Build({
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      taker: WALLET.publicKey.toBase58(),
      platformFeeBps: 50,
      feeAccount,
    });
    expect(withFee.ok).toBe(true);
    const feeUrl = new URL(requests[1]!);
    expect(feeUrl.searchParams.get("platformFeeBps")).toBe("50");
    expect(feeUrl.searchParams.get("feeAccount")).toBe(feeAccount);
    const metrics = getJupiterClientMetrics();
    expect(metrics.buckets["v2-build"].requests).toBe(2);
    expect(metrics.buckets["v2-order"].requests).toBe(0);
  });

  it("/execute POSTs signedTransaction + requestId and parses success/failure", async () => {
    const captured: Array<{ url: string; method: string; body: string }> = [];
    let responseBody: JsonValue = readFixture<JsonValue>("execute-success.json");
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async (input: string | URL | Request, init?: RequestInit) => {
        captured.push({
          url: requestUrl(input),
          method: init?.method ?? "GET",
          body: requestBodyText(init),
        });
        return jsonResponse(responseBody);
      }),
    );
    const ok = await executeJupiterV2Order({
      signedTransaction: "AQIDBA==",
      requestId: "req-metis-1",
      lastValidBlockHeight: 345678900,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.value.status).toBe("Success");
      expect(ok.value.signature).not.toBeNull();
    }
    expect(captured[0]?.url).toBe("https://api.jup.ag/swap/v2/execute");
    expect(captured[0]?.method).toBe("POST");
    expect(JSON.parse(captured[0]?.body ?? "{}")).toEqual({
      signedTransaction: "AQIDBA==",
      requestId: "req-metis-1",
      lastValidBlockHeight: "345678900",
    });
    responseBody = readFixture("execute-failure.json");
    const failed = await executeJupiterV2Order({
      signedTransaction: "AQIDBA==",
      requestId: "req-metis-1",
    });
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.value.status).toBe("Failed");
      expect(failed.value.error).toBe("Transaction failed to land");
    }
    expect(getJupiterClientMetrics().buckets["v2-execute"].requests).toBe(2);
  });

  it("tracks per-bucket 429s + breaker trips and fail-fasts without refreshing the ban", async () => {
    let fetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        fetchCount += 1;
        const url = requestUrl(input);
        if (url.includes("/swap/v2/order")) {
          return new Response(JSON.stringify({ code: 429 }), { status: 429 });
        }
        return jsonResponse(readFixture("metis-order.json"));
      }),
    );
    const first = await fetchJupiterV2Order(
      {
        inputMint: USDC_MINT,
        outputMint: SOL_MINT,
        amountAtomic: 1_000_000_000n,
        taker: WALLET.publicKey.toBase58(),
      },
      { lane: "advisory" },
    );
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error.kind).toBe("rate_limited");
      expect(first.error.status).toBe(429);
    }
    expect(fetchCount).toBe(1);
    const second = await fetchJupiterV2Order(
      {
        inputMint: USDC_MINT,
        outputMint: SOL_MINT,
        amountAtomic: 1_000_000_000n,
        taker: WALLET.publicKey.toBase58(),
      },
      { lane: "advisory" },
    );
    expect(second.ok).toBe(false);
    expect(fetchCount).toBe(1);
    const metrics = getJupiterClientMetrics();
    expect(metrics.buckets["v2-order"]).toEqual({
      requests: 2,
      rateLimited429s: 2,
      breakerTrips: 1,
    });
    expect(metrics.lanes.advisory.failures).toBe(1);
    expect(metrics.lanes.execution.failures).toBe(0);
    // Execution lane is unaffected by the advisory lane breaker.
    const v1 = await jupiterFetch("https://api.jup.ag/swap/v1/quote");
    expect(v1.status).toBe(200);
    expect(fetchCount).toBe(2);
    expect(getJupiterClientMetrics().buckets.v1.requests).toBe(1);
    // Explicit bucket override tags traffic without changing pacing/breaker semantics.
    await jupiterFetch("https://api.jup.ag/any-endpoint", undefined, "execution", "price");
    expect(getJupiterClientMetrics().buckets.price.requests).toBe(1);
    await jupiterFetch("https://api.jup.ag/any-endpoint", undefined, "execution", {
      endpointBucket: "tokens",
    });
    expect(getJupiterClientMetrics().buckets.tokens.requests).toBe(1);
  });
});

// ─── Local pre-submit invariant verifier ────────────────────────────────────

describe("verifyJupiterV2Transaction invariants", () => {
  it("accepts a clean wallet-paid swap transaction (v0 + legacy) with valid simulation deltas", () => {
    const v0 = buildV0(validSwapInstructions());
    const result = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: v0,
      simulation: validSimulationMetadata(),
    });
    expect(result).toEqual({ ok: true, violations: [] });

    const legacy = new Transaction({
      feePayer: WALLET.publicKey,
      recentBlockhash: TEST_BLOCKHASH,
    });
    legacy.add(...validSwapInstructions());
    const legacyResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: legacy,
      simulation: validSimulationMetadata(),
    });
    expect(legacyResult).toEqual({ ok: true, violations: [] });
    // Raw base64 input is decoded and verified too.
    const encoded = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: base64Tx(v0),
      simulation: validSimulationMetadata(),
    });
    expect(encoded.ok).toBe(true);
  });

  it("rejects unexpected extra signers and fee-payer mismatches", () => {
    const extraSigner = Keypair.generate().publicKey;
    const tx = buildV0([
      ...validSwapInstructions().slice(0, 2),
      swapInstruction([{ pubkey: extraSigner, isSigner: true, isWritable: false }]),
    ]);
    const result = verifyJupiterV2Transaction({ ...baseVerifyInput(), transaction: tx });
    expect(result.ok).toBe(false);
    expect(result.violations.some((violation) => violation.code === "signer_mismatch")).toBe(true);

    const wrongPayer = buildV0(validSwapInstructions(), { payer: Keypair.generate().publicKey });
    const wrongPayerResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: wrongPayer,
    });
    expect(wrongPayerResult.ok).toBe(false);
    expect(
      wrongPayerResult.violations.some((violation) => violation.code === "signer_mismatch"),
    ).toBe(true);
    expect(verifyRemoteSwapTransaction(wrongPayer, WALLET.publicKey).ok).toBe(false);
  });

  it("rejects unknown program IDs and enforces the curated allowlist", () => {
    const unknownProgram = Keypair.generate().publicKey;
    const tx = buildV0([
      ...validSwapInstructions(),
      new TransactionInstruction({
        programId: unknownProgram,
        keys: [],
        data: Buffer.from([1]),
      }),
    ]);
    const result = verifyJupiterV2Transaction({ ...baseVerifyInput(), transaction: tx });
    expect(result.ok).toBe(false);
    expect(result.violations.some((violation) => violation.code === "disallowed_program")).toBe(
      true,
    );
  });

  it("rejects compute-unit price and total priority fee cap breaches", () => {
    const highUnitPrice = buildV0([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
      swapInstruction(),
    ]);
    const unitResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: highUnitPrice,
    });
    expect(unitResult.ok).toBe(false);
    expect(
      unitResult.violations.some((violation) => violation.code === "compute_unit_price_exceeded"),
    ).toBe(true);

    const highTotal = buildV0([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000 }),
      swapInstruction(),
    ]);
    const totalResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: highTotal,
      maxComputeUnitPriceMicroLamports: 2_000_000,
    });
    expect(totalResult.ok).toBe(false);
    expect(
      totalResult.violations.some((violation) => violation.code === "priority_fee_exceeded"),
    ).toBe(true);
  });

  it("enforces V1 transactionConfig fee caps and rejects ComputeBudget instructions", () => {
    const validConfig: TransactionConfig = {
      computeUnitLimit: 200_000,
      heapSize: null,
      loadedAccountsDataSizeLimit: null,
      priorityFee: 5_000,
    };
    const valid = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV1([swapInstruction()], validConfig),
    });
    expect(valid).toEqual({ ok: true, violations: [] });

    const overCap = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV1([swapInstruction()], { ...validConfig, priorityFee: 600_000 }),
    });
    expect(overCap.ok).toBe(false);
    expect(overCap.violations.some((violation) => violation.code === "priority_fee_exceeded")).toBe(
      true,
    );

    const fractionalOverCap = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV1([swapInstruction()], { ...validConfig, priorityFee: 500_000.5 }),
    });
    expect(fractionalOverCap.ok).toBe(false);
    expect(
      fractionalOverCap.violations.some((violation) => violation.code === "compute_budget_invalid"),
    ).toBe(true);

    const hostile = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV1(
        [
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000n }),
          swapInstruction(),
        ],
        { ...validConfig, priorityFee: 0 },
      ),
    });
    expect(hostile.ok).toBe(false);
    expect(
      hostile.violations.some((violation) => violation.code === "compute_budget_invalid"),
    ).toBe(true);
  });

  it("rejects expired quotes and invalid blockhashes", () => {
    const tx = buildV0(validSwapInstructions());
    const expired = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      expireAt: "2026-01-01T00:00:00.000Z",
    });
    expect(expired.ok).toBe(false);
    expect(expired.violations.some((violation) => violation.code === "quote_expired")).toBe(true);

    const invalidExpiry = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      expireAt: "not-a-date",
    });
    expect(invalidExpiry.ok).toBe(false);
    expect(
      invalidExpiry.violations.some((violation) => violation.code === "quote_expiry_invalid"),
    ).toBe(true);

    const badBlockhashTx = VersionedTransaction.deserialize(tx.serialize());
    // SAFETY: buildV0 creates a MessageV0-backed VersionedTransaction; mutating the blockhash probes validation.
    (badBlockhashTx.message as MessageV0).recentBlockhash = "not-a-valid-blockhash";
    const badBlockhash = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: badBlockhashTx,
    });
    expect(badBlockhash.ok).toBe(false);
    expect(
      badBlockhash.violations.some((violation) => violation.code === "blockhash_invalid"),
    ).toBe(true);
  });

  it("rejects unauthorized SPL Approve/ApproveChecked/SetAuthority mutations", () => {
    for (const tag of [4, 6, 13]) {
      const tx = buildV0([
        ...validSwapInstructions(),
        tokenInstruction(TOKEN_PROGRAM_ID, tag, [
          { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
        ]),
      ]);
      const result = verifyJupiterV2Transaction({ ...baseVerifyInput(), transaction: tx });
      expect(result.ok, `tag ${tag}`).toBe(false);
      expect(
        result.violations.some((violation) => violation.code === "unauthorized_authority_mutation"),
      ).toBe(true);
    }
  });

  it("rejects third-party SOL/SPL drain transfers but allows the configured fee account", () => {
    const attacker = Keypair.generate().publicKey;
    const solDrain = buildV0([
      ...validSwapInstructions(),
      SystemProgram.transfer({
        fromPubkey: WALLET.publicKey,
        toPubkey: attacker,
        lamports: 5_000_000,
      }),
    ]);
    const solResult = verifyJupiterV2Transaction({ ...baseVerifyInput(), transaction: solDrain });
    expect(solResult.ok).toBe(false);
    expect(
      solResult.violations.some((violation) => violation.code === "unauthorized_transfer"),
    ).toBe(true);

    const inputMint = new PublicKey(USDC_MINT);
    const sourceAta = getAssociatedTokenAddressSync(inputMint, WALLET.publicKey);
    const attackerAta = getAssociatedTokenAddressSync(inputMint, attacker);
    const splDrain = buildV0([
      ...validSwapInstructions(),
      tokenInstruction(TOKEN_PROGRAM_ID, 12, [
        { pubkey: sourceAta, isSigner: false, isWritable: true },
        { pubkey: inputMint, isSigner: false, isWritable: false },
        { pubkey: attackerAta, isSigner: false, isWritable: true },
        { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
      ]),
    ]);
    const splResult = verifyJupiterV2Transaction({ ...baseVerifyInput(), transaction: splDrain });
    expect(splResult.ok).toBe(false);
    expect(
      splResult.violations.some((violation) => violation.code === "unauthorized_transfer"),
    ).toBe(true);

    // The configured fee account is explicitly allowed for SOL and SPL fees.
    const feeAccount = attackerAta.toBase58();
    const feeTx = buildV0([
      ...validSwapInstructions(),
      SystemProgram.transfer({
        fromPubkey: WALLET.publicKey,
        toPubkey: new PublicKey(feeAccount),
        lamports: 1_000,
      }),
    ]);
    const feeSolResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: feeTx,
      feeAccount,
    });
    expect(feeSolResult.ok).toBe(true);

    const splFeeTx = buildV0([
      ...validSwapInstructions(),
      tokenInstruction(TOKEN_PROGRAM_ID, 12, [
        { pubkey: sourceAta, isSigner: false, isWritable: true },
        { pubkey: inputMint, isSigner: false, isWritable: false },
        { pubkey: attackerAta, isSigner: false, isWritable: true },
        { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
      ]),
    ]);
    const splFeeResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: splFeeTx,
      feeAccount,
    });
    expect(splFeeResult.ok).toBe(true);
  });

  it("enforces output recipient wallet/ATA and simulated input-spend cap", () => {
    const outputMint = Keypair.generate().publicKey;
    const sourceAta = getAssociatedTokenAddressSync(outputMint, WALLET.publicKey);
    const wrongWalletAta = getAssociatedTokenAddressSync(
      new PublicKey(USDC_MINT),
      WALLET.publicKey,
    );
    const wrongRecipientTx = buildV0([
      ...validSwapInstructions(),
      tokenInstruction(TOKEN_PROGRAM_ID, 12, [
        { pubkey: sourceAta, isSigner: false, isWritable: true },
        { pubkey: outputMint, isSigner: false, isWritable: false },
        { pubkey: wrongWalletAta, isSigner: false, isWritable: true },
        { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
      ]),
    ]);
    const wrongRecipient = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      outputMint: outputMint.toBase58(),
      transaction: wrongRecipientTx,
    });
    expect(wrongRecipient.ok).toBe(false);
    expect(
      wrongRecipient.violations.some((violation) => violation.code === "recipient_mismatch"),
    ).toBe(true);
    const correctTx = buildV0([
      ...validSwapInstructions(),
      tokenInstruction(TOKEN_PROGRAM_ID, 12, [
        { pubkey: sourceAta, isSigner: false, isWritable: true },
        { pubkey: outputMint, isSigner: false, isWritable: false },
        { pubkey: sourceAta, isSigner: false, isWritable: true },
        { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
      ]),
    ]);
    const correct = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      outputMint: outputMint.toBase58(),
      transaction: correctTx,
    });
    expect(correct.ok).toBe(true);

    const tokenOutputMint = Keypair.generate().publicKey.toBase58();
    const baseSimulation = validSimulationMetadata(USDC_MINT, tokenOutputMint);
    const overspentSimulation = {
      ...baseSimulation,
      preTokenBalances: [
        {
          accountIndex: 1,
          mint: USDC_MINT,
          owner: WALLET.publicKey.toBase58(),
          uiTokenAmount: { amount: "2000000000" },
        },
        ...(baseSimulation.preTokenBalances ?? []).slice(1),
      ],
      postTokenBalances: [
        {
          accountIndex: 1,
          mint: USDC_MINT,
          owner: WALLET.publicKey.toBase58(),
          uiTokenAmount: { amount: "500000000" },
        },
        ...(baseSimulation.postTokenBalances ?? []).slice(1),
      ],
    };
    const overspent = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      outputMint: tokenOutputMint,
      transaction: buildV0(validSwapInstructions()),
      simulation: overspentSimulation,
    });
    expect(overspent.ok).toBe(false);
    expect(
      overspent.violations.some(
        (violation) =>
          violation.code === "simulation_delta_mismatch" &&
          violation.message.toLowerCase().includes("input"),
      ),
    ).toBe(true);
  });

  it("rejects simulated min-out shortfalls and SOL outflow beyond rent + priority-fee cap", () => {
    const tx = buildV0(validSwapInstructions());
    const underOut = validSimulationMetadata();
    const shortSimulation = {
      ...underOut,
      postBalances: [10_000_000_000 + 100_000 - 5_000],
    };
    const shortResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      minimumOutAmountAtomic: 6_600_000_000n,
      simulation: shortSimulation,
    });
    expect(shortResult.ok).toBe(false);
    expect(
      shortResult.violations.some((violation) => violation.code === "simulation_delta_mismatch"),
    ).toBe(true);

    const otherMint = Keypair.generate().publicKey.toBase58();
    const tokenSimulation = validSimulationMetadata(USDC_MINT, otherMint);
    const drainedSimulation = {
      ...tokenSimulation,
      preBalances: [10_000_000_000],
      postBalances: [10_000_000_000 - 1_000_000],
    };
    const drainResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      outputMint: otherMint,
      maxPriorityFeeLamports: 1_000,
      maxRentLamports: 0,
      simulation: drainedSimulation,
    });
    expect(drainResult.ok).toBe(false);
    expect(
      drainResult.violations.some(
        (violation) =>
          violation.code === "simulation_delta_mismatch" &&
          violation.message.includes("rent + priority fee cap"),
      ),
    ).toBe(true);
  });

  it("resolves ALT-loaded accounts when lookup tables are supplied and fails closed otherwise", () => {
    const lookupAccount = Keypair.generate().publicKey;
    const tableKey = Keypair.generate().publicKey;
    const table = new AddressLookupTableAccount({
      key: tableKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 100,
        lastExtendedSlotStartIndex: 0,
        addresses: [lookupAccount],
      },
    });
    const tx = buildV0(
      [
        ...validSwapInstructions().slice(0, 2),
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [{ pubkey: lookupAccount, isSigner: false, isWritable: true }],
          data: Buffer.from([1]),
        }),
      ],
      { lookups: [table] },
    );
    const resolved = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      addressLookupTables: new Map([[tableKey.toBase58(), [lookupAccount.toBase58()]]]),
    });
    expect(resolved.ok).toBe(true);

    const unresolved = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
    });
    expect(unresolved.ok).toBe(false);
    expect(
      unresolved.violations.some((violation) => violation.code === "unresolved_lookup_account"),
    ).toBe(true);
    expect(
      verifyJupiterV2Transaction({
        ...baseVerifyInput(),
        transaction: tx,
        strictLookupResolution: false,
      }).ok,
    ).toBe(true);
  });

  it("resolves ALT-loaded SPL destinations in the shared v1 verifier", () => {
    const destination = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), WALLET.publicKey);
    const source = getAssociatedTokenAddressSync(new PublicKey(USDC_MINT), WALLET.publicKey);
    const tableKey = Keypair.generate().publicKey;
    const table = new AddressLookupTableAccount({
      key: tableKey,
      state: {
        deactivationSlot: BigInt("18446744073709551615"),
        lastExtendedSlot: 100,
        lastExtendedSlotStartIndex: 0,
        addresses: [destination],
      },
    });
    const data = Buffer.alloc(9);
    data[0] = 3;
    data.writeBigUInt64LE(1_000n, 1);
    const transfer = new TransactionInstruction({
      programId: TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
      ],
      data,
    });
    const tx = buildV0([...validSwapInstructions().slice(0, 2), transfer], {
      lookups: [table],
    });
    expect(tx.message.addressTableLookups).not.toHaveLength(0);
    const tables = new Map([[tableKey.toBase58(), [destination.toBase58()]]]);
    const options = { inputMint: USDC_MINT, outputMint: SOL_MINT };
    expect(verifyRemoteSwapTransaction(tx, WALLET.publicKey, options).ok).toBe(false);
    expect(
      verifyRemoteSwapTransaction(tx, WALLET.publicKey, {
        ...options,
        addressLookupTables: tables,
      }),
    ).toEqual({ ok: true, kind: "versioned", reasons: [] });
    expect(
      verifyJupiterV2Transaction({
        ...baseVerifyInput(),
        transaction: tx,
        addressLookupTables: tables,
      }),
    ).toEqual({ ok: true, violations: [] });
  });

  it("enforces JupiterZ RFQ last-look immutability (no mutation, signing OK)", () => {
    const original = buildV0(validSwapInstructions());
    const originalBase64 = base64Tx(original);
    expect(() => assertRfqTransactionUnmodified(originalBase64, original)).not.toThrow();

    const signed = VersionedTransaction.deserialize(Buffer.from(originalBase64, "base64"));
    signed.sign([WALLET]);
    expect(() => assertRfqTransactionUnmodified(originalBase64, signed)).not.toThrow();
    expect(() => assertRfqTransactionUnmodified(originalBase64, base64Tx(signed))).not.toThrow();

    const mutated = buildV0([
      ...validSwapInstructions(),
      new TransactionInstruction({
        programId: new PublicKey(JUPITER_PROGRAM_ID),
        keys: [],
        data: Buffer.from([9]),
      }),
    ]);
    expect(() => assertRfqTransactionUnmodified(originalBase64, mutated)).toThrow(
      JupiterV2VerificationError,
    );
    try {
      assertRfqTransactionUnmodified(originalBase64, mutated);
    } catch (error) {
      expect(error).toBeInstanceOf(JupiterV2VerificationError);
      if (error instanceof JupiterV2VerificationError) {
        expect(error.violations.map((violation) => violation.code)).toContain(
          "rfq_transaction_modified",
        );
      }
    }
    const verifyResult = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: mutated,
      router: "jupiterz",
      originalOrderTransactionBase64: originalBase64,
    });
    expect(verifyResult.ok).toBe(false);
    expect(
      verifyResult.violations.some((violation) => violation.code === "rfq_transaction_modified"),
    ).toBe(true);
  });

  it("verifies supplied inner instructions even without simulation balance metadata", () => {
    const inputMint = new PublicKey(USDC_MINT);
    const sourceAta = getAssociatedTokenAddressSync(inputMint, WALLET.publicKey);
    const attacker = Keypair.generate().publicKey;
    const attackerAta = getAssociatedTokenAddressSync(inputMint, attacker);
    const drain = [
      {
        index: 0,
        instructions: [
          {
            programId: TOKEN_PROGRAM_ID.toBase58(),
            accounts: [sourceAta, inputMint, attackerAta, WALLET.publicKey].map((key) =>
              key.toBase58(),
            ),
            parsed: {
              type: "transferChecked",
              info: {
                source: sourceAta.toBase58(),
                mint: inputMint.toBase58(),
                destination: attackerAta.toBase58(),
                authority: WALLET.publicKey.toBase58(),
                tokenAmount: { amount: "2000000000", decimals: 6 },
              },
            },
          },
        ],
      },
    ];
    const result = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV0(validSwapInstructions()),
      innerInstructions: drain,
    });
    expect(result.ok).toBe(false);
    expect(
      result.violations.some((violation) => violation.code === "simulation_delta_mismatch"),
    ).toBe(true);
  });
});

// ─── Net expected output + route comparison ─────────────────────────────────

describe("net expected swap output + v2 vs v1 route comparison", () => {
  const parsedMetis = (): JupiterV2OrderQuote => {
    const parsed = parseJupiterV2OrderResponse(readFixture("metis-order.json"));
    if (!parsed.ok) throw new Error("fixture failed");
    return parsed.value;
  };

  it("computes net output after platform fee, priority fee and landing probability", () => {
    const quote = parsedMetis();
    const net = computeNetExpectedSwapOutput(quote);
    expect(net).toBe(6_666_661_667n); // 6_666_666_667 − 5_000 priority fee (SOL output lamports)
    const breakdown = computeJupiterV2NetOutputBreakdown(quote);
    expect(breakdown.platformFeeOutAtomic).toBe(0n);
    expect(breakdown.priorityFeeOutAtomic).toBe(5_000n);
    expect(breakdown.priorityFeeConverted).toBe(true);
    expect(net).toBeLessThanOrEqual(quote.outAmount);

    const feeQuote = { ...quote, feeBps: 100, prioritizationFeeLamports: 0 };
    const feeBreakdown = computeJupiterV2NetOutputBreakdown(feeQuote);
    expect(feeBreakdown.platformFeeOutAtomic).toBe((quote.outAmount * 100n) / 10_000n);
    expect(feeBreakdown.netOutAtomic).toBe(quote.outAmount - feeBreakdown.platformFeeOutAtomic);

    const withProbability = computeNetExpectedSwapOutput(quote, { landingProbability: 0.5 });
    expect(withProbability).toBeGreaterThanOrEqual(0n);
    expect(withProbability).toBeLessThan(net);

    const tokenQuote = {
      outAmount: 1_000_000n,
      outputMint: Keypair.generate().publicKey.toBase58(),
      prioritizationFeeLamports: 1_000,
    };
    expect(computeJupiterV2NetOutputBreakdown(tokenQuote).priorityFeeConverted).toBe(false);
    const converted = computeJupiterV2NetOutputBreakdown(tokenQuote, {
      outputAtomicPerLamport: 2,
    });
    expect(converted.priorityFeeConverted).toBe(true);
    expect(converted.priorityFeeOutAtomic).toBe(2_000n);
    expect(converted.netOutAtomic).toBe(998_000n);
  });

  it("decides v2 vs v1 vs fallback-v1 deterministically", () => {
    const v2 = parsedMetis();
    const options = {
      nowMs: NOW_MS,
      verification: { ok: true, violations: [] },
      maxPriorityFeeLamports: 500_000,
      maxSlippageBps: 50,
      maxPriceImpactBps: 100,
    };
    const v2Wins = compareV2AgainstV1Route(v2, v1Quote(6_600_000_000n), options);
    expect(v2Wins.decision).toBe("v2");
    expect(v2Wins.fallbackReason).toBeNull();
    expect(v2Wins.v2NetOutAtomic).toBe(6_666_661_667n);
    expect(v2Wins.v1NetOutAtomic).toBe(6_600_000_000n);
    expect(v2Wins.deltaBps).toBeGreaterThan(0);
    expect(compareV2AgainstV1Route(v2, v1Quote(6_600_000_000n), options)).toEqual(v2Wins);

    const v1Wins = compareV2AgainstV1Route(v2, v1Quote(6_700_000_000n), options);
    expect(v1Wins.decision).toBe("fallback-v1");
    expect(v1Wins.fallbackReason).toBe("lower_net_output");
    expect(v1Wins.deltaBps).toBeLessThan(0);

    const belowMin = compareV2AgainstV1Route(v2, v1Quote(6_660_000_000n), {
      ...options,
      minImprovementBps: 100,
    });
    expect(belowMin.decision).toBe("fallback-v1");
    expect(belowMin.fallbackReason).toBe("improvement_below_min");

    // V1 is selected normally when V2 is disabled/unavailable (not a fallback failure).
    expect(
      compareV2AgainstV1Route(v2, v1Quote(6_600_000_000n), { ...options, mode: "off" }),
    ).toMatchObject({ decision: "v1", fallbackReason: "v2_disabled" });
    expect(compareV2AgainstV1Route(null, v1Quote(6_600_000_000n), options)).toMatchObject({
      decision: "v1",
      fallbackReason: "v2_unavailable",
    });
    // Raw /order JSON shape is normalized fail-closed by the comparator.
    const rawWins = compareV2AgainstV1Route(
      fixtureRecord("metis-order.json"),
      v1Quote(6_600_000_000n),
      options,
    );
    expect(rawWins.decision).toBe("v2");
    expect(rawWins.v2NetOutAtomic).toBe(6_666_661_667n);

    const feeBearingV2 = { ...v2, feeBps: 100 };
    const feeBearingCompare = compareV2AgainstV1Route(
      feeBearingV2,
      v1Quote(6_600_000_000n),
      options,
    );
    expect(feeBearingCompare.v1NetOutAtomic).toBe(6_534_000_000n);

    const rawWithoutFee = fixtureRecord("metis-order.json");
    delete rawWithoutFee.feeBps;
    const feeUnknown = compareV2AgainstV1Route(rawWithoutFee, v1Quote(6_600_000_000n), options);
    expect(feeUnknown.decision).toBe("fallback-v1");
    expect(feeUnknown.fallbackReason).toBe("fee_unknown");

    const unverified = compareV2AgainstV1Route(v2, v1Quote(6_600_000_000n), {
      ...options,
      verification: { ok: false, violations: [{ code: "disallowed_program" }] },
    });
    expect(unverified.decision).toBe("fallback-v1");
    expect(unverified.fallbackReason).toBe("disallowed_program");
    expect(unverified.invariantViolations).toEqual(["disallowed_program"]);

    expect(
      compareV2AgainstV1Route(v2, v1Quote(6_600_000_000n), {
        ...options,
        verification: null,
      }),
    ).toMatchObject({ decision: "fallback-v1", fallbackReason: "unverified" });

    expect(
      compareV2AgainstV1Route(
        { ...v2, expireAt: "2020-01-01T00:00:00.000Z" },
        v1Quote(6_600_000_000n),
        options,
      ),
    ).toMatchObject({ decision: "fallback-v1", fallbackReason: "expired" });

    expect(
      compareV2AgainstV1Route(
        { ...v2, prioritizationFeeLamports: 900_000 },
        v1Quote(6_600_000_000n),
        options,
      ),
    ).toMatchObject({ decision: "fallback-v1", fallbackReason: "priority_fee_cap" });

    expect(
      compareV2AgainstV1Route({ ...v2, slippageBps: 100 }, v1Quote(6_600_000_000n), options),
    ).toMatchObject({ decision: "fallback-v1", fallbackReason: "slippage_cap" });

    expect(
      compareV2AgainstV1Route({ ...v2, priceImpactBps: 500 }, v1Quote(6_600_000_000n), options),
    ).toMatchObject({ decision: "fallback-v1", fallbackReason: "price_impact_cap" });

    expect(
      compareV2AgainstV1Route({ ...v2, priceImpactBps: null }, v1Quote(6_600_000_000n), options),
    ).toMatchObject({ decision: "fallback-v1", fallbackReason: "price_impact_unknown" });

    const otherOutputMint = Keypair.generate().publicKey.toBase58();
    const unpriceable = compareV2AgainstV1Route(
      { ...v2, outputMint: otherOutputMint, prioritizationFeeLamports: 5_000 },
      { outAmountAtomic: 6_600_000_000n },
      options,
    );
    expect(unpriceable.decision).toBe("fallback-v1");
    expect(unpriceable.fallbackReason).toBe("priority_fee_unpriceable");
    const priceable = compareV2AgainstV1Route(
      { ...v2, outputMint: otherOutputMint, prioritizationFeeLamports: 5_000 },
      { outAmountAtomic: 6_600_000_000n },
      { ...options, outputAtomicPerLamport: 1 },
    );
    expect(priceable.decision).toBe("v2");
  });
});

// ─── Shadow A/B helper (observational, fail-open on transport) ──────────────

describe("runJupiterV2ShadowComparison", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetJupiterGateForTest();
    setJupiterGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetJupiterGateForTest();
  });

  const shadowInput = (
    overrides: Partial<JupiterV2ShadowComparisonInput> = {},
  ): JupiterV2ShadowComparisonInput => ({
    v1Quote: v1Quote(6_600_000_000n),
    request: {
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      amountAtomic: 1_000_000_000n,
      slippageBps: 50,
      taker: WALLET.publicKey.toBase58(),
    },
    wallet: WALLET.publicKey,
    nowMs: NOW_MS,
    maxPriorityFeeLamports: 500_000,
    maxSlippageBps: 50,
    maxPriceImpactBps: 100,
    ...overrides,
  });

  it("delivers evidence to the injected recorder and stays fail-open when the recorder throws", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async () => jsonResponse(readFixture("metis-order.json"))),
    );
    const recorded: JupiterV2ShadowEvidenceEntry[] = [];
    const metrics = await runJupiterV2ShadowComparison(
      shadowInput({
        recorder: (entry) => {
          recorded.push(entry);
        },
      }),
    );
    expect(metrics.decision).toBe("v2");
    expect(metrics.verified).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      at: NOW_MS,
      router: "metis",
      decision: "v2",
      v2NetOutAtomic: "6666661667",
      v1NetOutAtomic: "6600000000",
      priorityFeeLamports: 5_000,
      invariantOk: true,
      verified: true,
      violationCodes: [],
      fallbackReason: null,
    });
    expect(recorded[0]?.deltaBps).toBeGreaterThan(0);
    expect(recorded[0]?.latencyMs).toBeGreaterThanOrEqual(0);

    let recorderCalls = 0;
    const stillWins = await runJupiterV2ShadowComparison(
      shadowInput({
        recorder: () => {
          recorderCalls += 1;
          throw new Error("recorder exploded");
        },
      }),
    );
    expect(recorderCalls).toBe(1);
    expect(stillWins.decision).toBe("v2");
    expect(stillWins.invariantOk).toBe(true);

    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async () => {
        throw new Error("socket hang up");
      }),
    );
    const fallbackRecorded: JupiterV2ShadowEvidenceEntry[] = [];
    const fallback = await runJupiterV2ShadowComparison(
      shadowInput({
        recorder: (entry) => {
          fallbackRecorded.push(entry);
        },
      }),
    );
    expect(fallback.decision).toBe("fallback-v1");
    expect(fallback.verified).toBe(false);
    expect(fallbackRecorded[0]).toMatchObject({
      at: NOW_MS,
      router: null,
      decision: "fallback-v1",
      v2NetOutAtomic: "0",
      v1NetOutAtomic: "6600000000",
      invariantOk: false,
      verified: false,
      fallbackReason: "v2_transport_error",
    });
  });

  it("logs structured metrics when v2 wins, v1 wins, and invariant failure", async () => {
    let payload: JsonValue = readFixture<JsonValue>("metis-order.json");
    vi.spyOn(globalThis, "fetch").mockImplementation(asFetch(async () => jsonResponse(payload)));

    const v2Wins = await runJupiterV2ShadowComparison(shadowInput());
    expect(v2Wins).toMatchObject({
      router: "metis",
      decision: "v2",
      v2NetOutAtomic: 6_666_661_667n,
      v1NetOutAtomic: 6_600_000_000n,
      priorityFeeLamports: 5_000,
      invariantOk: true,
      invariantViolations: [],
      fallbackReason: null,
    });
    expect(v2Wins.deltaBps).toBeGreaterThan(0);
    expect(v2Wins.latencyMs).toBeGreaterThanOrEqual(0);
    expect(getJupiterClientMetrics().buckets["v2-order"].requests).toBe(1);

    const fixture = fixtureRecord("metis-order.json");
    payload = {
      ...fixture,
      outAmount: "6500000000",
      otherAmountThreshold: "6400000000",
    };
    const v1Wins = await runJupiterV2ShadowComparison(shadowInput());
    expect(v1Wins.decision).toBe("fallback-v1");
    expect(v1Wins.fallbackReason).toBe("lower_net_output");
    expect(v1Wins.invariantOk).toBe(true);
    expect(v1Wins.deltaBps).toBeLessThan(0);

    const badTx = buildV0([
      ...validSwapInstructions(),
      new TransactionInstruction({
        programId: Keypair.generate().publicKey,
        keys: [],
        data: Buffer.from([1]),
      }),
    ]);
    payload = { ...fixture, transaction: base64Tx(badTx) };
    const invariantFailure = await runJupiterV2ShadowComparison(shadowInput());
    expect(invariantFailure.decision).toBe("fallback-v1");
    expect(invariantFailure.invariantOk).toBe(false);
    expect(invariantFailure.invariantViolations).toContain("disallowed_program");
    expect(invariantFailure.topViolationCodes).toEqual(["disallowed_program"]);
    expect(invariantFailure.fallbackReason).toBe("disallowed_program");
    expect(invariantFailure.router).toBe("metis");

    const lookupAccount = Keypair.generate().publicKey;
    const tableKey = Keypair.generate().publicKey;
    const altTx = buildV0(
      [
        ...validSwapInstructions().slice(0, 2),
        new TransactionInstruction({
          programId: new PublicKey(JUPITER_PROGRAM_ID),
          keys: [{ pubkey: lookupAccount, isSigner: false, isWritable: true }],
          data: Buffer.from([1]),
        }),
      ],
      {
        lookups: [
          new AddressLookupTableAccount({
            key: tableKey,
            state: {
              deactivationSlot: BigInt("18446744073709551615"),
              lastExtendedSlot: 100,
              lastExtendedSlotStartIndex: 0,
              addresses: [lookupAccount],
            },
          }),
        ],
      },
    );
    payload = { ...fixture, transaction: base64Tx(altTx) };
    const altFailure = await runJupiterV2ShadowComparison(shadowInput());
    expect(altFailure.invariantOk).toBe(false);
    expect(altFailure.invariantViolations).toContain("unresolved_lookup_account");
    expect(altFailure.topViolationCodes[0]).toBe("unresolved_lookup_account");
    expect(altFailure.fallbackReason).toBe("unresolved_lookup_account");
  });

  it("handles 429 without refreshing the ban loop and keeps the v1 path unaffected", async () => {
    let fetchCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async (input: string | URL | Request) => {
        fetchCount += 1;
        if (requestUrl(input).includes("/swap/v2/order")) {
          return new Response(JSON.stringify({ code: 429 }), { status: 429 });
        }
        return jsonResponse(readFixture("metis-order.json"));
      }),
    );
    const first = await runJupiterV2ShadowComparison(shadowInput());
    expect(first.decision).toBe("fallback-v1");
    expect(first.fallbackReason).toBe("v2_rate_limited");
    expect(first.v1NetOutAtomic).toBe(6_600_000_000n);
    expect(fetchCount).toBe(1);
    const second = await runJupiterV2ShadowComparison(shadowInput());
    expect(second.decision).toBe("fallback-v1");
    expect(second.fallbackReason).toBe("v2_rate_limited");
    expect(fetchCount).toBe(1); // fail-fast synthetic 429 — no network hit
    const metrics = getJupiterClientMetrics();
    expect(metrics.buckets["v2-order"]).toEqual({
      requests: 2,
      rateLimited429s: 2,
      breakerTrips: 1,
    });
    expect(metrics.lanes.advisory.failures).toBe(1);
    // The real v1 quote path on the execution lane still works.
    const v1 = await jupiterFetch("https://api.jup.ag/swap/v1/quote?inputMint=a&outputMint=b");
    expect(v1.status).toBe(200);
    expect(fetchCount).toBe(2);
  });

  it("swallows transport errors and malformed responses as fallback-v1", async () => {
    let mode: "throw" | "malformed" = "throw";
    vi.spyOn(globalThis, "fetch").mockImplementation(
      asFetch(async () => {
        if (mode === "throw") throw new Error("socket hang up");
        return jsonResponse({ unexpected: true });
      }),
    );
    const transport = await runJupiterV2ShadowComparison(shadowInput());
    expect(transport).toMatchObject({
      decision: "fallback-v1",
      fallbackReason: "v2_transport_error",
      invariantOk: false,
      router: null,
      v1NetOutAtomic: 6_600_000_000n,
    });
    mode = "malformed";
    const malformed = await runJupiterV2ShadowComparison(shadowInput());
    expect(malformed.decision).toBe("fallback-v1");
    expect(malformed.fallbackReason).toBe("v2_malformed_response");

    const disabled = await runJupiterV2ShadowComparison(shadowInput({ mode: "off" }));
    expect(disabled.decision).toBe("fallback-v1");
    expect(disabled.fallbackReason).toBe("disabled");
  });
});

// ─── Security review regressions ────────────────────────────────────────────

describe("Jupiter V2 security and correctness regressions", () => {
  it("resolves multi-ALT accounts in writable-all-then-readonly-all order and catches a drain via the second ALT", () => {
    const inputMint = new PublicKey(USDC_MINT);
    const walletUsdcAta = getAssociatedTokenAddressSync(inputMint, WALLET.publicKey);
    const firstWritable = Keypair.generate().publicKey;
    const attacker = Keypair.generate().publicKey;
    const table1Key = Keypair.generate().publicKey;
    const table2Key = Keypair.generate().publicKey;
    const makeTable = (key: PublicKey, addresses: PublicKey[]) =>
      new AddressLookupTableAccount({
        key,
        state: {
          deactivationSlot: BigInt("18446744073709551615"),
          lastExtendedSlot: 100,
          lastExtendedSlotStartIndex: 0,
          addresses,
        },
      });
    const table1 = makeTable(table1Key, [walletUsdcAta, firstWritable]);
    const table2 = makeTable(table2Key, [attacker]);
    const tx = buildV0(
      [
        ...validSwapInstructions().slice(0, 2),
        swapInstruction([
          { pubkey: firstWritable, isWritable: true },
          { pubkey: walletUsdcAta, isWritable: false },
        ]),
        SystemProgram.transfer({
          fromPubkey: WALLET.publicKey,
          toPubkey: attacker,
          lamports: 5_000_000,
        }),
      ],
      { lookups: [table1, table2] },
    );
    const result = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      addressLookupTables: new Map([
        [table1Key.toBase58(), [walletUsdcAta.toBase58(), firstWritable.toBase58()]],
        [table2Key.toBase58(), [attacker.toBase58()]],
      ]),
    });
    expect(result.ok).toBe(false);
    expect(
      result.violations.some(
        (violation) =>
          violation.code === "unauthorized_transfer" &&
          violation.message.includes(attacker.toBase58()),
      ),
    ).toBe(true);
  });

  it("rejects CloseAccount to a third party and allows closing back to the wallet", () => {
    const wsolAta = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), WALLET.publicKey);
    const attacker = Keypair.generate().publicKey;
    const closeInstruction = (destination: PublicKey) =>
      new TransactionInstruction({
        programId: TOKEN_PROGRAM_ID,
        keys: [
          { pubkey: wsolAta, isSigner: false, isWritable: true },
          { pubkey: destination, isSigner: false, isWritable: true },
          { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.from([9]),
      });
    const rejected = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV0([...validSwapInstructions(), closeInstruction(attacker)]),
    });
    expect(rejected.ok).toBe(false);
    expect(
      rejected.violations.some((violation) => violation.code === "unauthorized_transfer"),
    ).toBe(true);

    const allowed = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: buildV0([...validSwapInstructions(), closeInstruction(WALLET.publicKey)]),
    });
    expect(allowed).toEqual({ ok: true, violations: [] });
  });

  it("rejects Burn, BurnChecked, TransferCheckedWithFee, non-wallet WithdrawExcessLamports and unknown token ops", () => {
    const inputMint = new PublicKey(USDC_MINT);
    const sourceAta = getAssociatedTokenAddressSync(inputMint, WALLET.publicKey);
    const attacker = Keypair.generate().publicKey;
    const attackerAta = getAssociatedTokenAddressSync(inputMint, attacker);
    const keys = [
      { pubkey: sourceAta, isSigner: false, isWritable: true },
      { pubkey: inputMint, isSigner: false, isWritable: false },
      { pubkey: attackerAta, isSigner: false, isWritable: true },
      { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
    ];
    const cases: ReadonlyArray<{
      readonly programId: PublicKey;
      readonly data: Buffer;
      readonly keys: TransactionInstruction["keys"];
      readonly label: string;
      readonly expectedCode?: string;
    }> = [
      {
        programId: TOKEN_PROGRAM_ID,
        data: Buffer.from([8, 1, 0, 0, 0, 0, 0, 0, 0]),
        keys,
        label: "burn",
      },
      {
        programId: TOKEN_PROGRAM_ID,
        data: Buffer.from([15, 1, 0, 0, 0, 0, 0, 0, 0, 6]),
        keys,
        label: "burnChecked",
      },
      {
        programId: TOKEN_2022_PROGRAM_ID,
        data: Buffer.from([26, 0, 1, 0, 0, 0, 0, 0, 0, 0, 6]),
        keys,
        label: "transferCheckedWithFee",
      },
      {
        programId: TOKEN_2022_PROGRAM_ID,
        data: Buffer.from([38]),
        keys: [
          { pubkey: sourceAta, isSigner: false, isWritable: true },
          { pubkey: attacker, isSigner: false, isWritable: true },
          { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
        ],
        label: "withdrawExcessLamportsToThirdParty",
      },
      {
        programId: TOKEN_PROGRAM_ID,
        data: Buffer.from([99]),
        keys: [
          { pubkey: sourceAta, isSigner: false, isWritable: true },
          { pubkey: WALLET.publicKey, isSigner: true, isWritable: false },
        ],
        label: "unknownWalletAuthorizedOp",
      },
    ];
    for (const testCase of cases) {
      const result = verifyJupiterV2Transaction({
        ...baseVerifyInput(),
        transaction: buildV0([
          ...validSwapInstructions(),
          new TransactionInstruction({
            programId: testCase.programId,
            keys: testCase.keys,
            data: testCase.data,
          }),
        ]),
      });
      expect(result.ok, testCase.label).toBe(false);
      expect(
        result.violations.some(
          (violation) => violation.code === (testCase.expectedCode ?? "unauthorized_transfer"),
        ),
        testCase.label,
      ).toBe(true);
    }

    // Legitimate setup ops only: SyncNative on the wallet wSOL ATA and
    // InitializeAccount{,2,3} for the wallet's own ATA of the input mint.
    const wsolAta = getAssociatedTokenAddressSync(new PublicKey(SOL_MINT), WALLET.publicKey);
    const safeOps: ReadonlyArray<readonly [string, TransactionInstruction]> = [
      ["syncNative", createSyncNativeInstruction(wsolAta)],
      [
        "initializeAccount",
        createInitializeAccountInstruction(sourceAta, inputMint, WALLET.publicKey),
      ],
      [
        "initializeAccount2",
        createInitializeAccount2Instruction(sourceAta, inputMint, WALLET.publicKey),
      ],
      [
        "initializeAccount3",
        createInitializeAccount3Instruction(sourceAta, inputMint, WALLET.publicKey),
      ],
    ];
    for (const [label, instruction] of safeOps) {
      const result = verifyJupiterV2Transaction({
        ...baseVerifyInput(),
        transaction: buildV0([...validSwapInstructions(), instruction]),
      });
      expect(result, label).toEqual({ ok: true, violations: [] });
    }
  });

  it("fails closed on empty or partial simulation metadata when requireSimulation is true", () => {
    const tx = buildV0(validSwapInstructions());
    const valid = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      simulation: validSimulationMetadata(),
      requireSimulation: true,
    });
    expect(valid).toEqual({ ok: true, violations: [] });

    const incompleteCases: ReadonlyArray<readonly [string, unknown]> = [
      ["missing", undefined],
      ["null", null],
      ["empty object", {}],
      [
        "missing token arrays",
        {
          preBalances: [10_000_000_000],
          postBalances: [10_000_000_000 + 6_660_000_000 - 5_000],
          fee: 5_000,
        },
      ],
      [
        "missing native balances",
        {
          fee: 5_000,
          preTokenBalances: [
            {
              accountIndex: 1,
              mint: USDC_MINT,
              owner: WALLET.publicKey.toBase58(),
              uiTokenAmount: { amount: "1000000000" },
            },
          ],
          postTokenBalances: [
            {
              accountIndex: 1,
              mint: USDC_MINT,
              owner: WALLET.publicKey.toBase58(),
              uiTokenAmount: { amount: "0" },
            },
          ],
        },
      ],
      [
        "all arrays empty",
        { preBalances: [], postBalances: [], preTokenBalances: [], postTokenBalances: [] },
      ],
      [
        "token arrays without wallet entries",
        { ...validSimulationMetadata(), preTokenBalances: [], postTokenBalances: [] },
      ],
      ["partial token arrays", { ...validSimulationMetadata(), postTokenBalances: null }],
    ];
    for (const [label, simulation] of incompleteCases) {
      const result = verifyJupiterV2Transaction({
        ...baseVerifyInput(),
        transaction: tx,
        // SAFETY: test table holds intentional malformed simulation payload shapes.
        simulation: simulation as never,
        requireSimulation: true,
      });
      expect(result.ok, label).toBe(false);
      expect(
        result.violations.some((violation) => violation.code === "simulation_delta_mismatch"),
        label,
      ).toBe(true);
    }

    const direct = verifySimulatedSwapDeltas({
      walletAddress: WALLET.publicKey.toBase58(),
      inputMint: USDC_MINT,
      outputMint: SOL_MINT,
      expectedInputAtomic: 1_000_000_000n,
      minimumOutAmountAtomic: 6_600_000_000n,
      metadata: {},
      requireComplete: true,
    });
    expect(direct.ok).toBe(false);
    expect(direct.reasons.length).toBeGreaterThan(0);
  });

  it("requires originalOrderTransactionBase64 for JupiterZ RFQ verification", () => {
    const tx = buildV0(validSwapInstructions());
    const missing = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      router: "jupiterz",
    });
    expect(missing.ok).toBe(false);
    expect(
      missing.violations.some((violation) => violation.code === "rfq_transaction_modified"),
    ).toBe(true);

    const present = verifyJupiterV2Transaction({
      ...baseVerifyInput(),
      transaction: tx,
      router: "jupiterz",
      originalOrderTransactionBase64: base64Tx(tx),
    });
    expect(present).toEqual({ ok: true, violations: [] });
  });

  it("emits structured invalid_options violations for empty or whitespace mints", () => {
    const tx = buildV0(validSwapInstructions());
    for (const [field, override] of [
      ["inputMint", { inputMint: "" }],
      ["inputMint", { inputMint: "   " }],
      ["outputMint", { outputMint: "" }],
      ["outputMint", { outputMint: "\t" }],
    ] as const) {
      const result = verifyJupiterV2Transaction({
        ...baseVerifyInput(),
        transaction: tx,
        ...override,
      });
      expect(result.ok).toBe(false);
      expect(result.violations.length).toBeGreaterThan(0);
      expect(
        result.violations.some(
          (violation) => violation.code === "invalid_options" && violation.message.includes(field),
        ),
      ).toBe(true);
    }
  });
});

describe("Jupiter V2 HTTP client response-body cleanup", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetJupiterGateForTest();
    setJupiterGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetJupiterGateForTest();
  });

  it("cancels response bodies on 429 and non-OK early returns", async () => {
    for (const status of [429, 500]) {
      vi.restoreAllMocks();
      resetJupiterGateForTest();
      setJupiterGateForTest({ intervalMs: 0, baseCooldownMs: 60_000 });
      let cancelled = false;
      vi.spyOn(globalThis, "fetch").mockImplementation(
        asFetch(
          async () =>
            new Response(
              new ReadableStream({
                cancel() {
                  cancelled = true;
                },
              }),
              { status, headers: { "Content-Type": "application/json" } },
            ),
        ),
      );
      const result = await fetchJupiterV2Order({
        inputMint: USDC_MINT,
        outputMint: SOL_MINT,
        amountAtomic: 1_000_000_000n,
        taker: WALLET.publicKey.toBase58(),
      });
      expect(result.ok).toBe(false);
      expect(cancelled, `status ${status}`).toBe(true);
    }
  });
});

// ─── Property tests ─────────────────────────────────────────────────────────

describe("property: Jupiter V2 net output monotonicity + fail-closed verification", () => {
  it("net output is non-negative, bounded by gross, and monotonic in fees/priority/probability", async () => {
    const amountArb = fc.bigInt({ min: 1n, max: 10n ** 18n });
    const bpsArb = fc.integer({ min: 0, max: 10_000 });
    const priorityArb = fc.integer({ min: 0, max: 5_000_000 });
    const probArb = fc.double({ min: 0, max: 1, noNaN: true });
    await fc.assert(
      fc.property(
        amountArb,
        bpsArb,
        priorityArb,
        probArb,
        (amount, feeBps, priority, probability) => {
          const quote = {
            outAmount: amount,
            feeBps,
            prioritizationFeeLamports: priority,
            outputMint: SOL_MINT,
          };
          const breakdown = computeJupiterV2NetOutputBreakdown(quote, {
            landingProbability: probability,
          });
          expect(breakdown.platformFeeOutAtomic >= 0n).toBe(true);
          expect(breakdown.platformFeeOutAtomic <= amount).toBe(true);
          expect(breakdown.netOutAtomic >= 0n).toBe(true);
          expect(breakdown.netOutAtomic <= amount).toBe(true);

          const higherFee = computeNetExpectedSwapOutput(
            { ...quote, feeBps: Math.min(10_000, feeBps + 1) },
            { landingProbability: probability },
          );
          expect(higherFee <= breakdown.netOutAtomic).toBe(true);

          const higherPriority = computeNetExpectedSwapOutput(
            { ...quote, prioritizationFeeLamports: priority + 1 },
            { landingProbability: probability },
          );
          expect(higherPriority <= breakdown.netOutAtomic).toBe(true);

          const higherProbability = computeNetExpectedSwapOutput(quote, {
            landingProbability: Math.min(1, probability + 0.01),
          });
          expect(higherProbability >= breakdown.netOutAtomic).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  it("fail-closed verification/parsing on arbitrary invalid inputs never throws", async () => {
    const garbage: fc.Arbitrary<JsonValue> = fc.oneof(
      fc.string(),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.dictionary(
        fc.string(),
        fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null)),
      ),
    );
    await fc.assert(
      fc.property(garbage, (value) => {
        const parsed = parseJupiterV2OrderResponse({ value });
        expect(parsed.ok).toBe(false);
        const txResult = verifyJupiterV2Transaction({
          ...baseVerifyInput(),
          transaction: `not-base64-transaction:${JSON.stringify(value)}`,
        });
        expect(txResult.ok).toBe(false);
        expect(txResult.violations.length).toBeGreaterThan(0);
        const compared = compareV2AgainstV1Route(value, v1Quote(6_600_000_000n), {
          nowMs: NOW_MS,
          verified: true,
        });
        if (value === null) {
          expect(compared.decision).toBe("v1");
          expect(compared.fallbackReason).toBe("v2_unavailable");
        } else {
          expect(compared.decision).toBe("fallback-v1");
          expect(compared.fallbackReason).not.toBeNull();
        }
      }),
      { numRuns: 100 },
    );
  });
});
