/**
 * Shared cycle primitives: the logger instances, size caps, numeric guards and
 * constants every extracted cycle module needs. Leaf by construction — this
 * module imports no other cycle module, so the executors can share it without
 * forming an import cycle.
 */

import { finiteNonNegativeNumber } from "../execution-helpers.js";
import { createLogger } from "../logger.js";

export const logger = createLogger("program");

export const statusLogger = createLogger("engine-status");

// Process-lifetime eviction caps for long-running daemons: rotating pool
// universes/tokens must not grow these maps/sets past a small host's memory.
export const MAX_TRACKED_POOL_STATE = 1000;

export const MAX_WARNED_POOLS = 2000;

export const MAX_ENTRY_BACKOFF_ENTRIES = 2000;

export const MAX_CANDIDATE_CACHE_ENTRIES = 5000;

export const MAX_CANDIDATE_POOL_ENTRIES = 2000;

/**
 * How far back to look for a previous pool snapshot when computing TVL
 * velocity / IL drift. Wide enough to survive a day of downtime; the query is
 * indexed on (pool_address, timestamp) so this stays cheap.
 */
export const PREVIOUS_SNAPSHOT_WINDOW_MS = 26 * 60 * 60 * 1000;

/** How often pool_snapshots pruning runs (rows older than the retention window are deleted). */
export const SNAPSHOT_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

// Empty-reap tombstone TTL. When rent reclaim fails, a reaped-empty position
// account lingers on-chain and reconcile would otherwise re-discover it as an
// "external position" every cycle (pointless EXIT -> reap churn). The pubkey
// stays tombstoned away from re-admission for this long; bounded so a later
// legitimate refill is eventually re-admitted. Shared by reconcilePositions
// (guard) and executeLive (write).
export const EMPTY_REAP_REDISCOVERY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** Mint → USD price map returned by the adapter; a named owner contract so
 * empty-lookup fallbacks don't widen a known value into an open dictionary. */
export type TokenPriceMap = Record<string, number>;

/** Shared empty price map for lookups that fail closed (indexing an empty map
 * yields `undefined`, which `prices[mint] != null` checks treat as unknown). */
export const EMPTY_TOKEN_PRICES: TokenPriceMap = Object.create(null);

export const DAY_MS = 24 * 60 * 60 * 1000;

/** Bound on the TA-exhaustion pending-income reads: a stalled RPC must never
 *  hold the TA vote (and the loss-side exits queued behind it); a timeout is
 *  treated as unknown, never zero. */
export const TA_PENDING_READ_TIMEOUT = "2 seconds";

export function finitePositiveNumber(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

/**
 * Pools whose cooldown arm failed this process — either the write failed,
 * or the existing-row read failed so the arm was deferred rather than
 * merged against a presumed-empty row. ENTER is rejected fail-closed for
 * them until an arm write succeeds (the read-back row would otherwise look
 * "off cooldown", and the deferred horizon may exceed the persisted one).
 */
export const poolCooldownWriteFailures = new Set<string>();

/**
 * Pools whose Blood cooldown-arm kernel failed (binary unavailable, timeout,
 * malformed response). Kept separate from `poolCooldownWriteFailures` so
 * unrelated consecutive-loss cooldown maintenance cannot clear a block that
 * still owes a persisted arm. ENTER checks both latches.
 */
export const poolCooldownKernelFailures = new Set<string>();

export function numberOrDefault(value: number | undefined, fallback: number): number {
  return value ?? fallback;
}

export function numberOrNull(value: number | null | undefined): number | null {
  return value ?? null;
}

export function stringOrNull(value: string | null | undefined): string | null {
  return value ?? null;
}

export function booleanOrNull(value: boolean | null | undefined): boolean | null {
  return value ?? null;
}

export function finiteNonNegativeValue(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && finiteNonNegativeNumber(value) ? value : null;
}
