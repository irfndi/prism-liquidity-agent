/**
 * Atomic settlement-job claim/lease (#615) against a real DbLive SQLite DB:
 * two workers loading the same due row must not both quote/submit. Covers
 * the DB-level conditional UPDATE (win/lose/renew/steal/release fencing,
 * terminal + future-retry exclusions, saveSettlementJob never forging a
 * claim) and the processor-level paths (held claim skips with zero quotes,
 * expired-lease crash recovery submits exactly once, a claim lost before
 * broadcast fences the submit and hands the job back untouched).
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { SOL_MINT } from "../engine/constants.js";
import { DbLive } from "../engine/db-service.js";
import { DbService, type AdapterApi, type DbApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { processSettlementJobs } from "../engine/autonomous-runtime.js";
import { makeAdapter, makePosition, asOwner } from "./helpers.js";

const WALLET = "WalletClaim111111111111111111111111111111111";
const AGENT = "primary";
const MEME_MINT = "MemeClaimMint1111111111111111111111111111111";
const NOW = 10_000;

function pendingJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-claim-1",
    walletAddress: WALLET,
    agentInstanceId: AGENT,
    positionId: "pos-claim-1",
    poolAddress: "PoolClaim111111111111111111111111111111111",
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
        // Settlement jobs are foreign-keyed to their position row (v72).
        yield* db.savePosition(
          makePosition({
            positionId: "pos-claim-1",
            poolAddress: "PoolClaim111111111111111111111111111111111",
            positionPubKey: "pos-claim-1",
          }),
        );
        return yield* fn(db);
      }).pipe(Effect.provide(DbLive(":memory:"))),
    ),
  );
}

describe("claimSettlementJob atomic lease (real SQLite)", () => {
  it("first claim wins, rival fails while held, same owner renews, release frees it", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(pendingJob());
        const claimA = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "worker-a",
          now: NOW,
          leaseExpiresAt: NOW + 300_000,
        });
        const rival = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "worker-b",
          now: NOW + 1_000,
          leaseExpiresAt: NOW + 301_000,
        });
        const renewA = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "worker-a",
          now: NOW + 2_000,
          leaseExpiresAt: NOW + 302_000,
        });
        // A stale worker's release must not strip the current owner's lease.
        yield* db.releaseSettlementJobClaim!({ id: "job-claim-1", owner: "worker-b" });
        const held = yield* db.getSettlementJob("job-claim-1");
        yield* db.releaseSettlementJobClaim!({ id: "job-claim-1", owner: "worker-a" });
        const afterRelease = yield* db.getSettlementJob("job-claim-1");
        const claimB = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "worker-b",
          now: NOW + 3_000,
          leaseExpiresAt: NOW + 303_000,
        });
        expect(claimA).toBe(true);
        expect(rival).toBe(false);
        expect(renewA).toBe(true);
        expect(held?.claimOwner).toBe("worker-a");
        expect(held?.claimExpiresAt).toBe(NOW + 302_000);
        expect(afterRelease?.claimOwner ?? null).toBeNull();
        expect(claimB).toBe(true);
      }),
    );
  });

  it("an expired lease is stealable (crash recovery) and the stale owner loses its fence", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(pendingJob());
        yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "crashed-worker",
          now: NOW,
          leaseExpiresAt: NOW + 5_000,
        });
        const tooEarly = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "successor",
          now: NOW + 4_999,
          leaseExpiresAt: NOW + 304_999,
        });
        const stealAtExpiry = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "successor",
          now: NOW + 5_000,
          leaseExpiresAt: NOW + 305_000,
        });
        const staleRenew = yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "crashed-worker",
          now: NOW + 6_000,
          leaseExpiresAt: NOW + 306_000,
        });
        const held = yield* db.getSettlementJob("job-claim-1");
        expect(tooEarly).toBe(false);
        expect(stealAtExpiry).toBe(true);
        expect(staleRenew).toBe(false);
        expect(held?.claimOwner).toBe("successor");
      }),
    );
  });

  it("terminal and future-retry rows are not claimable; a due retry is", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(pendingJob({ id: "job-terminal", status: "terminal" }));
        yield* db.saveSettlementJob(
          pendingJob({ id: "job-future", status: "retryable", nextRetryAt: NOW + 60_000 }),
        );
        const terminalClaim = yield* db.claimSettlementJob!({
          id: "job-terminal",
          owner: "worker-a",
          now: NOW,
          leaseExpiresAt: NOW + 300_000,
        });
        const futureClaim = yield* db.claimSettlementJob!({
          id: "job-future",
          owner: "worker-a",
          now: NOW,
          leaseExpiresAt: NOW + 300_000,
        });
        const dueClaim = yield* db.claimSettlementJob!({
          id: "job-future",
          owner: "worker-a",
          now: NOW + 60_000,
          leaseExpiresAt: NOW + 360_000,
        });
        expect(terminalClaim).toBe(false);
        expect(futureClaim).toBe(false);
        expect(dueClaim).toBe(true);
      }),
    );
  });

  it("saveSettlementJob never forges or clears a claim held in the DB", async () => {
    await withDb((db) =>
      Effect.gen(function* () {
        yield* db.saveSettlementJob(pendingJob());
        yield* db.claimSettlementJob!({
          id: "job-claim-1",
          owner: "worker-a",
          now: NOW,
          leaseExpiresAt: NOW + 300_000,
        });
        // A stale worker saving its in-memory view (even with a forged
        // claimOwner field) must not move the DB lease.
        yield* db.saveSettlementJob(
          pendingJob({ status: "retryable", attempts: 1, claimOwner: "worker-b" }),
        );
        const held = yield* db.getSettlementJob("job-claim-1");
        expect(held?.status).toBe("retryable");
        expect(held?.claimOwner).toBe("worker-a");
        expect(held?.claimExpiresAt).toBe(NOW + 300_000);
      }),
    );
  });
});

function makeRig() {
  let walletTokens = 1_000_000n;
  let solBalance = 0n;
  let quoteCalls = 0;
  const submits: bigint[] = [];
  const adapter: AdapterApi = makeAdapter(
    {},
    {
      getTokenPrices: () => Effect.succeed({ [MEME_MINT]: 1, [SOL_MINT]: 100 }),
      getTokenDecimals: () => Effect.succeed(6),
      getTokenBalance: () => Effect.succeed(walletTokens),
      getNativeSolBalance: () => Effect.succeed(solBalance),
      quoteSwap: ({ inputMint, outputMint, amountAtomic, slippageBps }) =>
        Effect.sync(() => {
          quoteCalls += 1;
          return {
            request: { inputMint, outputMint, amountAtomic, slippageBps },
            outAmountAtomic: 500_000_000n,
            minimumOutAmountAtomic: 1n,
            priceImpactBps: 1,
            quotedAt: 1,
            route: [{ inputMint, outputMint }],
            rawQuote: {},
          };
        }),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "versioned" as const,
          preparedAt: 1,
        }),
      simulateSwap: () =>
        Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
      submitSwap: (prepared) =>
        Effect.sync(() => {
          walletTokens -= prepared.quote.request.amountAtomic;
          solBalance += prepared.quote.outAmountAtomic;
          submits.push(prepared.quote.request.amountAtomic);
          return `sig-claim-${submits.length}`;
        }),
    },
  );
  return {
    adapter,
    submits,
    quoteCalls: () => quoteCalls,
    setWalletTokens: (value: bigint) => {
      walletTokens = value;
    },
  };
}

function processJobs(
  adapter: AdapterApi,
  db: DbApi,
  jobs: ReadonlyArray<SettlementJobRecord>,
  now: number,
) {
  return processSettlementJobs({
    adapter,
    db,
    jobs,
    mode: "live",
    now,
    maxSwapSlippageBps: 50,
    solPriceUsd: 100,
  });
}

describe("processSettlementJobs claim fencing (real SQLite)", () => {
  it("a job claimed by another worker is skipped with zero quotes/submits until released", async () => {
    const rig = makeRig();
    await withDb((db) =>
      Effect.gen(function* () {
        const job = pendingJob();
        yield* db.saveSettlementJob(job);
        const rivalClaim = yield* db.claimSettlementJob!({
          id: job.id,
          owner: "other-worker",
          now: NOW,
          leaseExpiresAt: NOW + 300_000,
        });
        expect(rivalClaim).toBe(true);
        const skipped = yield* processJobs(rig.adapter, db, [job], NOW + 1_000);
        const heldRow = yield* db.getSettlementJob(job.id);
        expect(rig.quoteCalls()).toBe(0);
        expect(rig.submits).toHaveLength(0);
        expect(skipped[0]?.status).toBe("pending");
        expect(heldRow?.status).toBe("pending");
        expect(heldRow?.claimOwner).toBe("other-worker");

        yield* db.releaseSettlementJobClaim!({ id: job.id, owner: "other-worker" });
        const loaded = yield* db.listSettlementJobs(WALLET, AGENT);
        const processed = yield* processJobs(rig.adapter, db, loaded, NOW + 2_000);
        const doneRow = yield* db.getSettlementJob(job.id);
        expect(rig.submits).toEqual([1_000_000n]);
        expect(processed[0]?.status).toBe("confirmed");
        expect(doneRow?.status).toBe("confirmed");
        expect(doneRow?.claimOwner ?? null).toBeNull();
      }),
    );
  });

  it("a crashed worker's lease expires and the next cycle submits exactly once", async () => {
    const rig = makeRig();
    await withDb((db) =>
      Effect.gen(function* () {
        const job = pendingJob();
        yield* db.saveSettlementJob(job);
        // Simulate a worker that claimed and died before quoting.
        yield* db.claimSettlementJob!({
          id: job.id,
          owner: "crashed-worker",
          now: NOW,
          leaseExpiresAt: NOW + 300_000,
        });
        yield* processJobs(rig.adapter, db, [job], NOW + 60_000);
        expect(rig.submits).toHaveLength(0);
        const afterExpiry = yield* processJobs(rig.adapter, db, [job], NOW + 300_000);
        const row = yield* db.getSettlementJob(job.id);
        expect(rig.submits).toEqual([1_000_000n]);
        expect(afterExpiry[0]?.status).toBe("confirmed");
        expect(row?.status).toBe("confirmed");
      }),
    );
  });

  it("a confirmed complete job is never re-claimed or re-submitted from a stale snapshot", async () => {
    const rig = makeRig();
    await withDb((db) =>
      Effect.gen(function* () {
        const job = pendingJob();
        yield* db.saveSettlementJob(job);
        const first = yield* processJobs(rig.adapter, db, [job], NOW);
        const confirmedRow = yield* db.getSettlementJob(job.id);
        expect(first[0]?.status).toBe("confirmed");
        expect(rig.submits).toHaveLength(1);
        // Another inflow makes the wallet hold the full chunk again.
        rig.setWalletTokens(1_000_000n);
        // A stale worker holding the pre-settlement pending snapshot reloads
        // the same due job and tries to process it again.
        yield* processJobs(rig.adapter, db, [job], NOW + 1_000);
        const row = yield* db.getSettlementJob(job.id);
        expect(rig.submits).toHaveLength(1);
        expect(row?.status).toBe("confirmed");
        expect(row?.outputUsd).toBe(confirmedRow?.outputUsd);
      }),
    );
  });

  it("losing the claim before broadcast fences the submit and hands the job back untouched", async () => {
    const rig = makeRig();
    await withDb((db) =>
      Effect.gen(function* () {
        const job = pendingJob();
        yield* db.saveSettlementJob(job);
        let claimCalls = 0;
        const realDb = db;
        // Entry claim delegates to the real DB; the pre-submit renew (second
        // call) reports a lost lease, as if a successor stole it mid-quote.
        const fencedDb: DbApi = {
          ...realDb,
          claimSettlementJob: (input) => {
            claimCalls += 1;
            return claimCalls === 1 ? realDb.claimSettlementJob!(input) : Effect.succeed(false);
          },
        };
        const result = yield* processJobs(rig.adapter, fencedDb, [job], NOW);
        const row = yield* db.getSettlementJob(job.id);
        expect(rig.quoteCalls()).toBeGreaterThan(0);
        expect(rig.submits).toHaveLength(0);
        expect(result[0]?.status).toBe("pending");
        expect(row?.status).toBe("pending");
        expect(row?.attempts).toBe(0);
        expect(row?.txSignature ?? null).toBeNull();
      }),
    );
  });
});
