/**
 * Per-pool ENTER backoff for the live DLMM Pro lane.
 *
 * A pool whose ENTER keeps failing (unreadable state, open send failure,
 * failed liquidity add) must not be re-attempted on every scan cycle: the
 * 2026-12-27 incident re-tried a single pool 45 times in four hours, every
 * ~5 minutes. A persisted failure counter spaces retries exponentially up to
 * a ceiling, so a transient fault still recovers while a deterministic one
 * stops hammering the RPC and the wallet.
 */
import * as Effect from "effect/Effect";
import type { DbApi } from "./contracts/db.js";

/** Metadata key prefix: one row per pool with recent ENTER failures. */
const DLMM_PRO_LIVE_ENTER_BACKOFF_KEY_PREFIX = "dlmm-pro-live-enter-backoff:";

/** First retry delay after a failed ENTER (ms). */
const DLMM_PRO_ENTER_BACKOFF_BASE_MS = 15 * 60_000;

/** Ceiling for the exponential backoff between ENTER retries (ms). */
const DLMM_PRO_ENTER_BACKOFF_MAX_MS = 4 * 60 * 60_000;

export interface DlmmProLiveEnterBackoffRecord {
  readonly poolAddress: string;
  /** Consecutive failed ENTER attempts for this pool. */
  readonly consecutiveFailures: number;
  /** Epoch ms before which this pool must not be attempted again. */
  readonly nextAttemptAtMs: number;
}

export interface DlmmProLiveEnterBackoffStore {
  readonly list: () => Effect.Effect<ReadonlyArray<DlmmProLiveEnterBackoffRecord>, Error>;
  readonly put: (record: DlmmProLiveEnterBackoffRecord) => Effect.Effect<void, Error>;
  readonly remove: (poolAddress: string) => Effect.Effect<void, Error>;
}

/** Exponential delay for the Nth consecutive failure (1-based). */
function enterBackoffDelayMs(consecutiveFailures: number): number {
  const failures =
    Number.isFinite(consecutiveFailures) && consecutiveFailures > 0
      ? Math.floor(consecutiveFailures)
      : 1;
  const exponent = Math.min(failures - 1, 30);
  return Math.min(DLMM_PRO_ENTER_BACKOFF_BASE_MS * 2 ** exponent, DLMM_PRO_ENTER_BACKOFF_MAX_MS);
}

/** Advance the per-pool failure counter and compute the next attempt time. */
export function nextEnterBackoff(input: {
  readonly poolAddress: string;
  readonly previousFailures: number;
  readonly nowMs: number;
}): DlmmProLiveEnterBackoffRecord {
  const previous =
    Number.isFinite(input.previousFailures) && input.previousFailures > 0
      ? Math.floor(input.previousFailures)
      : 0;
  const consecutiveFailures = previous + 1;
  return {
    poolAddress: input.poolAddress,
    consecutiveFailures,
    nextAttemptAtMs: input.nowMs + enterBackoffDelayMs(consecutiveFailures),
  };
}

/** Operator-facing refusal reason while a pool is cooling down. */
export function enterBackoffRefusal(record: DlmmProLiveEnterBackoffRecord, nowMs: number): string {
  const remainingMs = Math.max(0, record.nextAttemptAtMs - nowMs);
  const minutes = Math.ceil(remainingMs / 60_000);
  return `[enter-backoff] pool ${record.poolAddress} had ${record.consecutiveFailures} failed ENTER attempts; next attempt in ${minutes}m`;
}

/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type -- persisted-JSON backoff boundary: fields validated before the checked cast. */
// oxlint-disable-next-line complexity -- field-by-field persisted-backoff validation.
function parseEnterBackoffRecord(raw: string): DlmmProLiveEnterBackoffRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  const poolAddress = record["poolAddress"];
  const consecutiveFailures = record["consecutiveFailures"];
  const nextAttemptAtMs = record["nextAttemptAtMs"];
  if (typeof poolAddress !== "string" || poolAddress.length === 0) return null;
  if (
    typeof consecutiveFailures !== "number" ||
    !Number.isFinite(consecutiveFailures) ||
    consecutiveFailures <= 0
  ) {
    return null;
  }
  if (typeof nextAttemptAtMs !== "number" || !Number.isFinite(nextAttemptAtMs)) return null;
  // SAFETY: the field-by-field checks above prove every read field is present.
  return parsed as unknown as DlmmProLiveEnterBackoffRecord;
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-unsafe-dictionary-type */

export function createMetadataDlmmProLiveEnterBackoffStore(
  db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata">,
): DlmmProLiveEnterBackoffStore {
  return {
    list: () =>
      Effect.gen(function* () {
        const rows = yield* db.getMetadataByPrefix(DLMM_PRO_LIVE_ENTER_BACKOFF_KEY_PREFIX);
        const records: DlmmProLiveEnterBackoffRecord[] = [];
        for (const [, raw] of rows) {
          const record = parseEnterBackoffRecord(raw);
          if (record === null) {
            // An unreadable backoff row must never stop ENTER for every pool:
            // it is treated as absent rather than poisoning the whole lane.
            continue;
          }
          records.push(record);
        }
        return records;
      }),
    put: (record) =>
      db.setMetadata(
        `${DLMM_PRO_LIVE_ENTER_BACKOFF_KEY_PREFIX}${record.poolAddress}`,
        JSON.stringify(record),
      ),
    remove: (poolAddress) =>
      db.deleteMetadata(`${DLMM_PRO_LIVE_ENTER_BACKOFF_KEY_PREFIX}${poolAddress}`),
  };
}
