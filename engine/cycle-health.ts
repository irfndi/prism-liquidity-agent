import { Schema } from "effect";

/**
 * Per-cycle health heartbeat persisted in the existing `metadata` table
 * (`cycle_health` key — no SQLite migration). Written by the scan-loop cycle
 * tail; read by the unified harness read model (CLI status, MCP, HTTP, TUI,
 * watch) so every surface reports the same freshness and cycle counters.
 */
export const CYCLE_HEALTH_METADATA_KEY = "cycle_health";

const CycleHealthSchema = Schema.Struct({
  timestamp: Schema.Number,
  budgetSkipped: Schema.Number,
  rpc429s: Schema.Number,
  scanCount: Schema.optional(Schema.Number),
  walletBalanceUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  solPriceUsd: Schema.optional(Schema.NullOr(Schema.Number)),
});

export type CycleHealthRecord = Schema.Schema.Type<typeof CycleHealthSchema>;

const CycleHealthJsonSchema = Schema.fromJsonString(CycleHealthSchema);

/** Serialize a cycle-health heartbeat for the metadata table. */
export function serializeCycleHealth(record: CycleHealthRecord): string {
  return JSON.stringify(record);
}

/** Parse a stored heartbeat; malformed/legacy rows return null (fail-open). */
export function parseCycleHealth(raw: string | null): CycleHealthRecord | null {
  if (raw === null || raw.length === 0) return null;
  try {
    const decoded = Schema.decodeUnknownSync(CycleHealthJsonSchema)(raw);
    if (
      !Number.isFinite(decoded.timestamp) ||
      !Number.isFinite(decoded.budgetSkipped) ||
      !Number.isFinite(decoded.rpc429s)
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

let rpc429Counter = 0;

/** Record one RPC rate-limit (429 / -32005) hit for the current cycle. */
export function recordRpc429Hit(): void {
  rpc429Counter += 1;
}

/** Consume the current cycle's RPC rate-limit hit counter (resets to 0). */
export function takeRpc429Count(): number {
  const value = rpc429Counter;
  rpc429Counter = 0;
  return value;
}

/** Test/reset seam for the module-level counter. */
export function resetRpc429Count(): void {
  rpc429Counter = 0;
}
