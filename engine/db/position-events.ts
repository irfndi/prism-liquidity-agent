import type { DbPositionsApi } from "../contracts/db-positions.js";
import type { Database } from "bun:sqlite";
import { rowToPositionEvent } from "./position-types.js";
import { DbRow, queryAll, runOne, serializeJson, tryDb } from "./context.js";

type PositionEventStore = Pick<
  DbPositionsApi,
  "savePositionEvent" | "getPositionEvents" | "getPositionEventsByPosition"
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
  };
}
