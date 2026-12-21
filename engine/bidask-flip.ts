/**
 * Bid-ask flip-up policy (pure).
 *
 * When a bid-ask position is left out of range (price below the lower bin the
 * position holds the base token X as a bag), the manual playbook withdraws
 * that token and re-lists it as a bid-ask ask ladder ABOVE market, so a bounce
 * sells the bag into strength. The engine's generic OOR path recenters/exits
 * instead, so this lane is an explicit, flag-gated REBALANCE decision that
 * only fires on the exact OOR-below shape and stays fail-closed on every
 * guard (shape, launch-lane ownership, stale mark, bonus-stage ownership,
 * fee density, falling-knife drawdown, cooldown).
 */

export interface PlannedFlipRange {
  readonly newLowerBinId: number;
  readonly newUpperBinId: number;
}

/**
 * Ask-ladder target range: wholly above the active bin (gap bins cleared),
 * width = 2 × halfWidth. Null on unusable inputs.
 */
export function planBidaskFlipRange(input: {
  readonly activeBinId: number;
  readonly halfWidthBins: number;
  readonly gapBins: number;
}): PlannedFlipRange | null {
  const halfWidth = Math.floor(input.halfWidthBins);
  const gapBins = Math.floor(input.gapBins);
  if (!Number.isFinite(input.activeBinId) || !Number.isInteger(input.activeBinId)) return null;
  if (!Number.isFinite(halfWidth) || halfWidth < 1) return null;
  if (!Number.isFinite(gapBins) || gapBins < 1) return null;
  const newLowerBinId = input.activeBinId + gapBins;
  const newUpperBinId = newLowerBinId + 2 * halfWidth;
  if (newLowerBinId <= input.activeBinId) return null;
  if (newUpperBinId <= newLowerBinId) return null;
  return { newLowerBinId, newUpperBinId };
}

export interface BidaskFlipFacts {
  readonly enabled: boolean;
  /** Position's stored entry distribution (migration v40). */
  readonly entryDistribution: string | null | undefined;
  readonly positionMode: string | null | undefined;
  readonly launchRunner: boolean | null | undefined;
  readonly paperTrading: boolean;
  readonly positionPubKey: string | null;
  readonly staleRead: boolean;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly timeSinceRebalanceMs: number;
  readonly cooldownMs: number;
  /** Data-API measured fee density per day (fees24h / tvl); null when unmeasured. */
  readonly feeDensityPerDay: number | null;
  /** Minimum measured fee density per day required to flip; 0 disables. */
  readonly minFeeDensityPerDay: number;
  /** Known ~24h price change (fraction, e.g. -0.30); null when unknown. */
  readonly known24hPriceChangePct: number | null;
  /** Block flips when the known 24h drop is at/beyond this fraction; 0 disables. */
  readonly maxDrawdown24hPct: number;
  readonly bonusStageActive: boolean;
  readonly halfWidthBins: number;
  readonly gapBins: number;
}

export interface BidaskFlipDecision {
  readonly flip: boolean;
  readonly reason: string;
  readonly range: PlannedFlipRange | null;
}

function noFlip(reason: string): BidaskFlipDecision {
  return { flip: false, reason, range: null };
}

function ownershipBlockReason(facts: BidaskFlipFacts): string | null {
  if (facts.entryDistribution !== "bidask") {
    return `entry shape ${facts.entryDistribution ?? "unknown"} is not bidask`;
  }
  // Launch lane owns its positions (proper runners are launch-mode by
  // provenance). The launchRunner flag alone must not block the normal
  // lane: legacy rows stored it for any dip-offset entry.
  if (facts.positionMode === "launch") {
    return "launch/runner lane owns this position";
  }
  if (facts.paperTrading && facts.positionPubKey !== null) {
    return "paper row must not reshape a live-tracked position";
  }
  return null;
}

function stateBlockReason(facts: BidaskFlipFacts): string | null {
  if (facts.staleRead) return "stale mark — flip blocked";
  if (facts.bonusStageActive) return "bonus stage owns the token-side hold";
  if (!(facts.activeBinId < facts.lowerBinId)) {
    return `active bin ${facts.activeBinId} not below range [${facts.lowerBinId}, ${facts.upperBinId}]`;
  }
  if (!(facts.timeSinceRebalanceMs >= facts.cooldownMs)) return "flip cooldown active";
  return null;
}

function feeBlockReason(facts: BidaskFlipFacts): string | null {
  if (!(facts.minFeeDensityPerDay > 0)) return null;
  const density = facts.feeDensityPerDay;
  if (density === null || !Number.isFinite(density)) return "fee density unmeasured";
  if (density < facts.minFeeDensityPerDay) {
    return `fee density ${density.toFixed(6)} below floor ${facts.minFeeDensityPerDay}`;
  }
  return null;
}

function drawdownBlockReason(facts: BidaskFlipFacts): string | null {
  if (!(facts.maxDrawdown24hPct > 0)) return null;
  const change = facts.known24hPriceChangePct;
  if (change === null || !Number.isFinite(change)) return "24h price change unmeasured";
  if (change > -facts.maxDrawdown24hPct) return null;
  return `falling knife: known 24h change ${(change * 100).toFixed(1)}%`;
}

/**
 * Decide whether a held position should flip to an above-market bid-ask ask
 * ladder this cycle. Fail-closed: every unknown guard blocks the flip.
 */
export function evaluateBidaskFlip(facts: BidaskFlipFacts): BidaskFlipDecision {
  if (!facts.enabled) return noFlip("bidask-flip disabled");
  const block =
    ownershipBlockReason(facts) ??
    stateBlockReason(facts) ??
    feeBlockReason(facts) ??
    drawdownBlockReason(facts);
  if (block !== null) return noFlip(block);
  const range = planBidaskFlipRange({
    activeBinId: facts.activeBinId,
    halfWidthBins: facts.halfWidthBins,
    gapBins: facts.gapBins,
  });
  if (range === null) return noFlip("invalid flip range");
  return {
    flip: true,
    reason: `[bidask-flip] OOR below [${facts.lowerBinId}, ${facts.upperBinId}] at bin ${facts.activeBinId} — withdraw token bag and list bid-ask asks above market [${range.newLowerBinId}, ${range.newUpperBinId}]`,
    range,
  };
}
