/**
 * Real-SQLite regression guard for orphan-settlement revival persistence.
 *
 * Ways this can fail:
 *  - a signature-less terminal row swept for revival is never updated in
 *    SQLite because the writer uses INSERT OR IGNORE on the existing id and
 *    masks the false result with Effect.as(true) — the PR #1100 zombie loop;
 *  - the revived row keeps a stale createdAt/expiresAt or error, so the next
 *    cycle re-sweeps the same mint forever;
 *  - a revival overwrites a row that is signed, already credited, or
 *    concurrently transitioned to active/confirmed;
 *  - a duplicate brand-new orphan job (INSERT OR IGNORE false) is falsely
 *    returned as persisted;
 *  - the in-memory cycle list keeps both the stale terminal row and the
 *    revived pending row under the same id.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import type { SettlementJobRecord } from "../engine/types.js";
import {
  mergePersistedOrphanJobs,
  persistSweptSettlementJobs,
  sweepOrphanSettlements,
} from "../engine/autonomous-runtime.js";
import { makeAdapter, makeDb } from "./helpers.js";

const WALLET = "wallet-orphan-revival";
const AGENT = "primary";
const MINT = "MintOrphanRevival111111111111111111111111111";
const AMOUNT = "1000000";
const AMOUNT_ATOMIC = 1_000_000n;
const NOW = 10_000;
const MAX_PENDING_MS = 60_000;
const DUST_USD = 0.1;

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
        Effect.succeed(Object.fromEntries(mints.map((mint) => [mint, 1]))),
    },
  );
}

function holdingMap(): ReadonlyMap<
  string,
  { readonly amountAtomic: bigint; readonly decimals: number }
> {
  return new Map([[MINT, { amountAtomic: AMOUNT_ATOMIC, decimals: 6 }]]);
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
          yield* db.saveSettlementJob(
            job({
              id: terminalId,
              status: "terminal",
              attempts: 1,
              txSignature: null,
              confirmedOutputAtomic: null,
              expiresAt: 1_000,
              error: "Jupiter quote failed: 400",
              createdAt: 1,
              updatedAt: 1,
            }),
          );
          const swept = yield* sweepOrphanSettlements({
            adapter: makeSweepAdapter(holdingMap()),
            db,
            walletAddress: WALLET,
            agentInstanceId: AGENT,
            settlementMaxPendingMs: MAX_PENDING_MS,
            settlementDustUsd: DUST_USD,
            now: NOW,
          });
          expect(swept).toHaveLength(1);
          expect(swept[0]).toMatchObject({
            id: terminalId,
            status: "pending",
            attempts: 2,
            amountAtomic: AMOUNT,
            error: null,
            createdAt: NOW,
            updatedAt: NOW,
            expiresAt: NOW + MAX_PENDING_MS,
          });
          expect(swept[0]!.nextRetryAt).toBeGreaterThan(NOW);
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
      });

      // Reopen the SQLite file for the next cycle: the revived pending row is
      // durable and now owns the mint, so the sweep must not create/revive a
      // duplicate (the zombie loop is gone).
      const cycle2 = await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* DbService;
          const before = yield* db.listSettlementJobs(WALLET, AGENT);
          const swept = yield* sweepOrphanSettlements({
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
        const swept = yield* sweepOrphanSettlements({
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
        expect(swept[0]).toMatchObject({ id, status: "pending", attempts: 2 });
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
        job({ id: "revived-fallback", status: "pending", attempts: 2 }),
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
        job({ id: "revived-rejected", status: "pending", attempts: 2 }),
        job({ id: "revived-error", status: "pending", attempts: 2 }),
      ]),
    );

    expect(persisted).toEqual([]);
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
