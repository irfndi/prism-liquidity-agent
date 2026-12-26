/**
 * Startup book restoration guards (review: engine/db-service.ts:1043).
 *
 * A failed SQLite read must never be treated as an empty book:
 * - paper positions cannot be recovered by chain reconciliation, and an empty
 *   book seeds paper cash without the deployed positions;
 * - the orphan-settlement sweep would lose its position-backed-mint exclusion
 *   and could turn an open position's token leg into a spurious sell job.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, type AdapterApi } from "../engine/services.js";
import { loadPositionBackedMints } from "../engine/autonomous-runtime.js";
import { loadPaperCashLedger } from "../engine/program.js";
import { asOwner } from "./helpers.js";

/** Drop the book so every subsequent read fails at the SQLite boundary. */
function breakBook(db: { readonly db: unknown }): void {
  // SAFETY: DbApi exposes the underlying bun:sqlite handle for maintenance
  // commands; the test drops a table to force a read failure.
  (db.db as { run: (sql: string) => void }).run("DROP TABLE positions");
}

describe("startup book restoration guards", () => {
  it("propagates a failed open-position read instead of starting empty", () => {
    const layer = DbLive(":memory:");
    const result = Effect.runSync(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          breakBook(db);
          return yield* Effect.result(db.getAllPositions());
        }),
        layer,
      ),
    );
    expect(result._tag).toBe("Failure");
  });

  it("propagates a failed paper-ledger read instead of booking zero", () => {
    const layer = DbLive(":memory:");
    const result = Effect.runSync(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          breakBook(db);
          return yield* Effect.result(loadPaperCashLedger(db, 10_000, []));
        }),
        layer,
      ),
    );
    expect(result._tag).toBe("Failure");
  });

  it("defers the orphan sweep when the open-position book is unavailable", () => {
    const layer = DbLive(":memory:");
    const backed = Effect.runSync(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          breakBook(db);
          return yield* loadPositionBackedMints({
            adapter: asOwner<AdapterApi>({}),
            db,
            walletAddress: "11111111111111111111111111111111",
            agentInstanceId: "primary",
            settlementMaxPendingMs: 60_000,
            settlementDustUsd: 0.01,
            now: Date.now(),
          });
        }),
        layer,
      ),
    );
    expect(backed).toBeNull();
  });

  it("still returns an empty backing set for a successful empty read", () => {
    const layer = DbLive(":memory:");
    const backed = Effect.runSync(
      Effect.provide(
        Effect.gen(function* () {
          const db = yield* DbService;
          return yield* loadPositionBackedMints({
            adapter: asOwner<AdapterApi>({}),
            db,
            walletAddress: "11111111111111111111111111111111",
            agentInstanceId: "primary",
            settlementMaxPendingMs: 60_000,
            settlementDustUsd: 0.01,
            now: Date.now(),
          });
        }),
        layer,
      ),
    );
    expect(backed?.size).toBe(0);
  });
});
