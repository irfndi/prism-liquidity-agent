import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import {
  DbService,
  type AdapterApi,
  type DbApi,
  type PreparedSwap,
  type SwapQuote,
  type SwapSimulation,
} from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { SOL_MINT } from "../engine/constants.js";
import { asOwner, makeAdapter, makeDb, makePosition } from "./helpers.js";

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "settlement-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "position-1",
    poolAddress: "pool-1",
    tokenMint: "token-1",
    amountAtomic: "9007199254740993",
    destinationAsset: "SOL",
    status: "submitted",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "signature-1",
    lastValidBlockHeight: 100,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 1_000_000,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function runSettlementProcessor(
  jobs: ReadonlyArray<SettlementJobRecord>,
  adapter: AdapterApi,
  savedJobs: SettlementJobRecord[],
  now = 10_000,
): Promise<ReadonlyArray<SettlementJobRecord>> {
  return Effect.runPromise(
    processSettlementJobs({
      adapter,
      db: makeDb({
        saveSettlementJob: (job: SettlementJobRecord) =>
          Effect.sync(() => {
            savedJobs.push(job);
          }),
        getPosition: () => Effect.succeed(null),
      }),
      jobs,
      mode: "live",
      now,
      maxSwapSlippageBps: 50,
    }),
  );
}

function swapQuote(job: SettlementJobRecord): SwapQuote {
  return {
    request: {
      inputMint: job.tokenMint,
      outputMint: SOL_MINT,
      amountAtomic: BigInt(job.amountAtomic),
      slippageBps: 50,
    },
    outAmountAtomic: 1n,
    minimumOutAmountAtomic: 1n,
    priceImpactBps: 1,
    quotedAt: 1,
    route: [{ inputMint: job.tokenMint, outputMint: SOL_MINT }],
    rawQuote: {},
  };
}

async function withDb<T>(fn: (db: DbApi) => Effect.Effect<T, Error, never>): Promise<T> {
  return Effect.runPromise(
    asOwner<Effect.Effect<T, Error, never>>(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "position-1", positionPubKey: "position-1" }),
        );
        return yield* fn(db);
      }).pipe(Effect.provide(DbLive(":memory:"))),
    ),
  );
}

describe("settlement blockhash expiry recovery (#1254)", () => {
  it("recovers a not_found broadcast to retryable only after proven blockhash expiry", async () => {
    const job = settlementJob();
    const savedJobs: SettlementJobRecord[] = [];
    let statusReads = 0;
    let proofReads = 0;
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => {
          statusReads += 1;
          return Effect.succeed({ state: "not_found" as const, error: null });
        },
        getBlockhashExpiryProof: () => {
          proofReads += 1;
          return Effect.succeed({
            finalizedBlockHeight: 101,
            signatureStatus: "not_found" as const,
          });
        },
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(proofReads).toBe(1);
    expect(statusReads).toBe(1);
    expect(processed).toMatchObject({
      status: "retryable",
      txSignature: null,
      lastValidBlockHeight: null,
      attempts: 2,
    });
    expect(processed?.error).toContain("blockhash expired");
    expect(savedJobs).toEqual([processed]);
  });

  it("fails closed at submitted when finalized height has not passed lastValidBlockHeight", async () => {
    const job = settlementJob();
    const savedJobs: SettlementJobRecord[] = [];
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "not_found" as const, error: null }),
        getBlockhashExpiryProof: () =>
          Effect.succeed({ finalizedBlockHeight: 100, signatureStatus: "not_found" as const }),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(processed).toMatchObject({
      status: "submitted",
      txSignature: "signature-1",
      lastValidBlockHeight: 100,
    });
    expect(processed?.error ?? "").not.toContain("blockhash expired");
  });

  it("fails closed at submitted when the finalized-height RPC read errors", async () => {
    const job = settlementJob();
    const savedJobs: SettlementJobRecord[] = [];
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "not_found" as const, error: null }),
        getBlockhashExpiryProof: () => Effect.fail(new Error("RPC timeout")),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(processed).toMatchObject({
      status: "submitted",
      txSignature: "signature-1",
      lastValidBlockHeight: 100,
    });
  });

  it("fails closed at submitted when the adapter lacks a finalized-height reader", async () => {
    const job = settlementJob();
    const savedJobs: SettlementJobRecord[] = [];
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "not_found" as const, error: null }),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(processed).toMatchObject({
      status: "submitted",
      txSignature: "signature-1",
      lastValidBlockHeight: 100,
    });
  });

  it("fails closed when the post-expiry status re-check is no longer not_found", async () => {
    const job = settlementJob();
    const savedJobs: SettlementJobRecord[] = [];
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "not_found" as const, error: null }),
        getBlockhashExpiryProof: () =>
          Effect.succeed({ finalizedBlockHeight: 101, signatureStatus: "processed" as const }),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(processed).toMatchObject({
      status: "submitted",
      txSignature: "signature-1",
      lastValidBlockHeight: 100,
    });
  });

  it("fails closed when the post-expiry status re-check RPC errors", async () => {
    const job = settlementJob();
    const savedJobs: SettlementJobRecord[] = [];
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "not_found" as const, error: null }),
        getBlockhashExpiryProof: () => Effect.fail(new Error("RPC unavailable")),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(processed).toMatchObject({
      status: "submitted",
      txSignature: "signature-1",
      lastValidBlockHeight: 100,
    });
  });

  it("terminalizes at expiry without consulting the blockhash proof", async () => {
    const job = settlementJob({ expiresAt: 9_999 });
    const savedJobs: SettlementJobRecord[] = [];
    let heightReads = 0;
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "not_found" as const, error: null }),
        getBlockhashExpiryProof: () => {
          heightReads += 1;
          return Effect.succeed({
            finalizedBlockHeight: 101,
            signatureStatus: "not_found" as const,
          });
        },
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    expect(heightReads).toBe(0);
    expect(processed).toMatchObject({
      status: "terminal",
      nextRetryAt: null,
      error: "Swap signature not found until expiry — requires operator reconciliation",
    });
  });

  it("persists lastValidBlockHeight across prepared and submitted saves on broadcast", async () => {
    const job = settlementJob({
      status: "pending",
      attempts: 0,
      txSignature: null,
      lastValidBlockHeight: null,
    });
    const quote = swapQuote(job);
    const prepared: PreparedSwap = {
      quote,
      transactionBase64: "prepared",
      transactionFormat: "versioned",
      preparedAt: 1,
      lastValidBlockHeight: 123_456,
    };
    const simulation: SwapSimulation = { successful: true, logs: [], unitsConsumed: null };
    const savedJobs: SettlementJobRecord[] = [];
    let solBalance = 1_000_000_000n;
    const adapter = makeAdapter(
      {},
      {
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 1, [job.tokenMint]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        getTokenBalance: () => Effect.succeed(1_000_000_000_000_000_000n),
        getNativeSolBalance: () => Effect.succeed(solBalance),
        quoteSwap: () => Effect.succeed(quote),
        prepareSwap: () => Effect.succeed(prepared),
        simulateSwap: () => Effect.succeed(simulation),
        submitSwap: (
          _prepared: PreparedSwap,
          onBroadcast: ((signature: string) => Effect.Effect<void, Error>) | undefined,
        ) =>
          Effect.gen(function* () {
            if (onBroadcast) yield* onBroadcast("broadcast-signature");
            solBalance += 1_000n;
            return "broadcast-signature";
          }),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    const preparedSave = savedJobs.find((saved) => saved.status === "prepared");
    expect(preparedSave?.lastValidBlockHeight).toBe(123_456);
    const submittedSave = savedJobs.find((saved) => saved.status === "submitted");
    expect(submittedSave?.lastValidBlockHeight).toBe(123_456);
    expect(submittedSave?.txSignature).toBe("broadcast-signature");
    expect(processed?.status).toBe("confirmed");
  });

  it("does not inherit the previous transaction's expiry height on a replacement broadcast", async () => {
    const job = settlementJob({
      status: "submitted",
      txSignature: "old-sig",
      lastValidBlockHeight: 100,
    });
    const quote = swapQuote(job);
    const prepared: PreparedSwap = {
      quote,
      transactionBase64: "prepared",
      transactionFormat: "versioned",
      preparedAt: 1,
    };
    const simulation: SwapSimulation = { successful: true, logs: [], unitsConsumed: null };
    const savedJobs: SettlementJobRecord[] = [];
    let solBalance = 1_000_000_000n;
    const adapter = makeAdapter(
      {},
      {
        getSwapStatus: () => Effect.succeed({ state: "failed" as const, error: "tx failed" }),
        getTokenPrices: () => Effect.succeed({ [SOL_MINT]: 1, [job.tokenMint]: 1 }),
        getTokenDecimals: () => Effect.succeed(6),
        getTokenBalance: () => Effect.succeed(1_000_000_000_000_000_000n),
        getNativeSolBalance: () => Effect.succeed(solBalance),
        quoteSwap: () => Effect.succeed(quote),
        prepareSwap: () => Effect.succeed(prepared),
        simulateSwap: () => Effect.succeed(simulation),
        submitSwap: (
          _prepared: PreparedSwap,
          onBroadcast: ((signature: string) => Effect.Effect<void, Error>) | undefined,
        ) =>
          Effect.gen(function* () {
            if (onBroadcast) yield* onBroadcast("new-sig");
            solBalance += 1_000n;
            return "new-sig";
          }),
      },
    );

    const [processed] = await runSettlementProcessor([job], adapter, savedJobs);

    const preparedSave = savedJobs.find((saved) => saved.status === "prepared");
    expect(preparedSave?.lastValidBlockHeight).toBeNull();
    const submittedSave = savedJobs.find(
      (saved) => saved.status === "submitted" && saved.txSignature === "new-sig",
    );
    expect(submittedSave?.lastValidBlockHeight).toBeNull();
    expect(processed?.lastValidBlockHeight).toBeNull();
  });

  it("persists the column and allows only the proven-expiry clear transition in SQLite", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        const job = settlementJob({
          id: "expiry-row",
          status: "submitted",
          txSignature: "sig-1",
          lastValidBlockHeight: 555,
        });
        yield* db.saveSettlementJob({ ...job, lastValidBlockHeight: 555 });
        const stored = yield* db.getSettlementJob("expiry-row");
        expect(stored?.lastValidBlockHeight).toBe(555);
        expect(stored?.txSignature).toBe("sig-1");

        // An unauthorized clear (still submitted, null evidence) is refused by
        // the upsert guard; the broadcast row stays intact.
        yield* db.saveSettlementJob({
          ...job,
          status: "submitted",
          txSignature: null,
          lastValidBlockHeight: null,
        });
        const stillBroadcast = yield* db.getSettlementJob("expiry-row");
        expect(stillBroadcast?.status).toBe("submitted");
        expect(stillBroadcast?.txSignature).toBe("sig-1");
        expect(stillBroadcast?.lastValidBlockHeight).toBe(555);

        // The proven-expiry transition clears the dead broadcast evidence.
        yield* db.saveSettlementJob({
          ...job,
          status: "retryable",
          txSignature: null,
          lastValidBlockHeight: null,
          attempts: 2,
        });
        const cleared = yield* db.getSettlementJob("expiry-row");
        expect(cleared?.status).toBe("retryable");
        expect(cleared?.txSignature).toBeNull();
        expect(cleared?.lastValidBlockHeight).toBeUndefined();
      }),
    );
  });
});
