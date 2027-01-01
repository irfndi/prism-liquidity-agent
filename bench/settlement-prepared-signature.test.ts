import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { SOL_MINT } from "../engine/constants.js";
import { DbLive } from "../engine/db-service.js";
import { TxUnresolvedError } from "../engine/errors.js";
import { DbService, type AdapterApi, type DbApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { asOwner, makeAdapter, makePosition } from "./helpers.js";

const WALLET = "WalletPrepSig111111111111111111111111111111111";
const MEME_MINT = "MemePrepSigMint111111111111111111111111111111";
const NOW = 10_000;

function job(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-prep-sig",
    walletAddress: WALLET,
    agentInstanceId: "primary",
    positionId: "pos-prep-sig",
    poolAddress: "PoolPrepSig111111111111111111111111111111111",
    tokenMint: MEME_MINT,
    amountAtomic: "1000000",
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: null,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 9_999_999,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

async function withDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error, never>): Promise<T> {
  return Effect.runPromise(
    asOwner<Effect.Effect<T, Error, never>>(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            positionId: "pos-prep-sig",
            poolAddress: "PoolPrepSig111111111111111111111111111111111",
            positionPubKey: "pos-prep-sig",
          }),
        );
        return yield* fn(db);
      }).pipe(Effect.provide(DbLive(":memory:"))),
    ),
  );
}

describe("settlement prepared row signature", () => {
  it("persists the prepared swap signature before broadcast", async () => {
    const saved: SettlementJobRecord[] = [];
    const adapter: AdapterApi = makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.succeed({ [MEME_MINT]: 1, [SOL_MINT]: 100 }),
        getTokenDecimals: () => Effect.succeed(6),
        getTokenBalance: () => Effect.succeed(1_000_000n),
        getNativeSolBalance: () => Effect.succeed(0n),
        quoteSwap: ({ inputMint, outputMint, amountAtomic, slippageBps }) =>
          Effect.succeed({
            request: { inputMint, outputMint, amountAtomic, slippageBps },
            outAmountAtomic: 500_000_000n,
            minimumOutAmountAtomic: 1n,
            priceImpactBps: 1,
            quotedAt: 1,
            route: [{ inputMint, outputMint }],
            rawQuote: {},
          }),
        prepareSwap: (quote) =>
          Effect.succeed({
            quote,
            transactionBase64: "prepared",
            transactionFormat: "versioned" as const,
            preparedAt: 1,
            preparedSignature: "prepared-sig-1",
          }),
        simulateSwap: () =>
          Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
        submitSwap: () => Effect.fail(new Error("rpc unavailable before broadcast")),
      },
    );
    await withDb((db) =>
      Effect.gen(function* () {
        const wrapped: DbApi = {
          ...db,
          saveSettlementJob: (next) => {
            saved.push(next);
            return db.saveSettlementJob(next);
          },
        };
        const base = job();
        yield* db.saveSettlementJob(base);
        yield* processSettlementJobs({
          adapter,
          db: wrapped,
          jobs: [base],
          mode: "live",
          now: NOW,
          maxSwapSlippageBps: 50,
          solPriceUsd: 100,
        });
        const prepared = saved.find((entry) => entry.status === "prepared");
        expect(prepared?.txSignature).toBe("prepared-sig-1");
      }),
    );
  });

  it("clears the unsent prepared signature when submit fails before broadcast", async () => {
    const adapter: AdapterApi = makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.succeed({ [MEME_MINT]: 1, [SOL_MINT]: 100 }),
        getTokenDecimals: () => Effect.succeed(6),
        getTokenBalance: () => Effect.succeed(1_000_000n),
        getNativeSolBalance: () => Effect.succeed(0n),
        quoteSwap: ({ inputMint, outputMint, amountAtomic, slippageBps }) =>
          Effect.succeed({
            request: { inputMint, outputMint, amountAtomic, slippageBps },
            outAmountAtomic: 500_000_000n,
            minimumOutAmountAtomic: 1n,
            priceImpactBps: 1,
            quotedAt: 1,
            route: [{ inputMint, outputMint }],
            rawQuote: {},
          }),
        prepareSwap: (quote) =>
          Effect.succeed({
            quote,
            transactionBase64: "prepared",
            transactionFormat: "versioned" as const,
            preparedAt: 1,
            preparedSignature: "prepared-sig-1",
          }),
        simulateSwap: () =>
          Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
        submitSwap: () =>
          Effect.fail(new Error("Swap price impact kernel unavailable (unavailable): missing")),
      },
    );
    const result = await withDb((db) =>
      Effect.gen(function* () {
        const base = job();
        yield* db.saveSettlementJob(base);
        const processed = yield* processSettlementJobs({
          adapter,
          db,
          jobs: [base],
          mode: "live",
          now: NOW,
          maxSwapSlippageBps: 50,
          solPriceUsd: 100,
        });
        return { processed, stored: yield* db.getSettlementJob(base.id) };
      }),
    );
    expect(result.processed[0]?.status).toBe("retryable");
    expect(result.stored?.status).toBe("retryable");
    expect(result.stored?.txSignature).toBeNull();
  });

  it("preserves the prepared signature for reconciliation after an ambiguous send", async () => {
    const adapter: AdapterApi = makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.succeed({ [MEME_MINT]: 1, [SOL_MINT]: 100 }),
        getTokenDecimals: () => Effect.succeed(6),
        getTokenBalance: () => Effect.succeed(1_000_000n),
        getNativeSolBalance: () => Effect.succeed(0n),
        quoteSwap: ({ inputMint, outputMint, amountAtomic, slippageBps }) =>
          Effect.succeed({
            request: { inputMint, outputMint, amountAtomic, slippageBps },
            outAmountAtomic: 500_000_000n,
            minimumOutAmountAtomic: 1n,
            priceImpactBps: 1,
            quotedAt: 1,
            route: [{ inputMint, outputMint }],
            rawQuote: {},
          }),
        prepareSwap: (quote) =>
          Effect.succeed({
            quote,
            transactionBase64: "prepared",
            transactionFormat: "versioned" as const,
            preparedAt: 1,
            preparedSignature: "prepared-sig-1",
          }),
        simulateSwap: () =>
          Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
        submitSwap: () =>
          Effect.fail(
            new TxUnresolvedError({
              message:
                "Swap prepared-sig-1 send response lost — it may still land; do not resubmit a replacement",
              signature: "prepared-sig-1",
              cause: new Error("fetch failed"),
            }),
          ),
      },
    );
    const result = await withDb((db) =>
      Effect.gen(function* () {
        const base = job();
        yield* db.saveSettlementJob(base);
        const processed = yield* processSettlementJobs({
          adapter,
          db,
          jobs: [base],
          mode: "live",
          now: NOW,
          maxSwapSlippageBps: 50,
          solPriceUsd: 100,
        });
        return { processed, stored: yield* db.getSettlementJob(base.id) };
      }),
    );
    expect(result.processed[0]?.status).toBe("prepared");
    expect(result.stored?.status).toBe("prepared");
    expect(result.stored?.txSignature).toBe("prepared-sig-1");
  });

  it("resolves a crashed prepared row on-chain via its persisted signature", async () => {
    const adapter: AdapterApi = makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.succeed({ [MEME_MINT]: 1, [SOL_MINT]: 100 }),
        getSwapStatus: () => Effect.succeed({ state: "finalized" as const, error: null }),
        getConfirmedSwapOutput: () =>
          Effect.succeed({ outputAtomic: 500_000_000n, feeAtomic: 5_000n }),
      },
    );
    const result = await withDb((db) =>
      Effect.gen(function* () {
        const prepared = job({
          status: "prepared",
          attempts: 1,
          txSignature: "prepared-sig-1",
        });
        yield* db.saveSettlementJob(prepared);
        const processed = yield* processSettlementJobs({
          adapter,
          db,
          jobs: [prepared],
          mode: "live",
          now: NOW,
          maxSwapSlippageBps: 50,
          solPriceUsd: 100,
        });
        return { processed, stored: yield* db.getSettlementJob(prepared.id) };
      }),
    );
    expect(result.processed[0]?.status).toBe("confirmed");
    expect(result.stored?.status).toBe("confirmed");
  });
});
