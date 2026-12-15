import { Effect } from "effect";
import type { PositionRecord } from "./db-service.js";
import type { DbApi } from "./services.js";

/** Paper EXIT/REBALANCE metadata shape consumed by the ledger replay. */
export interface PaperRebalanceMetadata {
  readonly modeledCostUsd?: number;
  readonly topUpUsd?: number;
  readonly compounded?: boolean;
  readonly scaleIn?: boolean;
}

export interface PaperPositionEvent {
  readonly event: string;
  readonly positionId: string | null;
  readonly valueUsd?: number | null;
  readonly metadata: string | null;
}

export function parsePaperRebalanceMetadata(raw: string): PaperRebalanceMetadata | null {
  try {
    // SAFETY: Metadata is written by the paper executor; numeric consumers validate finite non-negative values before arithmetic.
    return JSON.parse(raw) as PaperRebalanceMetadata;
  } catch {
    return null;
  }
}

function finiteNonNegativeNumber(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function finiteNonNegativeValue(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && finiteNonNegativeNumber(value) ? value : null;
}

interface PaperLedgerCapital {
  entryUsd: number;
  scaleInUsd: number;
  rebalanceCostUsd: number;
  hasEntry: boolean;
}

function paperFreshScaleInUsd(
  metadata: PaperRebalanceMetadata | null,
  position: PositionRecord | undefined,
): number {
  const topUpUsd = finiteNonNegativeValue(metadata?.topUpUsd);
  return metadata?.scaleIn === true &&
    metadata.compounded !== true &&
    position?.launchRunner === true
    ? (topUpUsd ?? 0)
    : 0;
}

function applyPaperCapitalEvent(
  capital: PaperLedgerCapital,
  event: PaperPositionEvent,
  position: PositionRecord | undefined,
): void {
  if (event.event === "ENTER") {
    const entryUsd = finiteNonNegativeValue(event.valueUsd);
    if (entryUsd !== null) {
      capital.entryUsd += entryUsd;
      capital.hasEntry = true;
    }
    return;
  }
  if (event.event !== "REBALANCE" || event.metadata === null) return;
  const metadata = parsePaperRebalanceMetadata(event.metadata);
  if (metadata === null) return;
  const modeledCostUsd = finiteNonNegativeValue(metadata.modeledCostUsd);
  if (modeledCostUsd !== null) capital.rebalanceCostUsd += modeledCostUsd;
  capital.scaleInUsd += paperFreshScaleInUsd(metadata, position);
}

function replayPaperCapitalEvents(
  events: ReadonlyArray<PaperPositionEvent>,
  openPaperIds: ReadonlySet<string>,
  openPaperById: ReadonlyMap<string, PositionRecord>,
  capitalByPosition: Map<string, PaperLedgerCapital>,
): void {
  for (const event of events) {
    const positionId = event.positionId;
    if (positionId === null || !openPaperIds.has(positionId)) continue;
    const capital = capitalByPosition.get(positionId) ?? {
      entryUsd: 0,
      scaleInUsd: 0,
      rebalanceCostUsd: 0,
      hasEntry: false,
    };
    applyPaperCapitalEvent(capital, event, openPaperById.get(positionId));
    capitalByPosition.set(positionId, capital);
  }
}

function committedPaperCapitalUsd(
  position: PositionRecord,
  capital: PaperLedgerCapital | undefined,
): number {
  if (!Number.isFinite(position.depositedUsd)) return 0;
  const committedUsd =
    capital?.hasEntry === true ? capital.entryUsd + capital.scaleInUsd : position.depositedUsd;
  return Number.isFinite(committedUsd) ? committedUsd : position.depositedUsd;
}

function paperRebalanceCostForPosition(capital: PaperLedgerCapital | undefined): number {
  const costUsd = capital?.rebalanceCostUsd ?? 0;
  return finiteNonNegativeNumber(costUsd) ? costUsd : 0;
}

/** Paper cash ledger: seed + closed realized P&L - open committed capital and rebalance costs. */
export function loadPaperCashLedger(
  db: DbApi,
  seedUsd: number,
  allPositions: ReadonlyArray<PositionRecord>,
): Effect.Effect<number, never, never> {
  return Effect.gen(function* () {
    // AX-PERF: SQL SUM over closed paper rows (the JS reduce below only
    // needed the total, not every closed row).
    const closedPaperRealizedUsd = yield* db
      .getPaperClosedRealizedSum()
      .pipe(Effect.catch(() => Effect.succeed(0)));
    const openPaperPositions = allPositions.filter((pos) => pos.positionPubKey === null);
    const openPaperIds = new Set(openPaperPositions.map((pos) => pos.positionId));
    const openPaperById = new Map(openPaperPositions.map((pos) => [pos.positionId, pos]));
    const capitalByPosition = new Map<string, PaperLedgerCapital>();
    for (const poolAddress of new Set(openPaperPositions.map((pos) => pos.poolAddress))) {
      const events = yield* db
        .getPositionEvents(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed([])));
      replayPaperCapitalEvents(events, openPaperIds, openPaperById, capitalByPosition);
    }
    const openPaperCapitalUsd = openPaperPositions.reduce(
      (sum, pos) => sum + committedPaperCapitalUsd(pos, capitalByPosition.get(pos.positionId)),
      0,
    );
    const openPaperRebalanceCostsUsd = openPaperPositions.reduce(
      (sum, pos) => sum + paperRebalanceCostForPosition(capitalByPosition.get(pos.positionId)),
      0,
    );
    return Math.max(
      seedUsd + closedPaperRealizedUsd - openPaperCapitalUsd - openPaperRebalanceCostsUsd,
      0,
    );
  });
}
