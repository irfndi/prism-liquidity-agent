/**
 * tx-priority: effective CU-limit scan (R29 #3/#7) + dynamic fee estimator.
 *
 * Failure modes pinned here:
 * - a 350k→1M rebalance priced off 350k would allow 2.9× the lamport cap;
 * - compiled v0 messages must expose the same scan as legacy instructions;
 * - percentile math must interpolate, not round a bucket;
 * - the 10s cache must expire (and re-fetch) exactly at the boundary;
 * - any RPC error must return the configured static fallback, never throw.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  ComputeBudgetProgram,
  Keypair,
  PACKET_DATA_SIZE,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import type { JsonValue } from "../engine/types.js";
import {
  clearDynamicPriorityFeeCache,
  decodeSetComputeUnitLimitData,
  dynamicPriorityFeeCacheSize,
  estimateDynamicPriorityFeeMicroLamports,
  MAX_TRANSACTION_COMPUTE_UNITS,
  nextDynamicPriorityFeeRaw,
  prioritizationFeePercentile,
  resolveComputeUnitLimit,
  resolveComputeUnitLimitFromMessage,
  resolveDynamicPriorityFeeEstimate,
  resolveLastComputeUnitLimit,
  resolveLastComputeUnitLimitFromMessage,
  scanComputeUnitLimits,
  scanMessageComputeUnitLimits,
  selectedPriorityFeeInstruction,
  type PriorityFeeRpcFetcher,
  type PriorityFeeRpcRequest,
  type PriorityFeeSelection,
  JITO_DONTFRONT_PUBKEY,
} from "../engine/tx-priority.js";
import { clampedPriorityFeeKernel } from "../engine/blood-policy-kernels.js";
import {
  OutboundGuardError,
  applyVersionedTransactionGuards,
} from "../engine/compiled-tx-guards.js";

/** Mirrors the module-private DEFAULT_MAX_PRIORITY_FEE_LAMPORTS. */
const FEE_CEILING_LAMPORTS = 100_000;

function limitIx(units: number): TransactionInstruction {
  return ComputeBudgetProgram.setComputeUnitLimit({ units });
}

function v0Message(instructions: TransactionInstruction[]) {
  return new TransactionMessage({
    payerKey: Keypair.generate().publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions,
  }).compileToV0Message();
}

describe("compute-unit limit scan (conservative max + diagnostic last)", () => {
  it("prices a multi-limit list off the largest explicit limit and respects the fee cap", async () => {
    const instructions = [limitIx(350_000), limitIx(1_000_000)];
    const scan = scanComputeUnitLimits(instructions);
    expect(scan.limits).toEqual([350_000, 1_000_000]);
    expect(scan.lastLimit).toBe(1_000_000);
    expect(scan.conservativeLimit).toBe(1_000_000);
    expect(resolveLastComputeUnitLimit(instructions)).toBe(1_000_000);
    expect(resolveComputeUnitLimit(instructions)).toBe(1_000_000);

    const price = (
      await clampedPriorityFeeKernel({
        computeUnitLimit: resolveComputeUnitLimit(instructions),
        microLamports: 10_000_000,
        maxFeeLamports: FEE_CEILING_LAMPORTS,
      })
    ).microLamports;
    // 1_000_000 CU at 100k lamports caps at 100_000 micro-lamports/CU. Pricing
    // the smaller 350k limit would allow 285_714 and break the lamport ceiling.
    expect(price).toBe(100_000);
    expect((1_000_000 * price) / 1_000_000).toBeLessThanOrEqual(FEE_CEILING_LAMPORTS);
  });

  it("keeps the last scanned limit and the conservative max distinct when reversed", () => {
    const instructions = [limitIx(1_000_000), limitIx(350_000)];
    expect(resolveLastComputeUnitLimit(instructions)).toBe(350_000);
    expect(resolveComputeUnitLimit(instructions)).toBe(1_000_000);
  });

  it("preserves an explicit zero as the last scanned limit but never as a price basis", () => {
    const instructions = [limitIx(0)];
    const scan = scanComputeUnitLimits(instructions);
    expect(scan.lastLimit).toBe(0);
    expect(scan.conservativeLimit).toBe(MAX_TRANSACTION_COMPUTE_UNITS);
    expect(resolveComputeUnitLimit(instructions)).toBe(MAX_TRANSACTION_COMPUTE_UNITS);
  });

  it("falls back to the transaction maximum with no explicit limit", () => {
    const instructions = [
      new TransactionInstruction({
        keys: [],
        programId: Keypair.generate().publicKey,
        data: Buffer.from([1]),
      }),
    ];
    const scan = scanComputeUnitLimits(instructions);
    expect(scan).toEqual({
      limits: [],
      lastLimit: null,
      conservativeLimit: MAX_TRANSACTION_COMPUTE_UNITS,
    });
  });

  it("ignores malformed compute-budget payloads and bounds oversized limits", () => {
    const malformed = new TransactionInstruction({
      keys: [],
      programId: ComputeBudgetProgram.programId,
      data: Buffer.from([2, 1, 2]),
    });
    expect(decodeSetComputeUnitLimitData(malformed.data)).toBeNull();
    const oversized = new TransactionInstruction({
      keys: [],
      programId: ComputeBudgetProgram.programId,
      data: Buffer.from([2, 0xff, 0xff, 0xff, 0xff]),
    });
    expect(scanComputeUnitLimits([malformed, oversized]).conservativeLimit).toBe(
      MAX_TRANSACTION_COMPUTE_UNITS,
    );
  });

  it("scans compiled v0 messages identically to legacy instructions", () => {
    const message = v0Message([limitIx(350_000), limitIx(1_000_000)]);
    const scan = scanMessageComputeUnitLimits(message);
    expect(scan.lastLimit).toBe(1_000_000);
    expect(scan.conservativeLimit).toBe(1_000_000);
    expect(resolveLastComputeUnitLimitFromMessage(message)).toBe(1_000_000);
    expect(resolveComputeUnitLimitFromMessage(message)).toBe(1_000_000);
  });
});

describe("prioritizationFeePercentile", () => {
  it("linearly interpolates between sorted samples", () => {
    expect(prioritizationFeePercentile([10, 20, 30, 40], 75)).toBe(32.5);
    expect(prioritizationFeePercentile([40, 10, 30, 20], 0)).toBe(10);
    expect(prioritizationFeePercentile([10, 20, 30, 40], 100)).toBe(40);
    expect(prioritizationFeePercentile([7], 90)).toBe(7);
  });

  it("ignores non-finite/negative samples and returns null for an empty set", () => {
    expect(prioritizationFeePercentile([-5, Number.NaN, Number.POSITIVE_INFINITY], 75)).toBeNull();
    expect(prioritizationFeePercentile([10, 30], 50)).toBe(20);
  });
});

describe("dynamic priority-fee estimator", () => {
  const now = 1_000_000;

  beforeEach(() => {
    clearDynamicPriorityFeeCache();
  });

  function scriptedFetcher(
    result: JsonValue,
    onRequest?: (request: PriorityFeeRpcRequest) => void,
  ): PriorityFeeRpcFetcher {
    return async (request) => {
      onRequest?.(request);
      return result;
    };
  }

  it("computes a portable percentile estimate and caches it for 10s", async () => {
    let calls = 0;
    const fetcher: PriorityFeeRpcFetcher = async (request) => {
      calls += 1;
      expect(request.method).toBe("getRecentPrioritizationFees");
      // Standard JSON-RPC takes the address array directly; the web3.js
      // `{ lockedWritableAccounts }` shape is client-side, not wire format.
      expect(request.params).toEqual([["acct-1"]]);
      return [
        { slot: 1, prioritizationFee: 100 },
        { slot: 2, prioritizationFee: 200 },
        { slot: 3, prioritizationFee: 300 },
        { slot: 4, prioritizationFee: 400 },
      ];
    };
    const base = {
      rpcUrl: "https://public-rpc.example",
      computeUnitLimit: 1_400_000,
      maxFeeLamports: 100_000,
      accountKeys: ["acct-1"],
      percentile: 75 as const,
      fetchImpl: fetcher,
      nowMs: now,
    };
    const first = await resolveDynamicPriorityFeeEstimate(base);
    expect(first.source).toBe("percentile");
    expect(first.sampleCount).toBe(4);
    expect(first.rawMicroLamports).toBe(325);
    expect(first.cacheHit).toBe(false);
    expect(calls).toBe(1);

    const cached = await resolveDynamicPriorityFeeEstimate({ ...base, nowMs: now + 9_999 });
    expect(cached.cacheHit).toBe(true);
    expect(calls).toBe(1);
    expect(await estimateDynamicPriorityFeeMicroLamports({ ...base, nowMs: now + 9_999 })).toBe(
      325,
    );

    const refreshed = await resolveDynamicPriorityFeeEstimate({ ...base, nowMs: now + 10_000 });
    expect(refreshed.cacheHit).toBe(false);
    expect(calls).toBe(2);
  });

  it("canonicalizes accounts once for both the request and the cache key", async () => {
    const accounts = Array.from(
      { length: 129 },
      (_, index) => `acct-${String(index).padStart(3, "0")}`,
    );
    const requests: JsonValue[] = [];
    const fetcher: PriorityFeeRpcFetcher = async (request) => {
      requests.push(request.params);
      return [{ slot: 1, prioritizationFee: 100 }];
    };
    const base = {
      rpcUrl: "https://public-rpc.example",
      computeUnitLimit: 200_000,
      maxFeeLamports: 100_000,
      percentile: 75 as const,
      fetchImpl: fetcher,
      nowMs: now,
    };
    await resolveDynamicPriorityFeeEstimate({ ...base, accountKeys: accounts });
    clearDynamicPriorityFeeCache();
    await resolveDynamicPriorityFeeEstimate({ ...base, accountKeys: [...accounts].reverse() });
    // Portable JSON-RPC caps at 128 addresses. The SELECTED subset must come
    // from the same canonical list the cache key uses, so reversing the input
    // cannot silently price a different 128 accounts.
    const expected = [...accounts].sort().slice(0, 128);
    expect(requests[0]).toEqual([expected]);
    expect(requests[1]).toEqual([expected]);
  });

  it("bounds the dynamic fee cache instead of accumulating one-off keys", async () => {
    for (let index = 0; index < 300; index += 1) {
      await resolveDynamicPriorityFeeEstimate({
        rpcUrl: "https://public-rpc.example",
        computeUnitLimit: 200_000,
        maxFeeLamports: 100_000,
        accountKeys: [`acct-${index}`],
        nowMs: now,
        fetchImpl: async () => [{ slot: 1, prioritizationFee: 100 }],
      });
    }
    expect(dynamicPriorityFeeCacheSize()).toBe(256);
  });

  it("clamps the estimate to MAX_PRIORITY_FEE_LAMPORTS at the caller's CU limit", async () => {
    const estimate = await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "https://public-rpc.example",
      computeUnitLimit: 200_000,
      maxFeeLamports: 100_000,
      percentile: 90,
      nowMs: now,
      fetchImpl: scriptedFetcher([{ slot: 1, prioritizationFee: 10_000_000 }]),
    });
    expect(estimate.rawMicroLamports).toBe(10_000_000);
    expect(estimate.clamped).toBe(true);
    expect(estimate.microLamports).toBe(500_000);
    expect((200_000 * Number(estimate.microLamports)) / 1_000_000).toBeLessThanOrEqual(100_000);
  });

  it("parses Helius priorityFeeLevels by percentile and never subtracts base fees", async () => {
    const requested: PriorityFeeRpcRequest[] = [];
    const estimate = await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
      provider: "auto",
      accountKeys: ["acct-1"],
      percentile: 90,
      computeUnitLimit: 1_400_000,
      maxFeeLamports: 100_000,
      nowMs: now,
      fetchImpl: scriptedFetcher(
        {
          priorityFeeLevels: {
            min: 1,
            low: 10,
            medium: 500,
            high: 12_345,
            veryHigh: 23_456,
            unsafeMax: 1_000_000,
          },
        },
        (request) => {
          requested.push(request);
        },
      ),
    });
    expect(requested).toHaveLength(1);
    expect(requested[0]?.method).toBe("getPriorityFeeEstimate");
    // Helius' REQUEST enum is PascalCase; lowercase values are rejected.
    expect(requested[0]?.params).toEqual([
      {
        accountKeys: ["acct-1"],
        options: { priorityLevel: "VeryHigh", includeAllPriorityFeeLevels: true },
      },
    ]);
    expect(estimate.source).toBe("helius");
    expect(estimate.rawMicroLamports).toBe(23_456);
    expect(estimate.microLamports).toBe(23_456);
  });

  it("requests the Helius High level below the 85th percentile", async () => {
    const requested: PriorityFeeRpcRequest[] = [];
    await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
      accountKeys: ["acct-1"],
      percentile: 75,
      computeUnitLimit: 200_000,
      nowMs: now,
      fetchImpl: scriptedFetcher(
        { priorityFeeLevels: { high: 900, veryHigh: 9_000 } },
        (request) => {
          requested.push(request);
        },
      ),
    });
    expect(requested[0]?.params).toEqual([
      {
        accountKeys: ["acct-1"],
        options: { priorityLevel: "High", includeAllPriorityFeeLevels: true },
      },
    ]);
  });

  it("falls back to the configured static price on RPC error", async () => {
    const estimate = await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "https://public-rpc.example",
      computeUnitLimit: 200_000,
      maxFeeLamports: 100_000,
      fallbackMicroLamports: 25_000,
      nowMs: now,
      fetchImpl: async () => {
        throw new Error("rpc unavailable");
      },
    });
    expect(estimate.source).toBe("static-fallback");
    expect(estimate.microLamports).toBe(25_000);
    expect(estimate.fallbackReason).toContain("rpc unavailable");
  });

  it("falls back on an empty sample set instead of fabricating a zero price", async () => {
    const estimate = await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "https://public-rpc.example",
      computeUnitLimit: 200_000,
      fallbackMicroLamports: 10_000,
      nowMs: now,
      fetchImpl: scriptedFetcher([]),
    });
    expect(estimate.source).toBe("static-fallback");
    expect(estimate.fallbackReason).toBe("no usable samples");
    expect(estimate.microLamports).toBe(10_000);
  });

  it("treats an empty rpc url as disabled fees (fallback 0)", async () => {
    const estimate = await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "   ",
      computeUnitLimit: 200_000,
      nowMs: now,
      fetchImpl: async () => {
        throw new Error("must not be called");
      },
    });
    expect(estimate.source).toBe("static-fallback");
    expect(estimate.fallbackReason).toBe("no rpc url");
    expect(estimate.microLamports).toBe(0);
  });

  it("uses the portable endpoint when Helius has no account keys", async () => {
    let method = "";
    const estimate = await resolveDynamicPriorityFeeEstimate({
      rpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
      percentile: 75,
      computeUnitLimit: 200_000,
      nowMs: now,
      fetchImpl: async (request) => {
        method = request.method;
        return [{ prioritizationFee: 500 }];
      },
    });
    expect(method).toBe("getRecentPrioritizationFees");
    expect(estimate.source).toBe("percentile");
    expect(estimate.microLamports).toBe(500);
  });
});

describe("dynamic fee cache transitions and application", () => {
  it("retires the cached estimate on failure or static fallback", () => {
    expect(nextDynamicPriorityFeeRaw(null)).toBeNull();
    expect(nextDynamicPriorityFeeRaw(undefined)).toBeNull();
    expect(
      nextDynamicPriorityFeeRaw({ source: "static-fallback", rawMicroLamports: 25_000 }),
    ).toBeNull();
    expect(nextDynamicPriorityFeeRaw({ source: "percentile", rawMicroLamports: 325 })).toBe(325);
    // A valid ZERO estimate is a real "pay nothing" print, not a missing one.
    expect(nextDynamicPriorityFeeRaw({ source: "helius", rawMicroLamports: 0 })).toBe(0);
    expect(
      nextDynamicPriorityFeeRaw({ source: "percentile", rawMicroLamports: Number.NaN }),
    ).toBeNull();
  });

  const selection = (overrides: Partial<PriorityFeeSelection> = {}): PriorityFeeSelection => ({
    dynamicMicroLamports: null,
    microLamports: 0,
    exitMicroLamports: 0,
    maxFeeLamports: FEE_CEILING_LAMPORTS,
    ...overrides,
  });

  function decodedPrice(data: Uint8Array): number {
    expect(data[0]).toBe(3);
    return (
      ((data[1] ?? 0) | ((data[2] ?? 0) << 8) | ((data[3] ?? 0) << 16) | ((data[4] ?? 0) << 24)) >>>
      0
    );
  }

  it("selects the dynamic price even when both static prices are zero", async () => {
    const instruction = await selectedPriorityFeeInstruction(
      MAX_TRANSACTION_COMPUTE_UNITS,
      selection({ dynamicMicroLamports: 5_000 }),
    );
    expect(instruction).toBeDefined();
    expect(decodedPrice(instruction!.data)).toBe(5_000);
  });

  it("keeps the exit-specific static price for closes and adds nothing for the static zero", async () => {
    const exit = await selectedPriorityFeeInstruction(
      200_000,
      selection({ microLamports: 1_000, exitMicroLamports: 4_000, isExit: true }),
    );
    expect(decodedPrice(exit!.data)).toBe(4_000);
    expect(await selectedPriorityFeeInstruction(200_000, selection())).toBeUndefined();
    // A valid dynamic ZERO is an explicit zero-price decision: consumers replace
    // any transaction-supplied price with it, so a stale nonzero price cannot
    // stay active when the estimate says "pay nothing".
    const dynamicZero = await selectedPriorityFeeInstruction(
      200_000,
      selection({ dynamicMicroLamports: 0, microLamports: 9_000 }),
    );
    expect(dynamicZero).toBeDefined();
    expect(dynamicZero!.programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    expect(decodedPrice(dynamicZero!.data)).toBe(0);
  });

  it("returns an explicit zero-price instruction when the enabled static clamp yields zero", async () => {
    const instruction = await selectedPriorityFeeInstruction(
      200_000,
      selection({ microLamports: 1_000, maxFeeLamports: 0 }),
    );
    expect(instruction).toBeDefined();
    expect(instruction!.programId.equals(ComputeBudgetProgram.programId)).toBe(true);
    expect(decodedPrice(instruction!.data)).toBe(0);
  });

  it("applies the dynamic estimate to a compiled versioned transaction", async () => {
    // Regression: the compiled path used the static-only price and returned
    // early when both statics were zero, so a cached estimate never reached
    // versioned Jupiter swaps.
    const message = v0Message([limitIx(400_000)]);
    const tx = new VersionedTransaction(message);
    const guarded = await applyVersionedTransactionGuards(tx, false, false, {
      outboundGuardsEnabled: true,
      jitoDontFrontEnabled: false,
      priorityFee: selection({ dynamicMicroLamports: 5_000 }),
    });
    expect(guarded).not.toBe(tx);
    const fee = guarded.message.compiledInstructions.find(
      (instruction) =>
        guarded.message.staticAccountKeys[instruction.programIdIndex]?.equals(
          ComputeBudgetProgram.programId,
        ) === true && instruction.data[0] === 3,
    );
    expect(fee).toBeDefined();
    expect(decodedPrice(fee!.data)).toBe(5_000);
  });

  it("leaves a versioned transaction untouched when no fee is warranted", async () => {
    const tx = new VersionedTransaction(v0Message([limitIx(400_000)]));
    const guarded = await applyVersionedTransactionGuards(tx, false, false, {
      outboundGuardsEnabled: true,
      jitoDontFrontEnabled: false,
      priorityFee: selection(),
    });
    expect(guarded).toBe(tx);
  });
});

describe("compiled outbound guards fail closed on the Jito marker", () => {
  const fee = (): PriorityFeeSelection => ({
    dynamicMicroLamports: 5_000,
    microLamports: 0,
    exitMicroLamports: 0,
    maxFeeLamports: 100_000,
  });

  function packedMessage(keyCount: number, dataLength: number) {
    const instruction = new TransactionInstruction({
      programId: Keypair.generate().publicKey,
      keys: Array.from({ length: keyCount }, () => ({
        pubkey: Keypair.generate().publicKey,
        isSigner: false,
        isWritable: false,
      })),
      data: Buffer.alloc(dataLength, 1),
    });
    return v0Message([limitIx(400_000), instruction]);
  }

  /** Data length whose FEE-guarded packet fills the wire exactly. */
  async function exactPacketDataLength(): Promise<number> {
    for (let length = 0; length <= 700; length += 1) {
      const tx = new VersionedTransaction(packedMessage(20, length));
      const guarded = await applyVersionedTransactionGuards(tx, false, false, {
        outboundGuardsEnabled: true,
        jitoDontFrontEnabled: false,
        priorityFee: fee(),
      });
      if (guarded.serialize().length === PACKET_DATA_SIZE) return length;
    }
    throw new Error("no data length fills the packet exactly");
  }

  it("refuses a transaction the marker would push over the packet limit", async () => {
    // Regression (review 6426055928 / finding #3): the old guard returned the
    // ORIGINAL transaction on overflow, so a large swap was signed and sent with
    // JITO_DONTFRONT_ENABLED on but no marker.
    const dataLength = await exactPacketDataLength();
    const tx = new VersionedTransaction(packedMessage(20, dataLength));
    await expect(
      applyVersionedTransactionGuards(tx, false, true, {
        outboundGuardsEnabled: true,
        jitoDontFrontEnabled: true,
        priorityFee: fee(),
      }),
    ).rejects.toThrow(OutboundGuardError);
  });

  it("control: a fee-only guard still falls back to the original on overflow", async () => {
    const dataLength = await exactPacketDataLength();
    const tx = new VersionedTransaction(packedMessage(20, dataLength));
    const guarded = await applyVersionedTransactionGuards(tx, false, false, {
      outboundGuardsEnabled: true,
      jitoDontFrontEnabled: false,
      priorityFee: fee(),
    });
    expect(guarded.serialize().length).toBe(PACKET_DATA_SIZE);
  });

  it("refuses a marker that conflicts with an existing writable account", async () => {
    const instruction = new TransactionInstruction({
      programId: Keypair.generate().publicKey,
      keys: [{ pubkey: JITO_DONTFRONT_PUBKEY, isSigner: false, isWritable: true }],
      data: Buffer.alloc(1),
    });
    const tx = new VersionedTransaction(v0Message([limitIx(400_000), instruction]));
    await expect(
      applyVersionedTransactionGuards(tx, false, true, {
        outboundGuardsEnabled: true,
        jitoDontFrontEnabled: true,
        priorityFee: fee(),
      }),
    ).rejects.toThrow(OutboundGuardError);
  });
});
