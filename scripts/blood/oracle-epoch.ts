// Frozen oracle for the epoch comparator Blood kernel family (used by the
// fixture generator and the parity gate). Production consumes the Blood kernel
// directly; this copy keeps the frozen expectations honest.
import type { ConfigHistoryEvent } from "../../engine/config-history.js";

export function epochWindowContainsOracle(
  closedAtMs: number,
  startedAtMs: number,
  endedAtMs: number | null,
): boolean {
  return closedAtMs >= startedAtMs && (endedAtMs === null || closedAtMs < endedAtMs);
}

export function configEpochBucketOracle(
  appliedAts: ReadonlyArray<number>,
  openedAtMs: number,
): number {
  let matched = -1;
  for (let index = 0; index < appliedAts.length; index += 1) {
    if (appliedAts[index]! <= openedAtMs) matched = index;
    else break;
  }
  return matched;
}

export interface EpochCandidateOrderKeyOracle {
  readonly flagged: boolean;
  readonly startedAtMs: number;
}

export function epochCandidatePrecedesOracle(
  a: EpochCandidateOrderKeyOracle,
  b: EpochCandidateOrderKeyOracle,
): boolean {
  if (a.flagged !== b.flagged) return a.flagged;
  return a.startedAtMs > b.startedAtMs;
}

export function epochSampleComparableOracle(
  currentPriced: number,
  previousPriced: number,
  minPricedTrades: number,
): boolean {
  return currentPriced >= minPricedTrades && previousPriced >= minPricedTrades;
}

interface AppliedConfigEventOracle extends ConfigHistoryEvent {
  readonly appliedAt: number;
}

function appliedConfigEventsOracle(
  history: ReadonlyArray<ConfigHistoryEvent>,
): ReadonlyArray<AppliedConfigEventOracle> {
  return history
    .filter((event): event is AppliedConfigEventOracle => event.appliedAt !== null)
    .sort((left, right) =>
      left.appliedAt === right.appliedAt
        ? left.timestamp - right.timestamp
        : left.appliedAt - right.appliedAt,
    );
}

export function epochLookbackStartOracle(
  markers: ReadonlyArray<{ readonly startedAtMs: number }>,
  history: ReadonlyArray<ConfigHistoryEvent>,
): number | null {
  const markerStarts = markers.map((marker) => marker.startedAtMs);
  const appliedStarts = appliedConfigEventsOracle(history).map((event) => event.appliedAt);
  const deployStart =
    markerStarts.length >= 2
      ? markerStarts[markerStarts.length - 2]
      : markerStarts[markerStarts.length - 1];
  const configStart =
    appliedStarts.length >= 2
      ? appliedStarts[appliedStarts.length - 2]
      : appliedStarts[appliedStarts.length - 1];
  const starts = [deployStart, configStart].filter(
    (value): value is number => value !== undefined && Number.isFinite(value),
  );
  return starts.length === 0 ? null : Math.min(...starts);
}
