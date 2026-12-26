import * as Schema from "effect/Schema";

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
  /**
   * Endpoint failovers and budget-exhaustion refusals in the cycle. Together
   * with rpc429s they mark a DEGRADED-RPC window: a decision taken while these
   * are non-zero was taken without every leg the profile expected to have.
   */
  rpcFailovers: Schema.optional(Schema.Number),
  rpcBudgetExhausted: Schema.optional(Schema.Number),
  scanCount: Schema.optional(Schema.Number),
  walletBalanceUsd: Schema.optional(Schema.NullOr(Schema.Number)),
  solPriceUsd: Schema.optional(Schema.NullOr(Schema.Number)),
});

type CycleHealthRecord = Schema.Schema.Type<typeof CycleHealthSchema>;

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
let rpcFailoverCounter = 0;
let rpcBudgetExhaustedCounter = 0;

/** Record one RPC rate-limit (429 / -32005) hit for the current cycle. */
export function recordRpc429Hit(): void {
  rpc429Counter += 1;
}

/** Record one rotation away from a failed endpoint in the current cycle. */
export function recordRpcFailover(): void {
  rpcFailoverCounter += 1;
}

/** Record one dispatch refused because its endpoint's allowance was spent. */
export function recordRpcBudgetExhausted(): void {
  rpcBudgetExhaustedCounter += 1;
}

export interface RpcDegradationSnapshot {
  readonly rpc429s: number;
  readonly failovers: number;
  readonly budgetExhausted: number;
  /** Any non-zero counter means this cycle's reads did not have every leg. */
  readonly degraded: boolean;
}

/** Consume the current cycle's RPC degradation counters (resets them). */
export function takeRpcDegradation(): RpcDegradationSnapshot {
  const rpc429s = rpc429Counter;
  const failovers = rpcFailoverCounter;
  const budgetExhausted = rpcBudgetExhaustedCounter;
  rpc429Counter = 0;
  rpcFailoverCounter = 0;
  rpcBudgetExhaustedCounter = 0;
  return {
    rpc429s,
    failovers,
    budgetExhausted,
    degraded: rpc429s > 0 || failovers > 0 || budgetExhausted > 0,
  };
}
