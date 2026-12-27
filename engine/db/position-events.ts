import type { DbPositionsApi } from "../contracts/db-positions.js";
import type { Database } from "bun:sqlite";
import { rowToPositionEvent } from "./position-types.js";
import { DbRow, queryAll, runOne, serializeJson, tryDb } from "./context.js";

type PositionEventStore = Pick<
  DbPositionsApi,
  | "savePositionEvent"
  | "getPositionEvents"
  | "getPositionEventsByPosition"
  | "getClosedPositionEvents"
>;

export function createPositionEventStore(db: Database): PositionEventStore {
  return {
    savePositionEvent: (event) =>
      tryDb(() => {
        runOne(
          db,
          `INSERT INTO position_events (
                id, pool_address, position_pubkey, position_id, event,
                value_usd, fees_usd, value_sol, fees_sol, sol_price_usd,
                price, metadata, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          event.id,
          event.poolAddress,
          event.positionPubKey,
          event.positionId,
          event.event,
          event.valueUsd,
          event.feesUsd,
          event.valueSol ?? null,
          event.feesSol ?? null,
          event.solPriceUsd ?? null,
          event.price,
          event.metadata != null ? serializeJson(event.metadata) : null,
          event.createdAt,
        );
      }),

    getPositionEvents: (poolAddress, limit) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT * FROM position_events
               WHERE pool_address = ?
               ORDER BY created_at ASC, rowid ASC
               ${limit != null ? "LIMIT ?" : ""}`,
          ...(limit != null ? [poolAddress, limit] : [poolAddress]),
        );
        return rows.map(rowToPositionEvent);
      }),

    // AX-PERF: per-position projection (position_id index) — callers that
    // sum one position's REBALANCE costs no longer read the pool's whole
    // event history.
    getPositionEventsByPosition: (positionId) =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT * FROM position_events
               WHERE position_id = ?
               ORDER BY created_at ASC, rowid ASC`,
          positionId,
        );
        return rows.map(rowToPositionEvent);
      }),

    // Batched closed-ledger projection: every event belonging to a closed
    // position in one query (the positions→events join replaces N per-position
    // reads in ledger-wide reports). Same oldest-first ordering per position.
    getClosedPositionEvents: () =>
      tryDb(() => {
        const rows = queryAll<DbRow>(
          db,
          `SELECT e.* FROM position_events e
               WHERE e.position_id IN (
                 SELECT position_id FROM positions
                  WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)
                    AND position_id IS NOT NULL
               )
               ORDER BY e.created_at ASC, e.rowid ASC`,
        );
        return rows.map(rowToPositionEvent);
      }),
  };
}
