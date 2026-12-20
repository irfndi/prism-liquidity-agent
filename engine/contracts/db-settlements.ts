import type { Effect } from "effect";
import type { SettlementJobRecord } from "../types.js";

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
     * Settlement actualization: the fully-confirmed group repriced a
     * non-null booked realized by more than the audit epsilon.
     * `realizedPnlUsd`/`realizedPnlSol` carry the ACTUAL figures; the db
     * layer rewrites the EXIT event's modeledCostsUsd to the residual that
     * keeps the audit identity exact, stamps provenance, and appends a
     * CLAIM/`settlement_actualized` adjustment event.
     */
    readonly settlementActualization?:
      | {
          readonly fromUsd: number;
          readonly toUsd: number;
          readonly fromSol: number | null;
          readonly toSol: number | null;
          readonly residualModeledCostsUsd: number;
          readonly negativeResidual: boolean;
        }
      | undefined;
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

  readonly saveSettlementJob: (job: SettlementJobRecord) => Effect.Effect<void, Error>;

  readonly getSettlementJob: (id: string) => Effect.Effect<SettlementJobRecord | null, Error>;

  readonly listSettlementJobs: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<SettlementJobRecord>, Error>;
}
