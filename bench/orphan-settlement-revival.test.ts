/**
 * Real-SQLite regression guard for orphan-settlement revival persistence and
 * finalized-terminal recovery.
 *
 * Ways this can fail:
 *  - a signature-less terminal row swept for revival is never updated in
 *    SQLite because the writer uses INSERT OR IGNORE on the existing id and
 *    masks the false result with Effect.as(true) — the PR #1100 zombie loop;
 *  - the revived row keeps a stale createdAt/expiresAt or error, so the next
 *    cycle re-sweeps the same mint forever;
 *  - the revived row keeps the prior generation's finalized_at /
 *    realized_pnl_usd, so the recovered sale can never re-finalize or update
 *    positions.realized_pnl_usd (live 2027/PCT/Pilly/LEAN rows);
 *  - a multi-job group with an already-finalized sibling + a revived confirmed
 *    remainder trips the unfinalized-only latch instead of re-finalizing;
 *  - a revival overwrites a row that is signed, already credited, or
 *    concurrently transitioned to active/confirmed;
 *  - a duplicate brand-new orphan job (INSERT OR IGNORE false) is falsely
 *    returned as persisted;
 *  - the in-memory cycle list keeps both the stale terminal row and the
 *    revived pending row under the same id.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbLive } from "../engine/db-service.js";
import { DbService, type AdapterApi, type DbApi } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import {
  mergePersistedOrphanJobs,
  persistSweptSettlementJobs,
  processSettlementJobs,
  sweepOrphanSettlementPlans,
} from "../engine/autonomous-runtime.js";
import { auditRows, readClosedPositions } from "../engine/pnl-audit.js";
import { SOL_MINT } from "../engine/constants.js";
import { makeAdapter, makeDb, makePosition } from "./helpers.js";

const WALLET = "wallet-orphan-revival";
const AGENT = "primary";
const MINT = "MintOrphanRevival111111111111111111111111111";
const MINT_REMAINDER = "MintOrphanRemainder11111111111111111111111";
const POOL = "PoolOrphanRevival111111111111111111111111111";
const POSITION_ID = "pos-recovery";
const AMOUNT = "1000000";
const AMOUNT_ATOMIC = 1_000_000n;
const NOW = 10_000;
const PROCESS_NOW = 20_000;
const MAX_PENDING_MS = 60_000;
const DUST_USD = 0.1;
const SOL_PRICE = 100;
const MEME_PRICE = 1;
const DECIMALS = 6;

function job(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-orphan-1",
    walletAddress: WALLET,
    agentInstanceId: AGENT,
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: MINT,
    amountAtomic: AMOUNT,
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
    expiresAt: NOW + MAX_PENDING_MS,
    error: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeSweepAdapter(
  holdings: ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
) {
  return makeAdapter(
    {},
    {
      hasWallet: () => true,
      getWalletHoldings: () => Effect.succeed(holdings),
      getPoolState: () => Effect.fail(new Error("pool unavailable")),
      getTokenPrices: (mints: readonly string[]) =>
        Effect.succeed(
          Object.fromEntries(
            mints.map((mint) => [mint, mint === SOL_MINT ? SOL_PRICE : MEME_PRICE]),
          ),
        ),
    },
  );
}

function holdingMap(): ReadonlyMap<
  string,
  { readonly amountAtomic: bigint; readonly decimals: number }
> {
  return new Map([[MINT, { amountAtomic: AMOUNT_ATOMIC, decimals: 6 }]]);
}

/** Real-shape swap adapter for settlement processing: quotes 90% of spot. */
function makeProcessingAdapter(
  holdings: Map<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
) {
  let nativeSolLamports = 0n;
  let submits = 0;
  return makeAdapter(
    {},
    {
      hasWallet: () => true,
      getWalletHoldings: () => Effect.succeed(holdings),
      getPoolState: () => Effect.fail(new Error("pool unavailable")),
      getTokenPrices: (mints: readonly string[]) =>
        Effect.succeed(
          Object.fromEntries(
            mints.map((mint) => [mint, mint === SOL_MINT ? SOL_PRICE : MEME_PRICE]),
          ),
        ),
      getTokenDecimals: () => Effect.succeed(DECIMALS),
      getTokenBalance: (mint: string) => Effect.succeed(holdings.get(mint)?.amountAtomic ?? 0n),
      getNativeSolBalance: () => Effect.sync(() => nativeSolLamports),
      quoteSwap: (request) =>
        Effect.sync(() => {
          const spotUsd =
            (Number(request.amountAtomic) / 10 ** DECIMALS) *
            (request.inputMint === SOL_MINT ? SOL_PRICE : MEME_PRICE);
          const outAmountAtomic = BigInt(Math.round(((spotUsd * 0.9) / SOL_PRICE) * 1e9));
          return {
            request,
            outAmountAtomic,
            minimumOutAmountAtomic: outAmountAtomic,
            priceImpactBps: 0,
            quotedAt: 1,
            route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
            rawQuote: {},
          };
        }),
      prepareSwap: (quote) =>
        Effect.succeed({
          quote,
          transactionBase64: "prepared",
          transactionFormat: "legacy" as const,
          preparedAt: 1,
        }),
      simulateSwap: () =>
        Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null }),
      submitSwap: (prepared, onBroadcast) =>
        Effect.gen(function* () {
          const signature = `sig-${submits + 1}`;
          if (onBroadcast) yield* onBroadcast(signature);
          const amount = prepared.quote.request.amountAtomic;
          const current = holdings.get(prepared.quote.request.inputMint)?.amountAtomic ?? 0n;
          holdings.set(prepared.quote.request.inputMint, {
            amountAtomic: current - amount,
            decimals: DECIMALS,
          });
          nativeSolLamports += prepared.quote.outAmountAtomic;
          submits += 1;
          return signature;
        }),
    },
  );
}

function recoveryPosition(overrides: Parameters<typeof makePosition>[0] = {}) {
  return makePosition({
    positionId: POSITION_ID,
    positionPubKey: "pos-recovery-pubkey",
    poolAddress: POOL,
    depositedUsd: 100,
    currentValueUsd: 100,
    cumulativeFeesClaimedUsd: 0,
    cumulativeRewardsClaimedUsd: 0,
    entryOverheadUsd: 3,
    entrySolPriceUsd: SOL_PRICE,
    realizedPnlUsd: -5,
    realizedPnlSol: -0.05,
    settlementCloseSolProceedsUsd: null,
    settlementDirectLegProceedsUsd: 0,
    timestamp: 1_000,
    lastFeeClaimAt: 0,
    ...overrides,
  });
}

function seedExitEvent(db: DbApi) {
  return db.savePositionEvent({
    id: "exit-recovery",
    poolAddress: POOL,
    positionPubKey: "pos-recovery-pubkey",
    positionId: POSITION_ID,
    event: "EXIT",
    valueUsd: 95,
    feesUsd: 0,
    price: SOL_PRICE,
    metadata: { modeledCostsUsd: 0, realizedPnlUsd: -5 },
    createdAt: 1_500,
  });
}

function processJobs(
  adapter: AdapterApi,
  db: DbApi,
  jobs: ReadonlyArray<SettlementJobRecord>,
  now = PROCESS_NOW,
) {
  return processSettlementJobs({
    adapter,
    db,
    jobs,
    mode: "live",
    now,
    maxSwapSlippageBps: 50,
    liveCloseTxCostUsd: 0,
    liveClaimTxCostUsd: 0,
    solPriceUsd: SOL_PRICE,
  });
}

function adjustmentsFor(events: ReadonlyArray<{ readonly metadata: string | null }>) {
  return events.filter(
    (event) => event.metadata !== null && event.metadata.includes("settlement_actualized"),
  );
}

describe("orphan settlement revival persistence (real SQLite)", () => {
  it("revives a signature-less terminal row in SQLite and does not re-sweep it next cycle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-orphan-revival-"));
    const dbPath = join(dir, "prism.db");
    const terminalId = `exit:pos-1:${MINT}:${AMOUNT}`;
    try {
      const cycle1 = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
          );
          yield* db.saveSettlementJob(
            job({
              id: terminalId,
              status: "terminal",
              attempts: 1,
              txSignature: null,
              confirmedOutputAtomic: null,
              finalizedAt: 5_000,
              realizedPnlUsd: -5,
              expiresAt: 1_000,
              error: "Jupiter quote failed: 400",
              createdAt: 1,
              updatedAt: 1,
            }),
          );
          const swept = yield* sweepOrphanSettlementPlans({
            adapter: makeSweepAdapter(holdingMap()),
            db,
            walletAddress: WALLET,
            agentInstanceId: AGENT,
            settlementMaxPendingMs: MAX_PENDING_MS,
            settlementDustUsd: DUST_USD,
            now: NOW,
          });
          expect(swept).toHaveLength(1);
          expect(swept[0]!.mode).toBe("revive");
          expect(swept[0]!.job).toMatchObject({
            id: terminalId,
            status: "pending",
            attempts: 2,
            amountAtomic: AMOUNT,
            finalizedAt: null,
            realizedPnlUsd: null,
            error: null,
            createdAt: NOW,
            updatedAt: NOW,
            expiresAt: NOW + MAX_PENDING_MS,
          });
          expect(swept[0]!.job.nextRetryAt).toBeGreaterThan(NOW);
          const persisted = yield* persistSweptSettlementJobs(db, swept);
          const stored = yield* db.getSettlementJob(terminalId);
          const listed = yield* db.listSettlementJobs(WALLET, AGENT);
          yield* db.closeCleanly?.() ?? Effect.void;
          return { persistedIds: persisted.map((row) => row.id), stored, listed };
        }).pipe(Effect.provide(DbLive(dbPath))),
      );

      expect(cycle1.persistedIds).toEqual([terminalId]);
      expect(cycle1.stored).toMatchObject({
        id: terminalId,
        status: "pending",
        attempts: 2,
        finalizedAt: null,
        realizedPnlUsd: null,
        error: null,
        createdAt: NOW,
        updatedAt: NOW,
        expiresAt: NOW + MAX_PENDING_MS,
        txSignature: null,
        confirmedOutputAtomic: null,
      });
      expect(cycle1.stored?.nextRetryAt).toBeGreaterThan(NOW);
      expect(cycle1.listed).toHaveLength(1);
      expect(cycle1.listed[0]).toMatchObject({
        id: terminalId,
        status: "pending",
        attempts: 2,
        finalizedAt: null,
        realizedPnlUsd: null,
      });

      // Reopen the SQLite file for the next cycle: the revived pending row is
      // durable and now owns the mint, so the sweep must not create/revive a
      // duplicate (the zombie loop is gone).
      const cycle2 = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
          );
          const before = yield* db.listSettlementJobs(WALLET, AGENT);
          const swept = yield* sweepOrphanSettlementPlans({
            adapter: makeSweepAdapter(holdingMap()),
            db,
            walletAddress: WALLET,
            agentInstanceId: AGENT,
            settlementMaxPendingMs: MAX_PENDING_MS,
            settlementDustUsd: DUST_USD,
            now: NOW + 5_000,
          });
          const persisted = yield* persistSweptSettlementJobs(db, swept);
          const after = yield* db.listSettlementJobs(WALLET, AGENT);
          yield* db.closeCleanly?.() ?? Effect.void;
          return { before, swept, persisted, after };
        }).pipe(Effect.provide(DbLive(dbPath))),
      );

      expect(cycle2.before).toHaveLength(1);
      expect(cycle2.before[0]).toMatchObject({ id: terminalId, status: "pending", attempts: 2 });
      expect(cycle2.swept).toEqual([]);
      expect(cycle2.persisted).toEqual([]);
      expect(cycle2.after).toHaveLength(1);
      expect(cycle2.after[0]).toMatchObject({ id: terminalId, status: "pending", attempts: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to revive terminal rows with a txSignature or confirmed output", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        const signed = job({
          id: "signed-terminal",
          status: "terminal",
          attempts: 1,
          txSignature: "dead-sig",
          error: "Swap signature not found until expiry",
        });
        const credited = job({
          id: "credited-terminal",
          status: "terminal",
          attempts: 1,
          confirmedOutputAtomic: "500000",
          error: "old error",
        });
        yield* db.saveSettlementJob(signed);
        yield* db.saveSettlementJob(credited);
        const revivedSigned = yield* db.reviveTerminalSettlementJob!(
          job({ ...signed, status: "pending", attempts: 2, error: null }),
        );
        const revivedCredited = yield* db.reviveTerminalSettlementJob!(
          job({ ...credited, status: "pending", attempts: 2, error: null }),
        );
        const missing = yield* db.reviveTerminalSettlementJob!(
          job({ id: "missing-row", status: "pending", attempts: 2 }),
        );
        const signedAfter = yield* db.getSettlementJob("signed-terminal");
        const creditedAfter = yield* db.getSettlementJob("credited-terminal");
        return { revivedSigned, revivedCredited, missing, signedAfter, creditedAfter };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    expect(result.revivedSigned).toBe(false);
    expect(result.revivedCredited).toBe(false);
    expect(result.missing).toBe(false);
    expect(result.signedAfter).toMatchObject({
      status: "terminal",
      attempts: 1,
      txSignature: "dead-sig",
      error: "Swap signature not found until expiry",
    });
    expect(result.creditedAfter).toMatchObject({
      status: "terminal",
      attempts: 1,
      confirmedOutputAtomic: "500000",
      error: "old error",
    });
  });

  it("refuses to overwrite rows that concurrently left terminal", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        const statuses = ["confirmed", "pending", "prepared", "retryable"] as const;
        const outcomes: boolean[] = [];
        for (const status of statuses) {
          const id = `race-${status}`;
          yield* db.saveSettlementJob(job({ id, status, attempts: 1 }));
          outcomes.push(
            yield* db.reviveTerminalSettlementJob!(
              job({ id, status: "pending", attempts: 2, error: null }),
            ),
          );
        }
        const rows = yield* db.listSettlementJobs(WALLET, AGENT);
        return { outcomes, rows };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    expect(result.outcomes).toEqual([false, false, false, false]);
    expect(result.rows.map((row) => row.status)).toEqual([
      "confirmed",
      "pending",
      "prepared",
      "retryable",
    ]);
    expect(result.rows.every((row) => row.attempts === 1)).toBe(true);
  });

  it("sweep + persist never overwrites a row that became confirmed between list and revival", async () => {
    const id = `exit:race:${MINT}:${AMOUNT}`;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        // Another worker already confirmed the row in SQLite.
        yield* db.saveSettlementJob(
          job({
            id,
            status: "confirmed",
            attempts: 1,
            txSignature: "confirmed-sig",
            confirmedOutputAtomic: "900",
            outputUsd: 9,
            createdAt: 1,
            updatedAt: 5,
          }),
        );
        // The sweep starts from a stale terminal snapshot (pre-confirm list).
        const staleTerminal = job({
          id,
          status: "terminal",
          attempts: 1,
          txSignature: null,
          confirmedOutputAtomic: null,
          createdAt: 1,
          updatedAt: 1,
          error: "old error",
        });
        const swept = yield* sweepOrphanSettlementPlans({
          adapter: makeSweepAdapter(holdingMap()),
          db,
          walletAddress: WALLET,
          agentInstanceId: AGENT,
          settlementMaxPendingMs: MAX_PENDING_MS,
          settlementDustUsd: DUST_USD,
          now: NOW,
          existingJobs: [staleTerminal],
        });
        expect(swept).toHaveLength(1);
        expect(swept[0]!.mode).toBe("revive");
        expect(swept[0]!.job).toMatchObject({ id, status: "pending", attempts: 2 });
        const persisted = yield* persistSweptSettlementJobs(db, swept);
        const stored = yield* db.getSettlementJob(id);
        return { persistedIds: persisted.map((row) => row.id), stored };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    expect(result.persistedIds).toEqual([]);
    expect(result.stored).toMatchObject({
      id,
      status: "confirmed",
      attempts: 1,
      txSignature: "confirmed-sig",
      confirmedOutputAtomic: "900",
      outputUsd: 9,
    });
  });

  it("clears a stale claim lease when reviving a terminal row", async () => {
    const id = "lease-terminal";
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        yield* db.saveSettlementJob(job({ id, status: "pending", attempts: 0 }));
        yield* db.claimSettlementJob!({
          id,
          owner: "worker-a",
          now: NOW,
          leaseExpiresAt: NOW + 60_000,
        });
        // Terminalize the claimed row; saveSettlementJob never writes claim fields.
        yield* db.saveSettlementJob(
          job({
            id,
            status: "terminal",
            attempts: 1,
            txSignature: null,
            confirmedOutputAtomic: null,
            error: "dead",
            createdAt: 1,
            updatedAt: 1,
          }),
        );
        const revived = yield* db.reviveTerminalSettlementJob!(
          job({
            id,
            status: "pending",
            attempts: 2,
            error: null,
            createdAt: NOW,
            updatedAt: NOW,
            expiresAt: NOW + MAX_PENDING_MS,
          }),
        );
        const stored = yield* db.getSettlementJob(id);
        return { revived, stored };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    expect(result.revived).toBe(true);
    expect(result.stored).toMatchObject({ status: "pending", attempts: 2, error: null });
    expect(result.stored?.claimOwner ?? null).toBeNull();
    expect(result.stored?.claimExpiresAt ?? null).toBeNull();
  });

  it("does not report a duplicate brand-new orphan job as persisted", async () => {
    const id = `orphan:unattributed:${MINT}:${AMOUNT}`;
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        const newJob = job({
          id,
          status: "pending",
          attempts: 0,
          nextRetryAt: NOW,
          createdAt: NOW,
          updatedAt: NOW,
          expiresAt: NOW + MAX_PENDING_MS,
        });
        const first = yield* persistSweptSettlementJobs(db, [newJob]);
        const second = yield* persistSweptSettlementJobs(db, [newJob]);
        const rows = yield* db.listSettlementJobs(WALLET, AGENT);
        return {
          firstIds: first.map((row) => row.id),
          secondIds: second.map((row) => row.id),
          rows,
        };
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    expect(result.firstIds).toEqual([id]);
    expect(result.secondIds).toEqual([]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ id, status: "pending", attempts: 0 });
  });
  it("recovers a finalized terminal job, re-finalizes it, and actualizes position realized PnL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-orphan-recovery-single-"));
    const dbPath = join(dir, "prism.db");
    const jobId = `exit:${POSITION_ID}:${MINT}:100000000`;
    const amountAtomic = 100_000_000n;
    try {
      const phase = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
          );
          yield* db.savePosition(recoveryPosition());
          yield* seedExitEvent(db);
          yield* db.saveSettlementJob(
            job({
              id: jobId,
              positionId: POSITION_ID,
              poolAddress: POOL,
              tokenMint: MINT,
              amountAtomic: amountAtomic.toString(),
              status: "terminal",
              attempts: 1,
              txSignature: null,
              confirmedOutputAtomic: null,
              outputUsd: null,
              executionCostUsd: null,
              finalizedAt: 5_000,
              realizedPnlUsd: -5,
              error: "old failure",
              createdAt: 1,
              updatedAt: 1,
              expiresAt: 1_000,
            }),
          );
          const holdings = new Map([[MINT, { amountAtomic, decimals: DECIMALS }]]);
          const plans = yield* sweepOrphanSettlementPlans({
            adapter: makeSweepAdapter(holdings),
            db,
            walletAddress: WALLET,
            agentInstanceId: AGENT,
            settlementMaxPendingMs: MAX_PENDING_MS,
            settlementDustUsd: DUST_USD,
            now: NOW,
          });
          expect(plans).toHaveLength(1);
          expect(plans[0]!.mode).toBe("revive");
          expect(plans[0]!.job).toMatchObject({
            id: jobId,
            status: "pending",
            attempts: 2,
            finalizedAt: null,
            realizedPnlUsd: null,
          });
          const persisted = yield* persistSweptSettlementJobs(db, plans);
          expect(persisted.map((row) => row.id)).toEqual([jobId]);
          const revived = yield* db.getSettlementJob(jobId);
          expect(revived).toMatchObject({
            id: jobId,
            status: "pending",
            attempts: 2,
            finalizedAt: null,
            realizedPnlUsd: null,
          });
          const processed = yield* processJobs(makeProcessingAdapter(holdings), db, [revived!]);
          const position = yield* db.getPosition(POSITION_ID);
          const confirmed = yield* db.getSettlementJob(jobId);
          const events = yield* db.getPositionEventsByPosition(POSITION_ID);
          const adjustments = adjustmentsFor(events);
          yield* db.closeCleanly?.() ?? Effect.void;
          return { processed, position, confirmed, adjustments };
        }).pipe(Effect.provide(DbLive(dbPath))),
      );

      // Sold 100 tokens at 90% of $1 spot = $90; deposit $100, overhead $3 →
      // real recovered realized PnL = 90 − 100 − 3 = −$13 (booked was −$5).
      expect(phase.position?.realizedPnlUsd).toBeCloseTo(-13, 8);
      expect(phase.position?.realizedPnlSol).toBeCloseTo(-0.13, 8);
      expect(phase.confirmed).toMatchObject({
        id: jobId,
        status: "confirmed",
        txSignature: "sig-1",
        confirmedOutputAtomic: "900000000",
        finalizedAt: PROCESS_NOW,
      });
      expect(phase.confirmed?.outputUsd).toBeCloseTo(90, 8);
      expect(phase.confirmed?.executionCostUsd).toBeCloseTo(10, 8);
      expect(phase.confirmed?.realizedPnlUsd).toBeCloseTo(-13, 8);
      expect(phase.adjustments).toHaveLength(1);
      expect(phase.processed.map((row) => row.id)).toEqual([jobId]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-finalizes a multi-job group with a finalized sibling and a revived remainder without double counting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-orphan-recovery-multi-"));
    const dbPath = join(dir, "prism.db");
    const job1Id = `exit:${POSITION_ID}:${MINT}:65000000`;
    const job2Id = `exit:${POSITION_ID}:${MINT_REMAINDER}:35000000`;
    const remainderAtomic = 35_000_000n;
    try {
      const phase = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
          );
          yield* db.savePosition(recoveryPosition());
          yield* seedExitEvent(db);
          // First chunk already confirmed and finalized before the remainder died.
          yield* db.saveSettlementJob(
            job({
              id: job1Id,
              positionId: POSITION_ID,
              poolAddress: POOL,
              tokenMint: MINT,
              amountAtomic: "65000000",
              status: "confirmed",
              attempts: 1,
              txSignature: "sig-confirmed-1",
              confirmedOutputAtomic: "600000000",
              outputUsd: 60,
              executionCostUsd: 5,
              finalizedAt: 5_000,
              realizedPnlUsd: -5,
              error: null,
              createdAt: 1,
              updatedAt: 5_000,
              expiresAt: 1_000_000,
            }),
          );
          // Remainder terminal row was finalized too (confirmed_output_atomic NULL).
          yield* db.saveSettlementJob(
            job({
              id: job2Id,
              positionId: POSITION_ID,
              poolAddress: POOL,
              tokenMint: MINT_REMAINDER,
              amountAtomic: remainderAtomic.toString(),
              status: "terminal",
              attempts: 1,
              txSignature: null,
              confirmedOutputAtomic: null,
              outputUsd: null,
              executionCostUsd: null,
              finalizedAt: 5_000,
              realizedPnlUsd: -5,
              error: "old failure",
              createdAt: 2,
              updatedAt: 2,
              expiresAt: 1_000,
            }),
          );
          const holdings = new Map([
            [MINT_REMAINDER, { amountAtomic: remainderAtomic, decimals: DECIMALS }],
          ]);
          const plans = yield* sweepOrphanSettlementPlans({
            adapter: makeSweepAdapter(holdings),
            db,
            walletAddress: WALLET,
            agentInstanceId: AGENT,
            settlementMaxPendingMs: MAX_PENDING_MS,
            settlementDustUsd: DUST_USD,
            now: NOW,
          });
          expect(plans).toHaveLength(1);
          expect(plans[0]!.mode).toBe("revive");
          expect(plans[0]!.job).toMatchObject({
            id: job2Id,
            status: "pending",
            attempts: 2,
            finalizedAt: null,
            realizedPnlUsd: null,
          });
          const persisted = yield* persistSweptSettlementJobs(db, plans);
          expect(persisted.map((row) => row.id)).toEqual([job2Id]);
          const revived = yield* db.getSettlementJob(job2Id);
          expect(revived).toMatchObject({
            id: job2Id,
            status: "pending",
            attempts: 2,
            finalizedAt: null,
            realizedPnlUsd: null,
          });
          const processed = yield* processJobs(makeProcessingAdapter(holdings), db, [revived!]);
          const position = yield* db.getPosition(POSITION_ID);
          const job1 = yield* db.getSettlementJob(job1Id);
          const job2 = yield* db.getSettlementJob(job2Id);
          const events = yield* db.getPositionEventsByPosition(POSITION_ID);
          const adjustments = adjustmentsFor(events);
          yield* db.closeCleanly?.() ?? Effect.void;
          return { processed, position, job1, job2, adjustments };
        }).pipe(Effect.provide(DbLive(dbPath))),
      );

      // job1 $60 (exec $5) + job2 $31.50 (exec $3.50) = $91.50 output;
      // 91.50 − deposit 100 − overhead 3 = −$11.50 (no double counting).
      const position = phase.position;
      const job1 = phase.job1;
      const job2 = phase.job2;
      expect(position).not.toBeNull();
      expect(job1).not.toBeNull();
      expect(job2).not.toBeNull();
      expect(position!.realizedPnlUsd).toBeCloseTo(-11.5, 8);
      expect(position!.realizedPnlSol).toBeCloseTo(-0.115, 8);
      expect(job1).toMatchObject({
        id: job1Id,
        status: "confirmed",
        finalizedAt: PROCESS_NOW,
      });
      expect(job1!.outputUsd).toBeCloseTo(60, 8);
      expect(job1!.executionCostUsd).toBeCloseTo(5, 8);
      expect(job1!.realizedPnlUsd).toBeCloseTo(-11.5, 8);
      expect(job2).toMatchObject({
        id: job2Id,
        status: "confirmed",
        txSignature: "sig-1",
        confirmedOutputAtomic: "315000000",
        finalizedAt: PROCESS_NOW,
      });
      expect(job2!.outputUsd).toBeCloseTo(31.5, 8);
      expect(job2!.executionCostUsd).toBeCloseTo(3.5, 8);
      expect(job2!.realizedPnlUsd).toBeCloseTo(-11.5, 8);
      expect(phase.adjustments).toHaveLength(1);
      expect(phase.adjustments[0]!.metadata).toContain(job1Id);
      expect(phase.adjustments[0]!.metadata).toContain(job2Id);
      expect(phase.processed.map((row) => row.id)).toEqual([job2Id]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("persistSweptSettlementJobs dispatch", () => {
  it("falls back to saveSettlementJob for revived jobs when the DB omits reviveTerminalSettlementJob", async () => {
    const saved: string[] = [];
    const db = makeDb({
      saveSettlementJob: (entry: SettlementJobRecord) =>
        Effect.sync(() => {
          saved.push(entry.id);
        }),
    });
    const persisted = await Effect.runPromise(
      persistSweptSettlementJobs(db, [
        {
          job: job({ id: "revived-fallback", status: "pending", attempts: 2 }),
          mode: "revive",
        },
      ]),
    );

    expect(persisted.map((entry) => entry.id)).toEqual(["revived-fallback"]);
    expect(saved).toEqual(["revived-fallback"]);
  });

  it("honors false and catches DB errors from reviveTerminalSettlementJob without falling back", async () => {
    const db = makeDb({
      reviveTerminalSettlementJob: (entry) =>
        entry.id === "revived-error"
          ? Effect.fail(new Error("SQLITE_BUSY"))
          : Effect.succeed(false),
      saveSettlementJob: () =>
        Effect.die(new Error("save fallback must not run when revive exists")),
    });
    const persisted = await Effect.runPromise(
      persistSweptSettlementJobs(db, [
        {
          job: job({ id: "revived-rejected", status: "pending", attempts: 2 }),
          mode: "revive",
        },
        {
          job: job({ id: "revived-error", status: "pending", attempts: 2 }),
          mode: "revive",
        },
      ]),
    );

    expect(persisted).toEqual([]);
  });

  it("treats bare records as create with no hidden attempts inference", async () => {
    const created: string[] = [];
    const db = makeDb({
      createSettlementJob: (entry) =>
        Effect.sync(() => {
          created.push(entry.id);
          return true;
        }),
      reviveTerminalSettlementJob: () =>
        Effect.die(new Error("bare records must never infer revive from attempts")),
    });
    const persisted = await Effect.runPromise(
      persistSweptSettlementJobs(db, [
        job({ id: "raw-high-attempts", status: "pending", attempts: 7 }),
      ]),
    );

    expect(persisted.map((entry) => entry.id)).toEqual(["raw-high-attempts"]);
    expect(created).toEqual(["raw-high-attempts"]);
  });
});

describe("fee-conversion lineage (F4)", () => {
  const sweepInput = (
    db: DbApi,
    holdings: ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
    now = NOW,
  ) => ({
    adapter: makeSweepAdapter(holdings),
    db,
    walletAddress: WALLET,
    agentInstanceId: AGENT,
    settlementMaxPendingMs: MAX_PENDING_MS,
    settlementDustUsd: DUST_USD,
    now,
  });

  it("never sweeps inventory the fee-conversion retry queue still owns", async () => {
    const plans = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        yield* db.enqueueFeeConversionPending!({
          positionId: "pos-1",
          poolAddress: "pool-1",
          mint: MINT,
          amountAtomic: AMOUNT_ATOMIC,
          estimatedUsd: 0.98,
          error: "price impact exceeds 100bps",
          nowMs: NOW,
        });
        return yield* sweepOrphanSettlementPlans(sweepInput(db, holdingMap()));
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    // The claim already booked this $0.98 as fee income: selling it here would
    // book the same value twice (claim accrual + settlement proceeds).
    expect(plans).toEqual([]);
  });

  it("still sweeps the wallet excess above the reservation", async () => {
    const holdingAtomic = 1_500_000n;
    const plans = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        yield* db.enqueueFeeConversionPending!({
          positionId: "pos-1",
          poolAddress: "pool-1",
          mint: MINT,
          amountAtomic: AMOUNT_ATOMIC,
          estimatedUsd: 0.98,
          error: "price impact exceeds 100bps",
          nowMs: NOW,
        });
        return yield* sweepOrphanSettlementPlans(
          sweepInput(db, new Map([[MINT, { amountAtomic: holdingAtomic, decimals: DECIMALS }]])),
        );
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    // A stale reservation must never strand recoverable value: only the part
    // the queue owns is reserved, the excess is genuine orphan proceeds.
    expect(plans).toHaveLength(1);
    expect(plans[0]!.mode).toBe("create");
    expect(plans[0]!.job.amountAtomic).toBe("500000");
    expect(plans[0]!.job.tokenMint).toBe(MINT);
  });

  it("sweeps terminal conversion inventory (the retry budget is spent)", async () => {
    const plans = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
        );
        const queued = yield* db.enqueueFeeConversionPending!({
          positionId: "pos-1",
          poolAddress: "pool-1",
          mint: MINT,
          amountAtomic: AMOUNT_ATOMIC,
          estimatedUsd: 0.98,
          error: "price impact exceeds 100bps",
          nowMs: NOW,
        });
        for (let attempt = 0; attempt < queued.maxAttempts; attempt += 1) {
          yield* db.recordFeeConversionAttempt!({
            id: queued.id,
            nowMs: NOW,
            outcome: { kind: "failed", error: "price impact exceeds 100bps" },
          });
        }
        const terminal = yield* db.listFeeConversionPending!();
        expect(terminal[0]?.status).toBe("terminal");
        return yield* sweepOrphanSettlementPlans(sweepInput(db, holdingMap()));
      }).pipe(Effect.provide(DbLive(":memory:"))),
    );

    // Terminal inventory is unaccounted (nothing will convert it), so the
    // sweep recovers it and the settlement finalizer replaces the accrual.
    expect(plans).toHaveLength(1);
    expect(plans[0]!.job.tokenMint).toBe(MINT);
  });

  it("defers the whole sweep when the fee-conversion queue is unreadable", async () => {
    const db = makeDb({
      getAllPositions: () => Effect.succeed([]),
      listSettlementJobs: () => Effect.succeed([]),
      getClosedPositionsSince: () => Effect.succeed([]),
      listFeeConversionPending: () => Effect.fail(new Error("SQLITE_BUSY")),
    });
    const plans = await Effect.runPromise(
      sweepOrphanSettlementPlans({
        adapter: makeSweepAdapter(holdingMap()),
        db,
        walletAddress: WALLET,
        agentInstanceId: AGENT,
        settlementMaxPendingMs: MAX_PENDING_MS,
        settlementDustUsd: DUST_USD,
        now: NOW,
      }),
    );
    // Reservation unknown ⇒ defer, never sweep on an empty assumption.
    expect(plans).toEqual([]);
  });

  it("replaces a terminal claim-time accrual with the orphan sale instead of double counting", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-orphan-lineage-"));
    const dbPath = join(dir, "prism.db");
    const normalJobId = `exit:${POSITION_ID}:${MINT}:180`;
    const lineageJobId = `orphan:${POSITION_ID}:${MINT}:${AMOUNT}`;
    const BOOKED_FEE_USD = 0.98;
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({ positionId: "pos-1", poolAddress: "pool-1", positionPubKey: "pos-1" }),
          );
          // Production shape: a $0.98 claimed-fee leg whose conversion died,
          // on a position closed in the same mint+pool, whose wallet balance
          // the orphan sweep then recovered.
          yield* db.savePosition(
            makePosition({
              positionId: POSITION_ID,
              positionPubKey: "pos-recovery-pubkey",
              poolAddress: POOL,
              depositedUsd: 20,
              currentValueUsd: 20,
              cumulativeFeesClaimedUsd: BOOKED_FEE_USD,
              cumulativeRewardsClaimedUsd: 0,
              entryOverheadUsd: 3,
              entrySolPriceUsd: SOL_PRICE,
              realizedPnlUsd: -5,
              realizedPnlSol: -0.05,
              settlementCloseSolProceedsUsd: null,
              settlementDirectLegProceedsUsd: 0,
              timestamp: 1_000,
              lastFeeClaimAt: 0,
            }),
          );
          yield* db.savePositionEvent({
            id: "exit-lineage",
            poolAddress: POOL,
            positionPubKey: "pos-recovery-pubkey",
            positionId: POSITION_ID,
            event: "EXIT",
            valueUsd: 16,
            feesUsd: 0,
            price: SOL_PRICE,
            metadata: { modeledCostsUsd: 0, realizedPnlUsd: -5, exitSolPriceUsd: SOL_PRICE },
            createdAt: 1_500,
          });
          const queued = yield* db.enqueueFeeConversionPending!({
            positionId: POSITION_ID,
            poolAddress: POOL,
            mint: MINT,
            amountAtomic: AMOUNT_ATOMIC,
            estimatedUsd: BOOKED_FEE_USD,
            error: "price impact exceeds 100bps",
            nowMs: 1_600,
          });
          for (let attempt = 0; attempt < queued.maxAttempts; attempt += 1) {
            yield* db.recordFeeConversionAttempt!({
              id: queued.id,
              nowMs: 1_600,
              outcome: { kind: "failed", error: "price impact exceeds 100bps" },
            });
          }
          // The position's own leg sale: $18 output, $19 pre-swap gross.
          yield* db.saveSettlementJob(
            job({
              id: normalJobId,
              positionId: POSITION_ID,
              poolAddress: POOL,
              tokenMint: MINT,
              amountAtomic: "18000000",
              status: "confirmed",
              attempts: 1,
              txSignature: "sig-normal",
              confirmedOutputAtomic: "180000000",
              outputUsd: 18,
              executionCostUsd: 1,
              createdAt: 2_000,
              updatedAt: 2_000,
              expiresAt: NOW + MAX_PENDING_MS,
            }),
          );
          // The recovered fee inventory sells at 90% of $1 spot: $0.90 out,
          // $1.00 pre-swap gross — the same inventory the claim booked at $0.98.
          yield* db.saveSettlementJob(
            job({
              id: lineageJobId,
              positionId: POSITION_ID,
              poolAddress: POOL,
              tokenMint: MINT,
              amountAtomic: AMOUNT,
              status: "pending",
              attempts: 0,
              outputUsd: null,
              executionCostUsd: null,
              createdAt: 2_000,
              updatedAt: 2_000,
              expiresAt: NOW + MAX_PENDING_MS,
            }),
          );
          const holdings = new Map([[MINT, { amountAtomic: AMOUNT_ATOMIC, decimals: DECIMALS }]]);
          const listed = yield* db.listSettlementJobs(WALLET, AGENT);
          yield* processJobs(makeProcessingAdapter(holdings), db, listed);
          const position = yield* db.getPosition(POSITION_ID);
          const jobs = yield* db.listSettlementJobs(WALLET, AGENT);
          const pending = yield* db.listFeeConversionPending!();
          const events = yield* db.getPositionEventsByPosition(POSITION_ID);
          // Refinalize replay: the debit must never apply twice.
          const replay = yield* db.listSettlementJobs(WALLET, AGENT);
          yield* processJobs(makeProcessingAdapter(holdings), db, replay);
          const afterReplay = yield* db.getPosition(POSITION_ID);
          const pendingAfterReplay = yield* db.listFeeConversionPending!();
          yield* db.closeCleanly?.() ?? Effect.void;
          return { position, jobs, pending, events, afterReplay, pendingAfterReplay };
        }).pipe(Effect.provide(DbLive(dbPath))),
      );

      // Group realized = 18 + 0.90 output + 1.10 execution cost − deposit 20 −
      // overhead 3 − settlement cost 1.10 = −$4.10. The pre-fix figure was
      // −$3.12: the $0.98 claim accrual counted on top of the $1.00 sale.
      const position = result.position;
      expect(position).not.toBeNull();
      expect(position!.realizedPnlUsd).toBeCloseTo(-4.1, 8);
      expect(position!.realizedPnlUsd).not.toBeCloseTo(-3.12, 2);
      // The replaced accrual left the ledger in the same transaction.
      expect(position!.cumulativeFeesClaimedUsd).toBeCloseTo(0, 8);

      const lineageJob = result.jobs.find((entry) => entry.id === lineageJobId);
      expect(lineageJob).toMatchObject({ status: "confirmed" });
      expect(lineageJob?.outputUsd).toBeCloseTo(0.9, 8);

      // The queue row is consumed: never reserved again, never lineaged twice.
      expect(result.pending.map((row) => row.status)).toEqual(["converted"]);
      expect(result.pending[0]?.amountAtomic).toBe("0");

      const exit = result.events.find((event) => event.event === "EXIT");
      expect(exit?.metadata).toContain("feeConversionLineage");
      expect(exit?.metadata).toContain(String(BOOKED_FEE_USD));

      // Replay is a no-op: same realized, same fee total, still consumed.
      expect(result.afterReplay?.realizedPnlUsd).toBeCloseTo(-4.1, 8);
      expect(result.afterReplay?.cumulativeFeesClaimedUsd).toBeCloseTo(0, 8);
      expect(result.pendingAfterReplay.map((row) => row.status)).toEqual(["converted"]);

      // The auditor re-derives the same figure from the stored legs (no drift)
      // and segregates the row as actualized-residual with its replaced accrual
      // and the sale excess visible instead of a tautological zero drift.
      const raw = new Database(dbPath, { readonly: true });
      try {
        const rows = readClosedPositions(raw);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.feeConversionLineageUsd).toBeCloseTo(BOOKED_FEE_USD, 8);
        expect(rows[0]?.settlementSaleGrossUsd).toBeCloseTo(20, 8);
        const audit = auditRows(rows);
        expect(audit.counts).toEqual({ ok: 1, drift: 0, unpriced: 0, "rent-unaccounted": 0 });
        expect(audit.actualization).toMatchObject({
          actualizedRows: 1,
          independentlyVerifiedRows: 0,
          lineageRows: 1,
          crossCheckedRows: 1,
          crossCheckMismatches: 0,
        });
        expect(audit.actualization.lineageBookedUsd).toBeCloseTo(BOOKED_FEE_USD, 8);
        // $20 of confirmed sales against a $19 spot leg: the $1.00 of recovered
        // fee inventory is reported, not silently folded into the identity.
        expect(audit.actualization.maxSaleExcessUsd).toBeCloseTo(1, 8);
        expect(audit.findings[0]?.identitySource).toBe("actualization-residual");
      } finally {
        raw.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("debits the replaced accrual exactly once when the same finalize is applied twice", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-orphan-lineage-idem-"));
    const dbPath = join(dir, "prism.db");
    const BOOKED_FEE_USD = 0.98;
    const LIFETIME_FEES_USD = 2;
    try {
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          yield* db.savePosition(
            makePosition({
              positionId: POSITION_ID,
              positionPubKey: "pos-idem-pubkey",
              poolAddress: POOL,
              depositedUsd: 20,
              cumulativeFeesClaimedUsd: LIFETIME_FEES_USD,
              entryOverheadUsd: 3,
              realizedPnlUsd: -5,
              timestamp: 1_000,
            }),
          );
          yield* db.savePositionEvent({
            id: "exit-idem",
            poolAddress: POOL,
            positionPubKey: "pos-idem-pubkey",
            positionId: POSITION_ID,
            event: "EXIT",
            valueUsd: 16,
            feesUsd: 0,
            price: SOL_PRICE,
            metadata: { modeledCostsUsd: 0.1, realizedPnlUsd: -4.1 },
            createdAt: 1_500,
          });
          const queued = yield* db.enqueueFeeConversionPending!({
            positionId: POSITION_ID,
            poolAddress: POOL,
            mint: MINT,
            amountAtomic: AMOUNT_ATOMIC,
            estimatedUsd: BOOKED_FEE_USD,
            error: "price impact exceeds 100bps",
            nowMs: 1_600,
          });
          for (let attempt = 0; attempt < queued.maxAttempts; attempt += 1) {
            yield* db.recordFeeConversionAttempt!({
              id: queued.id,
              nowMs: 1_600,
              outcome: { kind: "failed", error: "price impact exceeds 100bps" },
            });
          }
          // Same payload twice, exactly as a re-finalize would replay it: the
          // transaction's `status = 'terminal'` fence must let the debit happen
          // only for the rows it actually consumed.
          // SAFETY: an empty array is a `ReadonlyArray<string>`; the cast only
          // pins the empty literal's element type for the finalize contract.
          const noJobs: ReadonlyArray<string> = [];
          const input = {
            positionId: POSITION_ID,
            realizedPnlUsd: -4.1,
            jobIds: noJobs,
            finalizedAt: 30_000,
            signalSnapshotId: null,
            feeConversionLineage: { pendingIds: [queued.id], bookedUsd: BOOKED_FEE_USD },
          };
          yield* db.finalizeSettlementGroup(input);
          const afterFirst = yield* db.getPosition(POSITION_ID);
          yield* db.finalizeSettlementGroup(input);
          const afterSecond = yield* db.getPosition(POSITION_ID);
          const pending = yield* db.listFeeConversionPending!();
          const events = yield* db.getPositionEventsByPosition(POSITION_ID);
          yield* db.closeCleanly?.() ?? Effect.void;
          return { afterFirst, afterSecond, pending, events };
        }).pipe(Effect.provide(DbLive(dbPath))),
      );

      // 2.00 − 0.98 = 1.02: a double debit would land at 0.04 (the MAX(0, …)
      // floor only hides a debit larger than the remaining total).
      expect(result.afterFirst?.cumulativeFeesClaimedUsd).toBeCloseTo(1.02, 8);
      expect(result.afterSecond?.cumulativeFeesClaimedUsd).toBeCloseTo(1.02, 8);
      expect(result.pending.map((row) => row.status)).toEqual(["converted"]);
      const exit = result.events.find((event) => event.event === "EXIT");
      expect(exit?.metadata).toContain('"debitedUsd":0.98');
      expect(exit?.metadata).toContain('"consumedRows":1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mergePersistedOrphanJobs", () => {
  it("replaces a stale terminal entry by id and appends new jobs without duplicates", () => {
    const terminal = job({
      id: "dead",
      status: "terminal",
      attempts: 1,
      error: "dead",
      createdAt: 1,
      updatedAt: 1,
    });
    const other = job({ id: "other", status: "pending", attempts: 0 });
    const revived = job({
      id: "dead",
      status: "pending",
      attempts: 2,
      error: null,
      createdAt: NOW,
      updatedAt: NOW,
      expiresAt: NOW + MAX_PENDING_MS,
    });
    const fresh = job({ id: "fresh", status: "pending", attempts: 0 });

    const merged = mergePersistedOrphanJobs([terminal, other], [revived, fresh]);

    expect(merged.map((row) => row.id)).toEqual(["dead", "other", "fresh"]);
    expect(merged[0]).toBe(revived);
    expect(merged[1]).toBe(other);
    expect(merged[2]).toBe(fresh);
    // Pure merge: the caller's existing list is untouched.
    expect(terminal.status).toBe("terminal");
  });

  it("returns a copy of existing entries untouched when nothing persisted", () => {
    const existing = [job({ id: "a" }), job({ id: "b" })];
    const merged = mergePersistedOrphanJobs(existing, []);
    expect(merged).toEqual(existing);
    expect(merged).not.toBe(existing);
  });
});
