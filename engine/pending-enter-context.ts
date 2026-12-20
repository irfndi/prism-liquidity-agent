import { z } from "zod";
import type { EntryStrategySpec } from "./types.js";

/**
 * Durable context for a live ENTER that was SUBMITTED but whose landing could
 * not be established. Reconciliation matches the discovered on-chain position
 * by pubkey BEFORE external adoption, so the engine's own entry keeps its cost
 * basis, lane, signal context and exit policy instead of becoming a zero-basis
 * external row.
 *
 * The context is keyed by position pubkey and cleared once adopted. A metadata
 * write that fails is not dropped: it is kept in memory (see
 * {@link rememberUnpersistedPendingEnter}) so reconciliation can still claim the
 * row on the next pass and retry durable storage — an unknown landing is never
 * downgraded to a definite failure or resubmitted.
 */
export interface PendingEnterContext {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly signature: string | null;
  readonly depositedUsd: number;
  readonly positionMode: string | null;
  /** Runner-lane provenance captured at dispatch (NOT derived from the dip
   *  offset at reconcile): true only for an actual launch/runner entry. */
  readonly launchRunner: boolean | null;
  readonly entryPriceUsd: number | null;
  readonly entryDipOffsetBins: number | null;
  readonly entrySolPriceUsd: number | null;
  readonly entrySignalTimestamp: number | null;
  readonly entrySignalSnapshotId: number | null;
  readonly activeBinId: number;
  readonly quotePriceUsd: number | null;
  readonly entryStrategySpec: EntryStrategySpec | null;
  /** Configured take-profit ladder, restored so a late landing keeps its exits. */
  readonly tpLadderJson: string | null;
  /** Configured invalidation stop, paired with the ladder. */
  readonly invalidationStopPrice: number | null;
  readonly createdAtMs: number;
}

/** Key prefix for stored pending-ENTER contexts (reconcile input discovery). */
export const PENDING_ENTER_METADATA_PREFIX = "pending-enter:";

export function pendingEnterMetadataKey(positionPubKey: string): string {
  return `${PENDING_ENTER_METADATA_PREFIX}${positionPubKey}`;
}

const PendingEnterContextSchema = z.object({
  poolAddress: z.string().min(1),
  positionPubKey: z.string().min(1),
  signature: z.string().nullable(),
  depositedUsd: z.number().finite().nonnegative(),
  positionMode: z.string().nullable(),
  // Rows written before runner provenance was captured default to null
  // (not a runner) rather than discarding the whole basis on parse.
  launchRunner: z.boolean().nullable().default(null),
  entryPriceUsd: z.number().finite().nullable(),
  entryDipOffsetBins: z.number().finite().nullable(),
  entrySolPriceUsd: z.number().finite().nullable(),
  entrySignalTimestamp: z.number().finite().nullable(),
  entrySignalSnapshotId: z.number().finite().nullable(),
  activeBinId: z.number().finite(),
  quotePriceUsd: z.number().finite().nullable(),
  entryStrategySpec: z.enum(["spot", "curve", "bidask"]).nullable(),
  // Rows written before the exit policy was stored default to "no ladder":
  // a malformed/missing field must not discard the whole basis.
  tpLadderJson: z.string().nullable().default(null),
  invalidationStopPrice: z.number().finite().nullable().default(null),
  createdAtMs: z.number().finite(),
});

/** Parse a stored pending-ENTER context; malformed rows fail closed (null). */
export function parsePendingEnterContext(raw: string | null): PendingEnterContext | null {
  if (raw === null || raw.length === 0) return null;
  try {
    const parsed = PendingEnterContextSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Bound on the unpersisted cache: one entry per lost metadata row, never a leak. */
const MAX_UNPERSISTED = 64;

/**
 * Contexts whose durable write failed. Reconciliation consults this BEFORE
 * classifying a discovered position as external, and retries the metadata write
 * so a transient DB failure cannot cost the ledger its real cost basis. Bounded
 * (oldest-first eviction) and process-local: a restart with a still-broken DB
 * is the one case this cannot cover, which is why the write is retried eagerly.
 */
const unpersisted = new Map<string, PendingEnterContext>();

export function rememberUnpersistedPendingEnter(context: PendingEnterContext): void {
  unpersisted.delete(context.positionPubKey);
  unpersisted.set(context.positionPubKey, context);
  while (unpersisted.size > MAX_UNPERSISTED) {
    const oldest = unpersisted.keys().next().value;
    if (oldest === undefined) break;
    unpersisted.delete(oldest);
  }
}

export function recallUnpersistedPendingEnter(positionPubKey: string): PendingEnterContext | null {
  return unpersisted.get(positionPubKey) ?? null;
}

export function forgetUnpersistedPendingEnter(positionPubKey: string): void {
  unpersisted.delete(positionPubKey);
}
