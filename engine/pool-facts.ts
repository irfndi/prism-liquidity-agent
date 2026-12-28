/**
 * Venue-normalized pool/position facts in basis points.
 *
 * Gates ask geometry questions (in range, edge distance, drift, spacing) over
 * integer bps so the same gate serves bin venues, tick venues and future EVM
 * chains. Bin-only fields (active/lower/upper bin, bin step, drift bins and
 * bin utilization) are exposed only when the venue descriptor declares the
 * matching capability; on every other venue they read `null` and the gate
 * decides from the explicit `inRange` / bps fields instead of assuming DLMM.
 *
 * Missing or malformed inputs fail closed to `null` — never a fabricated zero.
 */
import { venueById, type VenueId } from "./venue.js";
import { priceFromTick } from "./venue-math.js";

/** Bps grid: 1.0 fraction = 10_000 bps. */
const BPS_SCALE = 10_000;

type PoolOorSide = "above" | "below";

export interface PoolFactsInput {
  readonly venue: VenueId;
  /** Current pool price (tokenY per tokenX), when the source carries one. */
  readonly currentPrice?: number | null | undefined;
  /** Price bounds of the position range, when known. */
  readonly lowerPrice?: number | null | undefined;
  readonly upperPrice?: number | null | undefined;
  /** Bin geometry (bin venues only). */
  readonly activeBinId?: number | null | undefined;
  readonly lowerBinId?: number | null | undefined;
  readonly upperBinId?: number | null | undefined;
  readonly binStep?: number | null | undefined;
  /** Tick geometry (concentrated-tick venues only). */
  readonly currentTick?: number | null | undefined;
  readonly lowerTick?: number | null | undefined;
  readonly upperTick?: number | null | undefined;
  readonly tickSpacing?: number | null | undefined;
  /** Explicit spacing in bps, when already normalized at the edge. */
  readonly spacingBps?: number | null | undefined;
  /** Recent drift, in venue-native units. */
  readonly netDriftBins?: number | null | undefined;
  readonly netDriftTicks?: number | null | undefined;
  /** Bin utilization in ppm (bin venues declaring `hasBinUtilization`). */
  readonly binUtilizationPpm?: number | null | undefined;
  /** Explicit OOR flags from a caller that observed them directly. */
  readonly outOfRange?: boolean | null | undefined;
  readonly oorSide?: PoolOorSide | null | undefined;
}

export interface PoolFacts {
  readonly venue: VenueId;
  readonly chainId: string;
  readonly pricingModel: string;
  readonly ranged: boolean;
  /** Bin step / tick spacing in bps; null when the venue has no spacing. */
  readonly spacingBps: number | null;
  readonly currentPrice: number | null;
  /** In-range for ranged venues; null for constant-product / unknown. */
  readonly inRange: boolean | null;
  readonly oorSide: PoolOorSide | null;
  /** Signed distance to the lower edge in bps (+ inside, − below). */
  readonly lowerEdgeDistanceBps: number | null;
  /** Signed distance to the upper edge in bps (+ inside, − above). */
  readonly upperEdgeDistanceBps: number | null;
  /** Range width in bps; null when not ranged or geometry unknown. */
  readonly rangeWidthBps: number | null;
  /** Signed drift in bps; null when the venue is not ranged or unknown. */
  readonly netDriftBps: number | null;
  /** Bin-only fields: null unless the venue descriptor is a bin venue. */
  readonly activeBinId: number | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly binStep: number | null;
  readonly netDriftBins: number | null;
  readonly binUtilizationPpm: number | null;
  /** Tick-only fields: null unless the venue is a concentrated-tick venue. */
  readonly currentTick: number | null;
  readonly lowerTick: number | null;
  readonly upperTick: number | null;
  readonly tickSpacing: number | null;
}

function safeInt(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isSafeInteger(value) ? value : null;
}

function positiveFinite(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function positiveSpacing(value: number | null | undefined): number | null {
  return value !== null && value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : null;
}

function bpsDistance(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }
  const bps = Math.round((numerator / denominator) * BPS_SCALE);
  return Number.isSafeInteger(bps) ? bps : null;
}

function safeMul(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  const product = a * b;
  return Number.isSafeInteger(product) ? product : null;
}

/**
 * Project venue-native pool/position observations onto normalized integer
 * facts. Capability-gated fields read null when the venue lacks them.
 */
// oxlint-disable-next-line complexity -- single capability-gated boundary projection over venue-native inputs.
export function projectPoolFacts(input: PoolFactsInput): PoolFacts {
  const descriptor = venueById(input.venue);
  const pricingModel = descriptor.pricingModel;
  const isBins = pricingModel === "bins";
  const isTicks = pricingModel === "concentrated-ticks";
  const ranged = descriptor.ranged;

  const binStep = isBins ? positiveSpacing(input.binStep) : null;
  const tickSpacing = isTicks ? positiveSpacing(input.tickSpacing) : null;
  const spacingBps = isBins
    ? (binStep ?? positiveSpacing(input.spacingBps))
    : isTicks
      ? (tickSpacing ?? positiveSpacing(input.spacingBps))
      : null;

  const activeBinId = isBins ? safeInt(input.activeBinId) : null;
  const lowerBinId = isBins ? safeInt(input.lowerBinId) : null;
  const upperBinId = isBins ? safeInt(input.upperBinId) : null;
  const netDriftBins = isBins ? safeInt(input.netDriftBins) : null;

  const currentTick = isTicks ? safeInt(input.currentTick) : null;
  const lowerTick = isTicks ? safeInt(input.lowerTick) : null;
  const upperTick = isTicks ? safeInt(input.upperTick) : null;
  const netDriftTicks = isTicks ? safeInt(input.netDriftTicks) : null;

  const binUtilizationPpm = descriptor.hasBinUtilization ? safeInt(input.binUtilizationPpm) : null;

  const currentPrice = positiveFinite(input.currentPrice);
  const lowerPrice = positiveFinite(input.lowerPrice);
  const upperPrice = positiveFinite(input.upperPrice);

  let inRange: boolean | null = null;
  let lowerEdgeDistanceBps: number | null = null;
  let upperEdgeDistanceBps: number | null = null;
  let rangeWidthBps: number | null = null;
  let oorSide: PoolOorSide | null = null;

  if (ranged) {
    if (currentPrice !== null && lowerPrice !== null && upperPrice !== null) {
      lowerEdgeDistanceBps = bpsDistance(currentPrice - lowerPrice, lowerPrice);
      upperEdgeDistanceBps = bpsDistance(upperPrice - currentPrice, upperPrice);
      rangeWidthBps = bpsDistance(upperPrice - lowerPrice, lowerPrice);
      inRange = currentPrice >= lowerPrice && currentPrice <= upperPrice;
      oorSide = currentPrice > upperPrice ? "above" : currentPrice < lowerPrice ? "below" : null;
    } else if (
      isBins &&
      activeBinId !== null &&
      lowerBinId !== null &&
      upperBinId !== null &&
      spacingBps !== null
    ) {
      lowerEdgeDistanceBps = safeMul(activeBinId - lowerBinId, spacingBps);
      upperEdgeDistanceBps = safeMul(upperBinId - activeBinId, spacingBps);
      rangeWidthBps = safeMul(upperBinId - lowerBinId, spacingBps);
      inRange = activeBinId >= lowerBinId && activeBinId <= upperBinId;
      oorSide = activeBinId > upperBinId ? "above" : activeBinId < lowerBinId ? "below" : null;
    } else if (
      isTicks &&
      currentTick !== null &&
      lowerTick !== null &&
      upperTick !== null &&
      spacingBps !== null
    ) {
      const currentTickPrice = priceFromTick(currentTick);
      const lowerTickPrice = priceFromTick(lowerTick);
      const upperTickPrice = priceFromTick(upperTick);
      if (currentTickPrice !== null && lowerTickPrice !== null && upperTickPrice !== null) {
        lowerEdgeDistanceBps = bpsDistance(currentTickPrice - lowerTickPrice, lowerTickPrice);
        upperEdgeDistanceBps = bpsDistance(upperTickPrice - currentTickPrice, upperTickPrice);
        rangeWidthBps = bpsDistance(upperTickPrice - lowerTickPrice, lowerTickPrice);
        inRange = currentTick >= lowerTick && currentTick < upperTick;
        oorSide = currentTick >= upperTick ? "above" : currentTick < lowerTick ? "below" : null;
      }
    } else if (input.outOfRange === true || input.outOfRange === false) {
      inRange = !input.outOfRange;
      oorSide = inRange ? null : (input.oorSide ?? null);
    }
  }

  const netDriftBps = isBins
    ? safeMul(netDriftBins, spacingBps)
    : isTicks
      ? safeMul(netDriftTicks, spacingBps)
      : null;

  return Object.freeze({
    venue: input.venue,
    chainId: descriptor.chainId,
    pricingModel,
    ranged,
    spacingBps,
    currentPrice,
    inRange,
    oorSide,
    lowerEdgeDistanceBps,
    upperEdgeDistanceBps,
    rangeWidthBps,
    netDriftBps,
    activeBinId,
    lowerBinId,
    upperBinId,
    binStep,
    netDriftBins,
    binUtilizationPpm,
    currentTick,
    lowerTick,
    upperTick,
    tickSpacing,
  });
}

/**
 * Drift ENTER gate over bps facts: rejects (true) when drift is unknown or
 * sits below the configured bin floor expressed in bps. For a bin venue the
 * arithmetic is identical to the legacy integer-bin comparison
 * (`netDriftBins < maxNegativeDriftBins`) because drift and floor are both
 * scaled by the same positive spacing.
 */
export function driftGateRejectedFromFacts(
  facts: PoolFacts,
  maxNegativeDriftBins: number | null,
): boolean {
  if (!facts.ranged) return true;
  if (facts.netDriftBps === null || facts.spacingBps === null || maxNegativeDriftBins === null) {
    return true;
  }
  const floorBps = safeMul(maxNegativeDriftBins, facts.spacingBps);
  if (floorBps === null) return true;
  return facts.netDriftBps < floorBps;
}
