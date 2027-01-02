import type * as Effect from "effect/Effect";
import type { SettlementJobRecord } from "../types.js";

/** Fully-confirmed settlement group repricing payload handed to finalization. */
export interface SettlementActualizationInput {
  readonly fromUsd: number;
  readonly toUsd: number;
  readonly fromSol: number | null;
  readonly toSol: number | null;
  readonly residualModeledCostsUsd: number;
  readonly negativeResidual: boolean;
}

/**
 * Claim-time fee accrual replaced by a conversion-lineage settlement sale.
 * `pendingIds` are the terminal `fee_conversion_pending` rows whose unconverted
 * inventory a confirmed group job sold; `bookedUsd` is the claim-time USD they
 * still carry in `cumulative_fees_claimed_usd`.
 */
export interface FeeConversionLineageInput {
  readonly pendingIds: ReadonlyArray<string>;
  readonly bookedUsd: number;
}

/** Settlement finalization, settlement jobs, and fee-claim records. */
export interface DbSettlementsApi {
  readonly finalizeSettlementGroup: (input: {
    readonly positionId: string;
    readonly realizedPnlUsd: number | null;
    readonly realizedPnlSol?: number | null;
    readonly jobIds: ReadonlyArray<string>;
    readonly finalizedAt: number;
    readonly signalSnapshotId: number | null;
    /** Repriced direct-leg USD (from persisted atomics) to persist alongside finalize. */
    readonly settlementDirectLegProceedsUsd?: number | null | undefined;
    /**
     * Explicit reprice re-finalization of an already-finalized confirmed
     * group. Normal finalization is latched on `finalized_at IS NULL`.
     */
    readonly refinalize?: boolean | undefined;
    /**
     * Fee-conversion lineage the sale just replaced: the terminal
     * `fee_conversion_pending` rows whose inventory a confirmed settlement
     * sale sold. The db layer consumes those rows (so they can never be
     * lineaged twice), debits `cumulative_fees_claimed_usd` by `bookedUsd`
     * (the claim-time accrual the sale proceeds now stand in for) and stamps
     * `feeConversionLineage` provenance on the EXIT event.
     */
    readonly feeConversionLineage?: FeeConversionLineageInput | undefined;
    /**
     * Settlement actualization: the fully-confirmed group repriced a
     * non-null booked realized by more than the audit epsilon.
     * `realizedPnlUsd`/`realizedPnlSol` carry the ACTUAL figures; the db
     * layer rewrites the EXIT event's modeledCostsUsd to the residual that
     * keeps the audit identity exact, stamps provenance, and appends a
     * CLAIM/`settlement_actualized` adjustment event.
     */
    readonly settlementActualization?: SettlementActualizationInput | undefined;
  }) => Effect.Effect<void, Error>;

  readonly saveFeeClaim: (claim: {
    id: string;
    poolAddress: string;
    positionPubkey: string;
    feeX: number;
    feeY: number;
    platformFeeX: number;
    platformFeeY: number;
    netFeeX: number;
    netFeeY: number;
    operatorFeeX?: number;
    operatorFeeY?: number;
    netFeesUsd?: number | null | undefined;
    solPriceUsd?: number | null | undefined;
    netFeesSol?: number | null | undefined;
    txSignature: string | null;
    feeTransferTxSignature: string | null;
    reportedToApi: boolean;
    createdAt: number;
  }) => Effect.Effect<void, Error>;

  readonly getUnreportedFeeClaims: () => Effect.Effect<
    ReadonlyArray<{
      id: string;
      poolAddress: string;
      positionPubkey: string;
      feeX: number;
      feeY: number;
      platformFeeX: number;
      platformFeeY: number;
      txSignature: string | null;
      feeTransferTxSignature: string | null;
      createdAt: number;
    }>,
    Error
  >;

  readonly markFeeClaimReported: (id: string) => Effect.Effect<void, Error>;

  /**
   * Atomic claim/lease for one settlement job (#615): succeeds (true) only
   * when the job exists, is not terminal, is due (no future retry), and is
   * unclaimed, claimed by `owner` (renew), or its lease has expired
   * (`claimExpiresAt <= now`). The single UPDATE is the fence — two workers
   * racing the same due row cannot both win. Optional on the DbApi surface
   * (mirrors the AdapterApi optional-op pattern): partial test doubles
   * without it keep the legacy unclaimed path; DbLive always provides it.
   */
  readonly claimSettlementJob?: (input: {
    readonly id: string;
    readonly owner: string;
    readonly now: number;
    readonly leaseExpiresAt: number;
  }) => Effect.Effect<boolean, Error>;

  /** Release a claim only when `owner` still holds it (fenced no-op otherwise). */
  readonly releaseSettlementJobClaim?: (input: {
    readonly id: string;
    readonly owner: string;
  }) => Effect.Effect<void, Error>;

  readonly saveSettlementJob: (job: SettlementJobRecord) => Effect.Effect<void, Error>;
  /** Idempotent creation: insert only when no row with this id exists. */
  readonly createSettlementJob?: (job: SettlementJobRecord) => Effect.Effect<boolean, Error>;
  /**
   * Atomic guarded revival of an orphan terminal row: succeeds (true) only
   * while the row is still `terminal`, signature-less (`tx_signature IS NULL`),
   * and has no confirmed output (`confirmed_output_atomic IS NULL`) — never
   * overwrites active, confirmed, signed, or already-settled/output-credited
   * rows. Resets `finalized_at`, `realized_pnl_usd`, and the claim lease so the
   * revived generation can re-finalize and update realized PnL when it sells.
   * Optional on the DbApi surface (mirrors claimSettlementJob/createSettlementJob):
   * partial test doubles may omit it; DbLive always provides it.
   */
  readonly reviveTerminalSettlementJob?: (
    job: SettlementJobRecord,
  ) => Effect.Effect<boolean, Error>;

  readonly getSettlementJob: (id: string) => Effect.Effect<SettlementJobRecord | null, Error>;

  readonly listSettlementJobs: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<SettlementJobRecord>, Error>;
}
