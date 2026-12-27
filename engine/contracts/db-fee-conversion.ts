import type * as Effect from "effect/Effect";

/** Lifecycle of one stranded claimed-fee conversion leg. */
export type FeeConversionPendingStatus = "pending" | "partial" | "converted" | "terminal";

export interface FeeConversionPendingRecord {
  readonly id: string;
  readonly positionId: string;
  readonly poolAddress: string;
  readonly mint: string;
  /** Remaining unconverted atomic token amount (decimal string, bigint-safe). */
  readonly amountAtomic: string;
  readonly estimatedUsd: number | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly lastError: string | null;
  readonly status: FeeConversionPendingStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly nextRetryAt: number;
  /** Broadcast swap signature persisted before output resolution (crash recovery). */
  readonly txSignature?: string | null;
  /** Chunk amount sent under `txSignature`. */
  readonly inflightAmountAtomic?: string | null;
}

export type FeeConversionPendingAttemptOutcome =
  | { readonly kind: "converted"; readonly convertedAmountAtomic: bigint }
  | { readonly kind: "failed"; readonly error: string };

/**
 * Durable retry queue for claimed-fee legs whose swap failed (e.g. Jupiter's
 * 100bps price-impact cap or a transient quote error). Optional on the DbApi
 * surface so partial test doubles stay valid; DbLive always provides it.
 */
export interface DbFeeConversionApi {
  readonly enqueueFeeConversionPending?: (input: {
    readonly positionId: string;
    readonly poolAddress: string;
    readonly mint: string;
    readonly amountAtomic: bigint;
    readonly estimatedUsd: number | null;
    readonly error: string;
    readonly nowMs?: number;
  }) => Effect.Effect<FeeConversionPendingRecord, Error>;

  readonly listDueFeeConversionPending?: (input: {
    readonly nowMs: number;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<FeeConversionPendingRecord>, Error>;

  readonly listFeeConversionPending?: (filter?: {
    readonly status?: FeeConversionPendingStatus;
    readonly positionId?: string;
  }) => Effect.Effect<ReadonlyArray<FeeConversionPendingRecord>, Error>;

  readonly recordFeeConversionAttempt?: (input: {
    readonly id: string;
    readonly nowMs: number;
    readonly outcome: FeeConversionPendingAttemptOutcome;
    readonly claimOwner?: string;
  }) => Effect.Effect<FeeConversionPendingRecord | null, Error>;

  readonly claimFeeConversionPending?: (input: {
    readonly id: string;
    readonly owner: string;
    readonly nowMs: number;
    readonly leaseExpiresAt: number;
  }) => Effect.Effect<boolean, Error>;

  readonly releaseFeeConversionPendingClaim?: (input: {
    readonly id: string;
    readonly owner: string;
  }) => Effect.Effect<void, Error>;

  readonly markFeeConversionPendingBroadcast?: (input: {
    readonly id: string;
    readonly owner: string;
    readonly signature: string;
    readonly inflightAmountAtomic: string;
    readonly nowMs: number;
  }) => Effect.Effect<boolean, Error>;
}
