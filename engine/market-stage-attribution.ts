/**
 * Market-stage attribution (pure, read-only reporting).
 *
 * Slices closed positions by the market stage recorded at ENTER (from the
 * ENTER event metadata) so operators have measured per-stage PnL and win-rate
 * evidence before enabling the market-stage policy. Unstamped/legacy closes
 * land in the `unknown` bucket — never guessed from history.
 */

import {
  classifyLedgerRow,
  emptyQuarantineByReason,
  type QuarantineReason,
} from "./ledger-classification.js";
import type { MarketStage } from "./market-stage.js";

const MARKET_STAGE_ORDER: ReadonlyArray<MarketStage> = [
  "growth",
  "reversal",
  "crash",
  "thin",
  "unknown",
];

export interface MarketStageAttributionClose {
  readonly marketStage: string | null | undefined;
  readonly realizedPnlUsd: number | null;
  readonly depositedUsd?: number | null | undefined;
  readonly provenanceKind?: string | null | undefined;
  readonly emptyReap?: boolean | null | undefined;
  readonly entryFillVerified?: boolean | null | undefined;
  readonly repaired?: boolean | null | undefined;
}

interface MarketStageAttributionRow {
  readonly marketStage: MarketStage;
  readonly closes: number;
  readonly pricedCloses: number;
  readonly wins: number;
  readonly losses: number;
  readonly winRate: number | null;
  readonly netPnlUsd: number;
  readonly avgWinUsd: number | null;
  readonly avgLossUsd: number | null;
  readonly profitFactor: number | null;
  readonly expectancyUsd: number | null;
}

export interface MarketStageAttributionReport {
  readonly rows: ReadonlyArray<MarketStageAttributionRow>;
  readonly quarantinedCloses: number;
  readonly quarantinedByReason: Readonly<Record<QuarantineReason, number>>;
}

interface StageAccumulator {
  closes: number;
  pricedCloses: number;
  wins: number;
  losses: number;
  netPnlUsd: number;
  grossProfitUsd: number;
  grossLossUsd: number;
}

function emptyAccumulator(): StageAccumulator {
  return {
    closes: 0,
    pricedCloses: 0,
    wins: 0,
    losses: 0,
    netPnlUsd: 0,
    grossProfitUsd: 0,
    grossLossUsd: 0,
  };
}

function normalizeStage(value: string | null | undefined): MarketStage {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === "growth" ||
    normalized === "reversal" ||
    normalized === "crash" ||
    normalized === "thin"
  ) {
    return normalized;
  }
  return "unknown";
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function applyClose(acc: StageAccumulator, close: MarketStageAttributionClose): void {
  acc.closes += 1;
  const realized = close.realizedPnlUsd;
  if (realized === null || !Number.isFinite(realized)) return;
  acc.pricedCloses += 1;
  acc.netPnlUsd += realized;
  if (realized > 0) {
    acc.wins += 1;
    acc.grossProfitUsd += realized;
  } else if (realized < 0) {
    acc.losses += 1;
    acc.grossLossUsd += Math.abs(realized);
  }
}

function toRow(stage: MarketStage, acc: StageAccumulator): MarketStageAttributionRow {
  return {
    marketStage: stage,
    closes: acc.closes,
    pricedCloses: acc.pricedCloses,
    wins: acc.wins,
    losses: acc.losses,
    winRate: ratio(acc.wins, acc.wins + acc.losses),
    netPnlUsd: acc.netPnlUsd,
    avgWinUsd: ratio(acc.grossProfitUsd, acc.wins),
    avgLossUsd: acc.losses > 0 ? -(acc.grossLossUsd / acc.losses) : null,
    profitFactor: acc.grossLossUsd > 0 ? acc.grossProfitUsd / acc.grossLossUsd : null,
    expectancyUsd: ratio(acc.netPnlUsd, acc.pricedCloses),
  };
}

export function buildMarketStageAttribution(
  allCloses: ReadonlyArray<MarketStageAttributionClose>,
): MarketStageAttributionReport {
  const accumulators = new Map<MarketStage, StageAccumulator>();
  const quarantinedByReason = emptyQuarantineByReason();
  let quarantinedCloses = 0;

  for (const close of allCloses) {
    const classification = classifyLedgerRow({
      depositedUsd: close.depositedUsd,
      realizedPnlUsd: close.realizedPnlUsd,
      provenanceKind: close.provenanceKind,
      emptyReap: close.emptyReap,
      entryFillVerified: close.entryFillVerified,
      repaired: close.repaired,
    });
    const callerOmitsClassificationFields =
      close.depositedUsd === undefined &&
      close.provenanceKind == null &&
      close.emptyReap == null &&
      close.entryFillVerified == null;
    if (
      !classification.economic &&
      classification.quarantineReason !== null &&
      !callerOmitsClassificationFields
    ) {
      quarantinedCloses += 1;
      quarantinedByReason[classification.quarantineReason] += 1;
      continue;
    }
    const stage = normalizeStage(close.marketStage);
    const acc = accumulators.get(stage) ?? emptyAccumulator();
    accumulators.set(stage, acc);
    applyClose(acc, close);
  }

  const rows = MARKET_STAGE_ORDER.filter((stage) => accumulators.has(stage)).map((stage) =>
    toRow(stage, accumulators.get(stage)!),
  );
  return { rows, quarantinedCloses, quarantinedByReason };
}
