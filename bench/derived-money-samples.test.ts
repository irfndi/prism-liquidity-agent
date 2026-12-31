/**
 * AX-DERIVE measurement seam: the SOL-reserve derivation reads the measured cost
 * of transactions the engine actually submitted. The bug this pins is a silent
 * one — an unwired reader leaves every sample empty, so the derivation always
 * falls back to its static floor and looks like it is working (the values are
 * valid, they are just never measured).
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService } from "../engine/services.js";
import { readSolCostSamplesSync } from "../engine/config/derived-samples.js";
import { makePosition } from "./helpers.js";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "prism-derived-money-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const ENTER_METADATA = JSON.stringify({
  txSignature: "enter-sig",
  prepReceipts: [
    { inputMint: "usdc", outputMint: "sol", txSignature: "prep-a", feeUsd: 0.004 },
    { inputMint: "sol", outputMint: "token", txSignature: "prep-b", feeUsd: 0.006 },
    // A receipt whose fee never resolved contributes nothing.
    { inputMint: "usdc", outputMint: "sol", txSignature: "prep-c", feeUsd: null },
  ],
});

describe("getMeasuredSolCostSamples — the reserve derivation has a live source", () => {
  it("returns the measured entry overheads and the per-transaction prep fees, ignoring unmeasured rows", async () => {
    const layer = DbLive(join(dir, "measured.db"));
    const samples = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolMeasuredA",
            positionId: "measured-a",
            positionPubKey: "measured-a",
            entryOverheadUsd: 1.25,
            entrySolPriceUsd: 250,
            timestamp: 1_000,
          }),
        );
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolMeasuredB",
            positionId: "measured-b",
            positionPubKey: "measured-b",
            entryOverheadUsd: null,
            entrySolPriceUsd: 250,
            timestamp: 2_000,
          }),
        );
        yield* db.savePositionEvent({
          id: "event-enter-1",
          poolAddress: "PoolMeasuredA",
          positionPubKey: "measured-a",
          positionId: "measured-a",
          event: "ENTER",
          valueUsd: null,
          feesUsd: null,
          price: null,
          metadata: ENTER_METADATA,
          createdAt: 1_000,
        });
        // A REAL cost on a row with no recorded SOL price: it cannot be
        // normalised to lamports, and the read must say so rather than let the
        // reserve's audit row claim no sample exists.
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolMeasuredC",
            positionId: "measured-c",
            positionPubKey: "measured-c",
            entryOverheadUsd: 0.5,
            entrySolPriceUsd: null,
            timestamp: 3_000,
          }),
        );
        yield* db.savePositionEvent({
          id: "event-enter-c",
          poolAddress: "PoolMeasuredC",
          positionPubKey: "measured-c",
          positionId: "measured-c",
          event: "ENTER",
          valueUsd: null,
          feesUsd: null,
          price: null,
          metadata: JSON.stringify({ prepReceipts: [{ txSignature: "prep-c", feeUsd: 0.01 }] }),
          createdAt: 3_000,
        });
        yield* db.savePositionEvent({
          id: "event-enter-2",
          poolAddress: "PoolMeasuredB",
          positionPubKey: "measured-b",
          positionId: "measured-b",
          event: "ENTER",
          valueUsd: null,
          feesUsd: null,
          price: null,
          metadata: "not json at all",
          createdAt: 2_000,
        });
        const read = db.getMeasuredSolCostSamples;
        if (read === undefined) throw new Error("reader missing");
        return yield* read.call(db, 25);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    // Normalised to lamports at each row's OWN recorded SOL price: $1.25 at
    // $250/SOL is 5,000,000 lamports, and the $0.004 / $0.006 prep fees were
    // recorded at the same $250/SOL.
    expect(samples.entryOverheadsLamports).toEqual([5_000_000]);
    expect(samples.prepTxFeesLamports).toEqual([16_000, 24_000]);
    // Both unpriceable costs are COUNTED, so the fallback reason can name them.
    expect(samples.unpricedEntryOverheads).toBe(1);
    expect(samples.unpricedPrepFees).toBe(1);
  });

  it("counts LIVE rows only: a modeled paper entry overhead is not a measured native-cost sample", async () => {
    const dbPath = join(dir, "paper-excluded.db");
    const layer = DbLive(dbPath);
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        // Live: confirmed on-chain overhead including rent. $1.35 at
        // $150/SOL = 9,000,000 lamports.
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolLiveOverhead",
            positionId: "live-overhead",
            positionPubKey: "live-overhead",
            entryOverheadUsd: 1.35,
            entrySolPriceUsd: 150,
            timestamp: 2_000,
          }),
        );
        // Paper: MODELED non-refundable fee/slippage estimate (no rent), now
        // stamped on the row by the paper executor. $0.003 would read as
        // 20,000 lamports if it leaked into a live-cost sample.
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolPaperOverhead",
            positionId: "paper-overhead",
            positionPubKey: null,
            entryOverheadUsd: 0.003,
            entrySolPriceUsd: 150,
            timestamp: 3_000,
          }),
        );
      }).pipe(Effect.provide(layer), Effect.scoped),
    );

    // The runtime Effect read and the synchronous config-load read share the
    // same predicate: only the live row's overhead is a sample.
    const runtime = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const read = db.getMeasuredSolCostSamples;
        if (read === undefined) throw new Error("reader missing");
        return yield* read.call(db, 25);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    // Lamports are integral; the USD→lamport conversion is float, so round.
    const lamports = (values: readonly number[]): number[] =>
      values.map((value) => Math.round(value));
    expect(lamports(runtime.entryOverheadsLamports)).toEqual([9_000_000]);
    expect(lamports(readSolCostSamplesSync(dbPath, 25).entryOverheadsLamports)).toEqual([
      9_000_000,
    ]);
  });

  it("does not let recent receipt-less ENTER rows starve an older measured prep fee", async () => {
    const layer = DbLive(join(dir, "not-starved.db"));
    const samples = await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        yield* db.savePosition(
          makePosition({
            poolAddress: "PoolOlder",
            positionId: "older",
            positionPubKey: "older",
            entryOverheadUsd: null,
            entrySolPriceUsd: 200,
            timestamp: 1_000,
          }),
        );
        yield* db.savePositionEvent({
          id: "event-older",
          poolAddress: "PoolOlder",
          positionPubKey: "older",
          positionId: "older",
          event: "ENTER",
          valueUsd: null,
          feesUsd: null,
          price: null,
          metadata: JSON.stringify({ prepReceipts: [{ txSignature: "old-prep", feeUsd: 0.01 }] }),
          createdAt: 1_000,
        });
        // Live's recent ENTER rows mostly ran no prep swap (`prepReceipts: []`).
        for (let i = 0; i < 30; i++) {
          yield* db.savePositionEvent({
            id: `event-recent-${i}`,
            poolAddress: "PoolRecent",
            positionPubKey: `recent-${i}`,
            positionId: `recent-${i}`,
            event: "ENTER",
            valueUsd: null,
            feesUsd: null,
            price: null,
            metadata: JSON.stringify({ prepReceipts: [] }),
            createdAt: 10_000 + i,
          });
        }
        const read = db.getMeasuredSolCostSamples;
        if (read === undefined) throw new Error("reader missing");
        return yield* read.call(db, 2);
      }).pipe(Effect.provide(layer), Effect.scoped),
    );
    // $0.01 at $200/SOL = 50,000 lamports; the two-row window must still see it.
    expect(samples.prepTxFeesLamports).toEqual([50_000]);
  });

  it("keeps both sample reads on an index, so the per-cycle read cannot degrade to a full scan plus sort", async () => {
    // `position_events` is an append-only log and these reads run twice per
    // cycle, so an unindexed plan is a cost that only grows. The partial indexes
    // from migration 54 are what keep the plan index-backed; pin the plan, not
    // just the presence of the index.
    const dbPath = join(dir, "measured.db");
    await Effect.runPromise(Effect.void.pipe(Effect.provide(DbLive(dbPath)), Effect.scoped));
    const db = new Database(dbPath, { readonly: true });
    try {
      const plans = [
        db
          .query(
            `EXPLAIN QUERY PLAN SELECT e.metadata AS metadata, p.entry_sol_price_usd AS sol_price
               FROM position_events e
               LEFT JOIN positions p ON p.position_id = e.position_id
               WHERE e.event = 'ENTER' AND e.metadata IS NOT NULL
                 AND e.metadata LIKE '%feeUsd%'
               ORDER BY e.created_at DESC
               LIMIT ?`,
          )
          .all(25),
        db
          .query(
            `EXPLAIN QUERY PLAN SELECT entry_overhead_usd AS overhead, entry_sol_price_usd AS sol_price
               FROM positions
               WHERE entry_overhead_usd IS NOT NULL AND entry_overhead_usd > 0
                 AND position_pubkey IS NOT NULL
               ORDER BY timestamp DESC
               LIMIT ?`,
          )
          .all(25),
      ].map((rows) =>
        // SAFETY: `EXPLAIN QUERY PLAN` always returns rows shaped `{ detail }` in SQLite.
        (rows as Array<{ detail: string }>).map((r) => r.detail).join(" | "),
      );
      for (const plan of plans) {
        // Index-backed scans are fine (SQLite reports them as `SCAN … USING
        // INDEX`); a plain scan or a temp sort is the regression.
        expect(plan).toContain("USING INDEX");
        expect(plan).not.toContain("TEMP B-TREE");
      }
    } finally {
      db.close();
    }
  });
});
