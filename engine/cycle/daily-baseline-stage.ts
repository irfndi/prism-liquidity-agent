/**
 * Stateful daily-baseline persistence and empty-reap correction stages over
 * explicit narrow interfaces (#889). Each stage takes the state slice it reads
 * and returns the next state slice, so the runtime carries state fields rather
 * than closures capturing the whole runtime. Behaviour matches the former
 * startup-and-hydration closures.
 */
import {
  type DailyBaselineSeedContributions,
  type DailyEquityBaseline,
  applyEmptyReapBaselineCorrection,
  persistDailyEquityBaseline,
} from "../autonomous-runtime.js";
import * as Effect from "effect/Effect";
import type { DbApi } from "../services.js";
import { solBaselineAfterEmptyReapCorrection } from "./runtime-lane-helpers.js";

export interface PendingDailyBaselineWrite {
  readonly baseline: DailyEquityBaseline;
  readonly seedContributions?: DailyBaselineSeedContributions | undefined;
}

interface DailyBaselineScope {
  readonly walletAddress: string;
  readonly agentInstanceId: string;
}

export interface DailyBaselinePersistState {
  readonly db: DbApi;
  readonly dailyBaselineScope: DailyBaselineScope;
  readonly pendingDailyBaselineWrite: PendingDailyBaselineWrite | null;
}

interface DailyBaselineSnapshotState {
  readonly dailyBaselineDay: string;
  readonly dailyBaselineEquityUsd: number;
  readonly dailyBaselineEquitySol: number | null;
  readonly dailyBaselineSolPriceUsd: number | null;
}

export interface DailyBaselineQueueState
  extends DailyBaselinePersistState, DailyBaselineSnapshotState {}

export interface EmptyReapBaselineState extends DailyBaselineQueueState {
  readonly dailyBaselineSeedContributions: DailyBaselineSeedContributions | null;
}

export interface EmptyReapBaselineOutcome {
  readonly dailyBaselineSeedContributions: DailyBaselineSeedContributions | null;
  readonly dailyBaselineEquityUsd: number;
  readonly dailyBaselineEquitySol: number | null;
  readonly pendingDailyBaselineWrite: PendingDailyBaselineWrite | null;
}

export interface EmptyReapBaselineTarget {
  dailyBaselineSeedContributions: DailyBaselineSeedContributions | null;
  dailyBaselineEquityUsd: number;
  dailyBaselineEquitySol: number | null;
  pendingDailyBaselineWrite: PendingDailyBaselineWrite | null;
}

/** Retry the latest absolute baseline snapshot until metadata persistence succeeds. */
export function flushPendingDailyBaselineWrite(
  state: DailyBaselinePersistState,
): Effect.Effect<PendingDailyBaselineWrite | null, never> {
  return Effect.gen(function* () {
    const pending = state.pendingDailyBaselineWrite;
    if (pending === null) return null;
    const persisted = yield* persistDailyEquityBaseline(
      state.db,
      state.dailyBaselineScope,
      pending.baseline,
      pending.seedContributions,
    );
    return persisted && state.pendingDailyBaselineWrite === pending
      ? null
      : state.pendingDailyBaselineWrite;
  });
}

/** Queue the current in-memory baseline as the absolute write to persist/retry. */
export function queueDailyBaselinePersist(
  state: DailyBaselineQueueState,
  seedContributions: DailyBaselineSeedContributions | null,
): Effect.Effect<PendingDailyBaselineWrite | null, never> {
  const pending: PendingDailyBaselineWrite = {
    baseline: {
      day: state.dailyBaselineDay,
      equityUsd: state.dailyBaselineEquityUsd,
      equitySol: state.dailyBaselineEquitySol,
      solPriceUsd: state.dailyBaselineSolPriceUsd,
    },
    ...(seedContributions !== null ? { seedContributions } : undefined),
  };
  return flushPendingDailyBaselineWrite({
    db: state.db,
    dailyBaselineScope: state.dailyBaselineScope,
    pendingDailyBaselineWrite: pending,
  });
}

// Empty-reap baseline correction: subtract the position's SEED-TIME
// contribution (persisted with the baseline) from today's baseline, once, on
// the matching baseline day. The position's latest fallback mark can change
// during the day, so subtracting it would over/under-correct the baseline.
// Legacy baselines without a persisted contribution map fall back to the
// previous mark + seed-instant timestamp guard. Metadata persistence failures
// retain the absolute in-memory snapshot and retry later without reapplying
// the subtraction.
export function correctDailyBaselineForEmptyReap(
  state: EmptyReapBaselineState,
  input: {
    readonly markUsd: number;
    readonly positionTimestampMs: number;
    readonly positionId: string;
  },
): Effect.Effect<EmptyReapBaselineOutcome, never> {
  return Effect.gen(function* () {
    const unchanged: EmptyReapBaselineOutcome = {
      dailyBaselineSeedContributions: state.dailyBaselineSeedContributions,
      dailyBaselineEquityUsd: state.dailyBaselineEquityUsd,
      dailyBaselineEquitySol: state.dailyBaselineEquitySol,
      pendingDailyBaselineWrite: state.pendingDailyBaselineWrite,
    };
    const reapDayStart = new Date(Date.now()).setUTCHours(0, 0, 0, 0);
    const reapDay = new Date(reapDayStart).toISOString().slice(0, 10);
    if (reapDay !== state.dailyBaselineDay) return unchanged;
    const seedState =
      state.dailyBaselineSeedContributions !== null &&
      state.dailyBaselineSeedContributions.day === state.dailyBaselineDay
        ? state.dailyBaselineSeedContributions
        : null;
    if (seedState !== null) {
      if (!Object.prototype.hasOwnProperty.call(seedState.contributions, input.positionId)) {
        return unchanged;
      }
      const seededContributionUsd = seedState.contributions[input.positionId];
      const nextContributions = { ...seedState.contributions };
      delete nextContributions[input.positionId];
      const nextSeed: DailyBaselineSeedContributions = {
        day: seedState.day,
        contributions: nextContributions,
      };
      const corrected = applyEmptyReapBaselineCorrection({
        baselineDay: state.dailyBaselineDay,
        baselineEquityUsd: state.dailyBaselineEquityUsd,
        reapDay,
        reapMarkUsd: input.markUsd,
        isEmptyReap: true,
        positionTimestampMs: input.positionTimestampMs,
        seededContributionUsd,
      });
      const nextEquityUsd = corrected.adjusted ? corrected.equityUsd : state.dailyBaselineEquityUsd;
      let nextEquitySol = state.dailyBaselineEquitySol;
      if (corrected.adjusted) {
        const nextSolBaseline = solBaselineAfterEmptyReapCorrection(state, {
          seededContributionUsd,
          reapDay,
          positionTimestampMs: input.positionTimestampMs,
        });
        if (nextSolBaseline !== null) nextEquitySol = nextSolBaseline;
      }
      const nextPending = yield* queueDailyBaselinePersist(
        {
          db: state.db,
          dailyBaselineScope: state.dailyBaselineScope,
          dailyBaselineDay: state.dailyBaselineDay,
          dailyBaselineEquityUsd: nextEquityUsd,
          dailyBaselineEquitySol: nextEquitySol,
          dailyBaselineSolPriceUsd: state.dailyBaselineSolPriceUsd,
          pendingDailyBaselineWrite: state.pendingDailyBaselineWrite,
        },
        nextSeed,
      );
      return {
        dailyBaselineSeedContributions: nextSeed,
        dailyBaselineEquityUsd: nextEquityUsd,
        dailyBaselineEquitySol: nextEquitySol,
        pendingDailyBaselineWrite: nextPending,
      };
    }
    const corrected = applyEmptyReapBaselineCorrection({
      baselineDay: state.dailyBaselineDay,
      baselineEquityUsd: state.dailyBaselineEquityUsd,
      reapDay,
      reapMarkUsd: input.markUsd,
      isEmptyReap: true,
      positionTimestampMs: input.positionTimestampMs,
    });
    if (!corrected.adjusted) return unchanged;
    const nextPending = yield* queueDailyBaselinePersist(
      {
        db: state.db,
        dailyBaselineScope: state.dailyBaselineScope,
        dailyBaselineDay: state.dailyBaselineDay,
        dailyBaselineEquityUsd: corrected.equityUsd,
        dailyBaselineEquitySol: state.dailyBaselineEquitySol,
        dailyBaselineSolPriceUsd: state.dailyBaselineSolPriceUsd,
        pendingDailyBaselineWrite: state.pendingDailyBaselineWrite,
      },
      null,
    );
    return {
      dailyBaselineSeedContributions: state.dailyBaselineSeedContributions,
      dailyBaselineEquityUsd: corrected.equityUsd,
      dailyBaselineEquitySol: state.dailyBaselineEquitySol,
      pendingDailyBaselineWrite: nextPending,
    };
  });
}

/** Apply the explicit empty-reap outcome onto the runtime's baseline fields. */
export function applyEmptyReapBaselineOutcome(
  target: EmptyReapBaselineTarget,
  outcome: EmptyReapBaselineOutcome,
): void {
  target.dailyBaselineSeedContributions = outcome.dailyBaselineSeedContributions;
  target.dailyBaselineEquityUsd = outcome.dailyBaselineEquityUsd;
  target.dailyBaselineEquitySol = outcome.dailyBaselineEquitySol;
  target.pendingDailyBaselineWrite = outcome.pendingDailyBaselineWrite;
}
