import type * as Effect from "effect/Effect";
import type {
  PoolCooldown,
  SignalSnapshot,
  SignalWeights,
  SystemOneBudgetReservationInput,
  SystemOneBudgetReservationRecord,
  SystemOneVerdictInput,
  SystemOneVerdictRecord,
} from "../types.js";
import type { EvolvableThresholds, LaneOutcomeRecord } from "./strategy-and-risk.js";

/** Observed-event calibration labels stamped on a closed verdict row. */
interface SystemOneObservedEventLabels {
  readonly drainRisk: boolean | null;
  readonly washManipulation: boolean | null;
  readonly spikeExhaustion: boolean | null;
}

/** Signal snapshots, threshold/weight evolution, cooldowns, and System One rows. */
export interface DbSignalsApi {
  readonly saveSignalSnapshot: (snapshot: SignalSnapshot) => Effect.Effect<number, Error>;

  readonly getSignalSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<
    ReadonlyArray<
      SignalSnapshot & { outcomePnlUsd: number | null; outcomeRecordedAt: number | null }
    >,
    Error
  >;

  readonly recordSignalOutcome: (snapshotId: number, pnlUsd: number) => Effect.Effect<void, Error>;

  readonly getRecentOutcomes: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      poolAddress: string;
      timestamp: number;
      feeIlRatio: number;
      volumeAuthenticity: number;
      binUtilization: number;
      tvlUsd: number;
      tvlVelocity: number;
      volatilityStddev: number;
      binStep: number;
      action: string;
      confidence: number;
      outcomePnlUsd: number | null;
      outcomeRecordedAt: number | null;
    }>,
    Error
  >;

  readonly getEvolvedThresholds: () => Effect.Effect<EvolvableThresholds | null, Error>;

  readonly saveEvolvedThresholds: (thresholds: EvolvableThresholds) => Effect.Effect<void, Error>;

  readonly getClosedPositionOutcomes: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<LaneOutcomeRecord>, Error>;

  readonly getSignalWeights: () => Effect.Effect<SignalWeights | null, Error>;

  readonly saveSignalWeights: (weights: SignalWeights) => Effect.Effect<void, Error>;

  readonly getPoolCooldown: (poolAddress: string) => Effect.Effect<PoolCooldown | null, Error>;

  readonly setPoolCooldown: (cooldown: PoolCooldown) => Effect.Effect<void, Error>;

  readonly clearPoolCooldown: (poolAddress: string) => Effect.Effect<void, Error>;

  /**
   * Persist one System One verdict row (fresh call OR cached verdict consumed
   * by ENTER/halve). Returns the inserted row id.
   */
  readonly saveSystemOneVerdict?: (record: SystemOneVerdictInput) => Effect.Effect<number, Error>;

  /** Stamp halve consumption on the saved sizing verdict row. */
  readonly updateSystemOneVerdictConsumption?: (input: {
    readonly verdictId: number;
    readonly halveApplied: boolean;
    readonly stressScore: number | null;
    readonly threshold: number | null;
  }) => Effect.Effect<number, Error>;

  /** Link the saved sizing verdict row to the executed position (and ladder pair). */
  readonly linkSystemOneVerdictsToPosition?: (input: {
    readonly verdictId: number;
    readonly positionId: string;
    readonly ladderPairId?: string | null | undefined;
  }) => Effect.Effect<number, Error>;

  /**
   * Link the latest OK verdict for (cycleId, poolAddress) to a position
   * (update when unlinked, else a linked from_cache consumption copy).
   * Returns the linked/inserted verdict id or null when none exists.
   */
  readonly linkSystemOneVerdictsByCyclePool?: (input: {
    readonly cycleId: string;
    readonly poolAddress: string;
    readonly positionId: string;
    readonly ladderPairId?: string | null | undefined;
  }) => Effect.Effect<number | null, Error>;

  /** Stamp observed-event labels for a just-closed position (idempotent). */
  readonly stampSystemOneObservedLabels?: (
    positionId: string,
  ) => Effect.Effect<SystemOneObservedEventLabels | null, Error>;

  /** Chunked retention pruning for systemone_verdicts (olderThanMs cutoff). */
  readonly pruneSystemOneVerdicts?: (
    olderThanMs: number,
    chunkSize?: number,
  ) => Effect.Effect<number, Error>;

  /** Retention pruning for durable System One budget reservations. */
  readonly pruneSystemOneBudgetReservations?: (olderThanMs: number) => Effect.Effect<number, Error>;

  /** Verdict rows since a cutoff, oldest first (report/status consumers). */
  readonly getSystemOneVerdicts?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<SystemOneVerdictRecord>, Error>;

  /**
   * Fresh-call count + estimated spend since a cutoff (status summary). The
   * optional provider/model filter scopes both verdicts and (via the shared
   * request id) reservations to the configured provider, so a discontinued
   * provider's history cannot inflate the active provider's status numbers.
   */
  readonly getSystemOneDailyStats?: (
    sinceMs: number,
    filter?: {
      readonly provider?: string | null | undefined;
      readonly model?: string | null | undefined;
    },
  ) => Effect.Effect<{ readonly calls: number; readonly estimatedSpendUsd: number }, Error>;

  /** Durable pre-dispatch budget reservation keyed by provider request id. */
  readonly saveSystemOneBudgetReservation?: (
    record: SystemOneBudgetReservationInput,
  ) => Effect.Effect<void, Error>;

  /** Drop a reservation proven never to have reached the provider. */
  readonly deleteSystemOneBudgetReservation?: (requestId: string) => Effect.Effect<void, Error>;

  /** Reservation rows since a cutoff, oldest first (restart hydration). */
  readonly getSystemOneBudgetReservations?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<SystemOneBudgetReservationRecord>, Error>;
}
