/**
 * Pure config-interaction diagnostics for entry sizing. These checks never
 * clamp or loosen a gate — they only explain when a configured minimum ticket
 * is mathematically unreachable at the current equity/caps, so operators can
 * choose the threshold change explicitly.
 */

import { effectiveEntryMinTicketUsd } from "./entry-sizing.js";
import { hotWindowEmptyDepthBandReason } from "./hot-window.js";
import {
  RANGE_WIDTH_GATE_MAX_BINS,
  computeGeometricHalfWidthPct,
  minBinStepForRangeHalfWidthPct,
} from "./range-stats.js";

type EntryCapConflictCode =
  | "min-ticket-unreachable"
  | "min-ticket-open-positions"
  | "min-ticket-hot-window"
  | "min-ticket-launch"
  | "min-ticket-mint-authority-runner"
  | "hot-window-empty-depth-band"
  | "min-range-half-width-unreachable";

export interface EntryCapConflict {
  readonly code: EntryCapConflictCode;
  readonly message: string;
  readonly recommendations: ReadonlyArray<string>;
}

interface MinTicketCapInput {
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  /** Dust floor ENTRY_SIZE_FLOOR_USD (runtime min-ticket term, default $10). */
  readonly entrySizeFloorUsd?: number | undefined;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct?: number | undefined;
  readonly maxPerPoolAllocationPct: number;
  readonly equityUsd?: number | null | undefined;
  /**
   * The engine's EFFECTIVE minimum ticket (`Runtime.minEntrySizeUsdFor`), which
   * AX-CAP raises to the derived overhead floor. Absent = derive from the static
   * terms; present = the floor the execution tail will actually enforce, so the
   * diagnosis can never name a smaller floor than the engine applies.
   */
  readonly minTicketOverrideUsd?: number | undefined;
  /**
   * The engine's EFFECTIVE entry ceiling (`Runtime.maxEntrySizeUsdFor`), which
   * AX-CAP sets to the derived ticket while a policy is live — above the
   * percentage ceiling where the derived overhead floor demands it. Absent =
   * derive from the configured ceilings.
   */
  readonly maxEntryOverrideUsd?: number | undefined;
}

interface EntryCapConflictInput extends MinTicketCapInput {
  /** MAX_OPEN_POSITIONS: flags when slots × effectiveMinTicket exceeds equity. */
  readonly maxOpenPositions?: number | undefined;
  readonly hotWindowEnabled?: boolean | undefined;
  readonly hotWindowEntrySizeUsd?: number | undefined;
  readonly hotWindowMinSharePct?: number | undefined;
  readonly hotWindowMaxSharePct?: number | undefined;
  readonly hotWindowMinPoolTvlUsd?: number | undefined;
  readonly hotWindowMaxPoolTvlUsd?: number | undefined;
  readonly launchScanEnabled?: boolean | undefined;
  readonly launchExecutionEnabled?: boolean | undefined;
  readonly launchPositionMaxSizeUsd?: number | undefined;
  readonly mintAuthorityRunnerEnabled?: boolean | undefined;
  readonly mintAuthorityRunnerMaxSizeUsd?: number | undefined;
  /** MIN_RANGE_HALF_WIDTH_PCT: flags coverage floors impossible under the venue bin cap. */
  readonly minRangeHalfWidthPct?: number | undefined;
  /** Venue single-position width cap in bins (default 70 → half-width 34). */
  readonly maxSinglePositionWidthBins?: number | undefined;
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function pct(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

function floorTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const scaled = value * factor;
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(scaled)) * 4;
  return Math.floor(scaled + tolerance) / factor;
}

function ceilTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const scaled = value * factor;
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(scaled)) * 4;
  return Math.ceil(scaled - tolerance) / factor;
}

/** Upper-bound remedy: never exceed the computed cap (a rounded-up value would still fail). */
function usdAtMost(value: number): string {
  return `$${floorTo(value, 2).toFixed(2)}`;
}

function pctAtMost(fraction: number): string {
  return `${floorTo(fraction * 100, 1).toFixed(1)}%`;
}

/** Lower-bound remedy: never fall short of the computed requirement. */
function usdAtLeast(value: number): string {
  return `$${ceilTo(value, 2).toFixed(2)}`;
}

function pctAtLeast(fraction: number): string {
  return `${ceilTo(fraction * 100, 1).toFixed(1)}%`;
}

function positiveFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

function nonNegativeFinite(value: number | null | undefined): value is number {
  return value !== undefined && value !== null && Number.isFinite(value) && value >= 0;
}

interface ResolvedTicketBounds {
  readonly minTicket: number;
  readonly maxEntry: number;
  readonly minPctBinding: boolean;
  readonly minFloorBinding: boolean;
  readonly maxPctBinding: boolean;
  /** The AX-CAP derived floor is above every static term, so IT is the floor. */
  readonly minPolicyBinding: boolean;
  readonly equity: number | null;
}

interface TicketAttributionTerms {
  readonly floor: number;
  readonly usdMin: number;
  readonly staticFloor: number;
  readonly minPct: number;
}

/** Which knob is binding, derived from the same normalization the engine uses. */
function ticketAttributionTerms(
  input: MinTicketCapInput,
  equity: number | null,
): TicketAttributionTerms {
  const floor = nonNegativeFinite(input.entrySizeFloorUsd) ? input.entrySizeFloorUsd : 0;
  const usdMin = nonNegativeFinite(input.minEntrySizeUsd) ? input.minEntrySizeUsd : 0;
  const minPct =
    equity !== null && positiveFinite(input.minEntrySizePct) ? equity * input.minEntrySizePct : 0;
  return { floor, usdMin, staticFloor: Math.max(floor, usdMin), minPct };
}

/**
 * The doctor's read of the engine's own ticket bounds.
 *
 * `minTicket` is NOT computed here: it is `effectiveEntryMinTicketUsd`
 * (`engine/entry-sizing.ts`), the one definition the execution tail enforces.
 * Re-deriving
 * `max(ENTRY_SIZE_FLOOR_USD, MIN_ENTRY_SIZE_USD, equity × MIN_ENTRY_SIZE_PCT)`
 * in this module let the doctor advise an operator to change a knob the engine
 * does not read. The individual terms below exist only to ATTRIBUTE the
 * binding knob in the operator-facing message — never to produce the value.
 * `bench/config-conflicts-min-ticket.test.ts` pins the agreement through the
 * public conflict message, so this stays module-private.
 */
function resolveTicketBounds(input: MinTicketCapInput): ResolvedTicketBounds | null {
  if (!positiveFinite(input.maxEntrySizeUsd)) return null;
  const equity = nonNegativeFinite(input.equityUsd) ? input.equityUsd : null;
  const staticMinTicket = effectiveEntryMinTicketUsd({
    entrySizeFloorUsd: input.entrySizeFloorUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
    equityUsd: equity,
  });
  const overrideMin = positiveFinite(input.minTicketOverrideUsd) ? input.minTicketOverrideUsd : 0;
  const minTicket = Math.max(staticMinTicket, overrideMin);
  // Attribution terms, mirroring the engine's own normalization so a message
  // can name the binding knob (never the value).
  const terms = ticketAttributionTerms(input, equity);
  const maxPct =
    equity === null || !positiveFinite(input.maxEntrySizePct)
      ? null
      : equity * input.maxEntrySizePct;
  const configuredMax =
    maxPct === null ? input.maxEntrySizeUsd : Math.min(input.maxEntrySizeUsd, maxPct);
  // The engine's effective ceiling REPLACES the configured one (AX-CAP sets it to
  // the derived ticket, which can sit above the percentage ceiling and below it).
  // It is already clamped by the static MAX_ENTRY_SIZE_USD at its source.
  const maxEntry = positiveFinite(input.maxEntryOverrideUsd)
    ? input.maxEntryOverrideUsd
    : configuredMax;
  return {
    minTicket,
    maxEntry,
    minPctBinding: terms.minPct > terms.staticFloor,
    minFloorBinding: terms.floor > terms.usdMin,
    minPolicyBinding: overrideMin > staticMinTicket,
    maxPctBinding: maxPct !== null && maxPct < input.maxEntrySizeUsd,
    equity,
  };
}

function minimumLabel(input: MinTicketCapInput, bounds: ResolvedTicketBounds): string {
  if (bounds.minPolicyBinding) {
    return `the derived capital-policy floor (${usd(bounds.minTicket)})`;
  }
  if (bounds.minPctBinding && positiveFinite(input.minEntrySizePct)) {
    return `MIN_ENTRY_SIZE_PCT ${pct(input.minEntrySizePct)} (${usd(bounds.minTicket)})`;
  }
  if (bounds.minFloorBinding) {
    return `ENTRY_SIZE_FLOOR_USD ${usd(bounds.minTicket)}`;
  }
  return `MIN_ENTRY_SIZE_USD ${usd(bounds.minTicket)}`;
}

function maximumLabel(input: MinTicketCapInput, bounds: ResolvedTicketBounds): string {
  if (bounds.maxPctBinding && positiveFinite(input.maxEntrySizePct)) {
    return `MAX_ENTRY_SIZE_PCT ${pct(input.maxEntrySizePct)} (${usd(bounds.maxEntry)})`;
  }
  return `MAX_ENTRY_SIZE_USD ${usd(bounds.maxEntry)}`;
}

function minPctExceedsCap(
  minEntrySizePct: number | undefined,
  equity: number | null,
  capUsd: number,
): boolean {
  if (!positiveFinite(minEntrySizePct) || equity === null || equity <= 0) return false;
  return equity * minEntrySizePct > capUsd;
}

function lowerPctRemedy(
  minEntrySizePct: number | undefined,
  equity: number | null,
  bindingCapUsd: number,
): string | null {
  if (!positiveFinite(minEntrySizePct) || equity === null || equity <= 0) return null;
  if (equity * minEntrySizePct <= bindingCapUsd) return null;
  const pctAtCap = bindingCapUsd / equity;
  return `lower MIN_ENTRY_SIZE_PCT from ${pct(minEntrySizePct)} to at most ${pctAtMost(pctAtCap)}`;
}

function lowerUsdRemedy(minEntrySizeUsd: number | undefined, bindingCapUsd: number): string | null {
  if (!positiveFinite(minEntrySizeUsd) || minEntrySizeUsd <= bindingCapUsd) return null;
  return `lower MIN_ENTRY_SIZE_USD from ${usd(minEntrySizeUsd)} to at most ${usdAtMost(bindingCapUsd)}`;
}

function lowerFloorRemedy(
  entrySizeFloorUsd: number | undefined,
  bindingCapUsd: number,
): string | null {
  if (entrySizeFloorUsd === undefined || !positiveFinite(entrySizeFloorUsd)) return null;
  if (entrySizeFloorUsd <= bindingCapUsd) return null;
  return `lower ENTRY_SIZE_FLOOR_USD from ${usd(entrySizeFloorUsd)} to at most ${usdAtMost(bindingCapUsd)}`;
}

function lowerMinimumRemedies(
  input: MinTicketCapInput,
  bounds: ResolvedTicketBounds,
  bindingCapUsd: number = bounds.maxEntry,
): string[] {
  const remedies = [
    lowerPctRemedy(input.minEntrySizePct, bounds.equity, bindingCapUsd),
    lowerFloorRemedy(input.entrySizeFloorUsd, bindingCapUsd),
    lowerUsdRemedy(input.minEntrySizeUsd, bindingCapUsd),
  ].filter((remedy): remedy is string => remedy !== null);
  if (remedies.length > 0) return remedies;
  if (bounds.minFloorBinding) {
    return [
      `lower ENTRY_SIZE_FLOOR_USD from ${usd(bounds.minTicket)} to at most ${usdAtMost(bindingCapUsd)}`,
    ];
  }
  return [
    `lower MIN_ENTRY_SIZE_USD from ${usd(bounds.minTicket)} to at most ${usdAtMost(bindingCapUsd)}`,
  ];
}

function raiseMaximumRemedy(input: MinTicketCapInput, bounds: ResolvedTicketBounds): string {
  if (bounds.maxPctBinding && positiveFinite(input.maxEntrySizePct) && bounds.equity !== null) {
    const pctNeeded = bounds.equity > 0 ? bounds.minTicket / bounds.equity : 0;
    return `raise MAX_ENTRY_SIZE_PCT from ${pct(input.maxEntrySizePct)} to at least ${pctAtLeast(pctNeeded)}`;
  }
  return `raise MAX_ENTRY_SIZE_USD from ${usd(bounds.maxEntry)} to at least ${usdAtLeast(bounds.minTicket)}`;
}

function maxEntryBelowMinimumConflict(
  input: MinTicketCapInput,
  bounds: ResolvedTicketBounds,
): EntryCapConflict {
  return {
    code: "min-ticket-unreachable",
    message:
      `${maximumLabel(input, bounds)} < ${minimumLabel(input, bounds)} — ` +
      "every finalized ENTER is skipped at [min-ticket]; needs operator approval to change",
    recommendations: [
      raiseMaximumRemedy(input, bounds),
      ...lowerMinimumRemedies(input, bounds),
      "disable the percentage bounds (MIN_ENTRY_SIZE_PCT=0 / MAX_ENTRY_SIZE_PCT=0) or set MIN_ENTRY_SIZE_USD=0",
    ],
  };
}

// A percentage minimum above the per-pool allocation or entry-ceiling
// percentage is scale-invariant: raising equity raises both sides
// proportionally, so it can never make the ticket reachable — regardless of
// which minimum currently binds.
function minPctExceedsAllocationOrCeiling(
  source: MinTicketCapInput,
  maxPerPoolAllocationPct: number,
): boolean {
  const minPct = source.minEntrySizePct;
  if (!positiveFinite(minPct)) return false;
  if (minPct > maxPerPoolAllocationPct) return true;
  return positiveFinite(source.maxEntrySizePct) && minPct > source.maxEntrySizePct;
}

function allocationConflictRecommendations(input: {
  readonly source: MinTicketCapInput;
  readonly bounds: ResolvedTicketBounds;
  readonly minTicket: number;
  readonly maxEntry: number;
  readonly equity: number;
  readonly effectiveCap: number;
  readonly maxPerPoolAllocationPct: number;
  readonly requiredEquity: number | null;
}): string[] {
  const recommendations: string[] = [];
  if (
    input.requiredEquity !== null &&
    !minPctExceedsAllocationOrCeiling(input.source, input.maxPerPoolAllocationPct)
  ) {
    recommendations.push(
      `raise equity to at least ${usdAtLeast(input.requiredEquity)} (from ${usd(input.equity)}) so ${pct(input.maxPerPoolAllocationPct)} covers the minimum`,
    );
  }
  if (input.equity > 0) {
    const pctNeeded = input.minTicket / input.equity;
    recommendations.push(
      `raise MAX_PER_POOL_ALLOCATION_PCT from ${pct(input.maxPerPoolAllocationPct)} to at least ${pctAtLeast(pctNeeded)}`,
    );
  }
  if (input.bounds.maxPctBinding) {
    recommendations.push(raiseMaximumRemedy(input.source, input.bounds));
  }
  recommendations.push(...lowerMinimumRemedies(input.source, input.bounds, input.effectiveCap));
  const pctStillExceedsCap =
    input.bounds.minPctBinding ||
    minPctExceedsCap(input.source.minEntrySizePct, input.bounds.equity, input.effectiveCap);
  recommendations.push(
    pctStillExceedsCap
      ? "lower MIN_ENTRY_SIZE_PCT or raise MAX_ENTRY_SIZE_PCT before changing static USD values"
      : "set MIN_ENTRY_SIZE_USD=0 to disable the min-ticket guard",
  );
  return recommendations;
}

function allocationCappedConflict(
  input: MinTicketCapInput & {
    readonly bounds: ResolvedTicketBounds;
    readonly minTicket: number;
    readonly maxEntry: number;
    readonly equity: number;
  },
): EntryCapConflict | null {
  const allocationCap = input.equity * input.maxPerPoolAllocationPct;
  const effectiveCap = Math.min(input.maxEntry, allocationCap);
  if (!(effectiveCap < input.minTicket)) return null;
  const requiredEquity =
    input.maxPerPoolAllocationPct > 0 ? input.minTicket / input.maxPerPoolAllocationPct : null;
  const requiredDetail =
    requiredEquity !== null
      ? `equity needed at ${pct(input.maxPerPoolAllocationPct)}: ${usd(requiredEquity)}`
      : "MAX_PER_POOL_ALLOCATION_PCT is 0 — allocation blocks every ENTER";
  return {
    code: "min-ticket-unreachable",
    message:
      `${minimumLabel(input, input.bounds)} is unreachable: min(${maximumLabel(input, input.bounds)}, ` +
      `equity ${usd(input.equity)} × MAX_PER_POOL_ALLOCATION_PCT ${pct(input.maxPerPoolAllocationPct)} = ` +
      `${usd(allocationCap)}) = ${usd(effectiveCap)} < ${usd(input.minTicket)} — every ENTER is skipped at ` +
      `[min-ticket]; binding cap: ${allocationCap < input.maxEntry ? "MAX_PER_POOL_ALLOCATION_PCT" : maximumLabel(input, input.bounds)}; ` +
      `${requiredDetail}; needs operator approval to change`,
    recommendations: allocationConflictRecommendations({
      source: input,
      bounds: input.bounds,
      minTicket: input.minTicket,
      maxEntry: input.maxEntry,
      equity: input.equity,
      effectiveCap,
      maxPerPoolAllocationPct: input.maxPerPoolAllocationPct,
      requiredEquity,
    }),
  };
}

/**
 * Flag when `MIN_ENTRY_SIZE_USD` is unreachable under the configured entry
 * ceiling and per-pool allocation cap. `equityUsd` is optional because
 * offline config surfaces (doctor/config show) may not know live equity; when
 * it is supplied, `min(MAX_ENTRY_SIZE_USD, equity × MAX_PER_POOL_ALLOCATION_PCT)`
 * is compared against the minimum ticket exactly as the final sizing gates do.
 */
export function diagnoseMinTicketCap(input: MinTicketCapInput): EntryCapConflict | null {
  const bounds = resolveTicketBounds(input);
  if (bounds === null) return null;
  if (!Number.isFinite(input.maxPerPoolAllocationPct) || input.maxPerPoolAllocationPct < 0) {
    return null;
  }
  if (!positiveFinite(bounds.minTicket)) return null;
  if (bounds.maxEntry < bounds.minTicket) {
    return maxEntryBelowMinimumConflict(input, bounds);
  }
  if (!nonNegativeFinite(input.equityUsd)) return null;
  return allocationCappedConflict({
    ...input,
    bounds,
    minTicket: bounds.minTicket,
    maxEntry: bounds.maxEntry,
    equity: input.equityUsd,
  });
}

/**
 * Effective lane size after the equity caps that apply to every ENTER:
 * equity × MAX_PER_POOL_ALLOCATION_PCT and the positive global percentage
 * ceiling equity × MAX_ENTRY_SIZE_PCT. The static USD ceiling is deliberately
 * excluded — it only bounds the conservative normal lane.
 */
function laneCapUsd(input: EntryCapConflictInput, laneSizeUsd: number): number {
  if (!nonNegativeFinite(input.equityUsd)) return laneSizeUsd;
  let capped = Math.min(laneSizeUsd, Math.max(0, input.equityUsd * input.maxPerPoolAllocationPct));
  if (positiveFinite(input.maxEntrySizePct)) {
    capped = Math.min(capped, Math.max(0, input.equityUsd * input.maxEntrySizePct));
  }
  return capped;
}

function hotWindowConflict(
  input: EntryCapConflictInput,
  minTicket: number,
  bounds: ResolvedTicketBounds,
): EntryCapConflict | null {
  if (input.hotWindowEnabled !== true) return null;
  if (!positiveFinite(input.hotWindowEntrySizeUsd)) return null;
  const hotSize = input.hotWindowEntrySizeUsd;
  const effectiveHotSize = laneCapUsd(input, hotSize);
  if (!(effectiveHotSize < minTicket)) return null;
  const equityDetail = nonNegativeFinite(input.equityUsd)
    ? `; allocation-capped hot size ${usd(effectiveHotSize)}`
    : "";
  return {
    code: "min-ticket-hot-window",
    message:
      `HOT_WINDOW_ENTRY_SIZE_USD ${usd(hotSize)}${equityDetail} is below ` +
      `${minimumLabel(input, bounds)} — hot-window ENTERs are skipped at [min-ticket] while ` +
      "the hot lane still owns the pool that cycle, blocking normal/launch selection; needs operator approval to change",
    recommendations: [
      `raise HOT_WINDOW_ENTRY_SIZE_USD to at least ${usd(minTicket)}`,
      ...lowerMinimumRemedies(input, bounds, effectiveHotSize),
      "set HOT_WINDOW_ENABLED=false to stop the lane owning pools",
    ],
  };
}

function launchConflict(
  input: EntryCapConflictInput,
  minTicket: number,
  bounds: ResolvedTicketBounds,
): EntryCapConflict | null {
  if (input.launchScanEnabled !== true) return null;
  if (input.launchExecutionEnabled !== true) return null;
  if (!positiveFinite(input.launchPositionMaxSizeUsd)) return null;
  const launchSize = input.launchPositionMaxSizeUsd;
  const effectiveLaunchSize = laneCapUsd(input, launchSize);
  if (!(effectiveLaunchSize < minTicket)) return null;
  const capDetail =
    effectiveLaunchSize < launchSize
      ? ` (effective size ${usd(effectiveLaunchSize)} after equity caps)`
      : "";
  return {
    code: "min-ticket-launch",
    message:
      `LAUNCH_POSITION_MAX_SIZE_USD ${usd(launchSize)}${capDetail} < ` +
      `${minimumLabel(input, bounds)} — every launch-lane ENTER is skipped at [min-ticket]; ` +
      "needs operator approval to change",
    recommendations: [
      `raise LAUNCH_POSITION_MAX_SIZE_USD to at least ${usd(minTicket)}`,
      ...lowerMinimumRemedies(input, bounds, effectiveLaunchSize),
    ],
  };
}

function hotWindowDepthConflict(input: EntryCapConflictInput): EntryCapConflict | null {
  if (input.hotWindowEnabled !== true) return null;
  if (!positiveFinite(input.hotWindowEntrySizeUsd)) return null;
  const minPoolTvlUsd = input.hotWindowMinPoolTvlUsd;
  const minSharePct = input.hotWindowMinSharePct;
  if (!nonNegativeFinite(minPoolTvlUsd) || !positiveFinite(minSharePct)) return null;
  const reason = hotWindowEmptyDepthBandReason({
    entrySizeUsd: input.hotWindowEntrySizeUsd,
    minPoolTvlUsd,
    maxPoolTvlUsd: input.hotWindowMaxPoolTvlUsd,
    minSharePct,
  });
  if (reason === null) return null;
  const maxShareTvl = input.hotWindowEntrySizeUsd / minSharePct;
  const minEntryForBand = minPoolTvlUsd * minSharePct;
  const maxShareForBand = minPoolTvlUsd > 0 ? input.hotWindowEntrySizeUsd / minPoolTvlUsd : 0;
  return {
    code: "hot-window-empty-depth-band",
    message:
      `${reason} — no pool can ever satisfy the hot-window TVL band; ` +
      "hot-window ENTERs are mathematically unreachable and the lane keeps owning pools it can never enter; " +
      "needs operator approval to change",
    recommendations: [
      `raise HOT_WINDOW_ENTRY_SIZE_USD to at least ${usd(minEntryForBand)} (so entry/minShare >= min pool TVL)`,
      `lower HOT_WINDOW_MIN_SHARE_PCT to at most ${pct(maxShareForBand)} (so entry/minShare >= min pool TVL)`,
      `lower HOT_WINDOW_MIN_POOL_TVL_USD to below ${usd(maxShareTvl)}`,
      "set HOT_WINDOW_ENABLED=false to stop the lane owning pools until the band is fixed",
    ],
  };
}

/** Runtime ceiling for `MARKET_SCAN_MIN_BIN_STEP` (engine/config/sections/market-scan.ts). */
const MARKET_SCAN_MIN_BIN_STEP_MAX = 100;

/**
 * Geometric range-width config conflict: `MIN_RANGE_HALF_WIDTH_PCT` is
 * mathematically impossible under the Meteora single-position bin cap when the
 * implied minimum binStep is above the standard-pool ceiling (20) or the floor
 * itself exceeds 10% each side. Every ENTER/REBALANCE on an affected pool is
 * skipped at `[range-width]`, so surface the exact implied binStep at startup,
 * `prism config show`, and doctor.
 */
function rangeWidthConflict(input: EntryCapConflictInput): EntryCapConflict | null {
  const minPct = input.minRangeHalfWidthPct;
  if (!positiveFinite(minPct)) return null;
  const maxBins = positiveFinite(input.maxSinglePositionWidthBins)
    ? Math.floor(input.maxSinglePositionWidthBins)
    : RANGE_WIDTH_GATE_MAX_BINS;
  const halfCap = Math.floor((maxBins - 1) / 2);
  const minBinStep = minBinStepForRangeHalfWidthPct(minPct, maxBins);
  if (minBinStep === null) return null;
  if (!(minBinStep > 20 || minPct > 10)) return null;
  const maxCoverageAtStandardStep = computeGeometricHalfWidthPct(halfCap, 20);
  return {
    code: "min-range-half-width-unreachable",
    message:
      `MIN_RANGE_HALF_WIDTH_PCT ${minPct}% each side is unreachable on standard pools: ` +
      `the Meteora ${maxBins}-bin single-position cap (half-width ${halfCap} bins) requires ` +
      `binStep >= ${minBinStep}, so every pool with binStep < ${minBinStep} is skipped at ` +
      "[range-width] on every ENTER/REBALANCE; needs operator approval to change",
    recommendations: [
      `lower MIN_RANGE_HALF_WIDTH_PCT from ${minPct}% to at most ${pctAtMost(maxCoverageAtStandardStep / 100)} (max coverage at binStep 20, half-width ${halfCap} bins)`,
      ...(minBinStep <= MARKET_SCAN_MIN_BIN_STEP_MAX
        ? [
            `raise MARKET_SCAN_MIN_BIN_STEP to at least ${minBinStep} (drops every pool with binStep < ${minBinStep} from the scan universe)`,
          ]
        : []),
      "set MIN_RANGE_HALF_WIDTH_PCT=0 to disable the price-coverage floor",
    ],
  };
}

function openPositionsConflict(
  input: EntryCapConflictInput,
  bounds: ResolvedTicketBounds,
): EntryCapConflict | null {
  const maxOpenPositions = input.maxOpenPositions;
  if (!positiveFinite(maxOpenPositions)) return null;
  if (!positiveFinite(bounds.minTicket)) return null;
  if (!nonNegativeFinite(input.equityUsd)) return null;
  const equity = input.equityUsd;
  const required = maxOpenPositions * bounds.minTicket;
  if (!(required > equity)) return null;
  const maxAffordableSlots = Math.max(0, Math.floor(equity / bounds.minTicket));
  const maxTicketPerSlot = equity / maxOpenPositions;
  return {
    code: "min-ticket-open-positions",
    message:
      `MAX_OPEN_POSITIONS ${maxOpenPositions} × ${minimumLabel(input, bounds)} = ${usd(required)} > ` +
      `equity ${usd(equity)} — only ${maxAffordableSlots}/${Math.floor(maxOpenPositions)} slots are fundable ` +
      "at the effective minimum ticket; later slots starve; needs operator approval to change",
    recommendations: [
      `raise equity to at least ${usdAtLeast(required)} (from ${usd(equity)}) to fund ${Math.floor(maxOpenPositions)} slots`,
      `lower MAX_OPEN_POSITIONS from ${Math.floor(maxOpenPositions)} to at most ${maxAffordableSlots > 0 ? maxAffordableSlots : 1}`,
      ...lowerMinimumRemedies(input, bounds, maxTicketPerSlot),
    ],
  };
}

function mintAuthorityRunnerConflict(
  input: EntryCapConflictInput,
  minTicket: number,
  bounds: ResolvedTicketBounds,
): EntryCapConflict | null {
  if (input.mintAuthorityRunnerEnabled !== true) return null;
  if (!positiveFinite(input.mintAuthorityRunnerMaxSizeUsd)) return null;
  const runnerSize = input.mintAuthorityRunnerMaxSizeUsd;
  const effectiveRunnerSize = laneCapUsd(input, runnerSize);
  if (!(effectiveRunnerSize < minTicket)) return null;
  const capDetail =
    effectiveRunnerSize < runnerSize
      ? ` (effective size ${usd(effectiveRunnerSize)} after equity caps)`
      : "";
  return {
    code: "min-ticket-mint-authority-runner",
    message:
      `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD ${usd(runnerSize)}${capDetail} < ` +
      `${minimumLabel(input, bounds)} — mint-authority-exempt runner ENTERs are clamped below ` +
      "the minimum and skipped at [min-ticket]; needs operator approval to change",
    recommendations: [
      `raise MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD to at least ${usd(minTicket)}`,
      ...lowerMinimumRemedies(input, bounds, effectiveRunnerSize),
      "set MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER=false to disable the exemption",
    ],
  };
}

/**
 * Lane-specific config interactions that systematically skip every ENTER in a
 * lane before/after allocation. All are diagnostics only.
 */
export function diagnoseEntryCapConflicts(input: EntryCapConflictInput): EntryCapConflict[] {
  const bounds = resolveTicketBounds(input);
  const conflicts: Array<EntryCapConflict | null> = [
    hotWindowDepthConflict(input),
    rangeWidthConflict(input),
  ];
  if (bounds === null || !positiveFinite(bounds.minTicket)) {
    return conflicts.filter((conflict): conflict is EntryCapConflict => conflict !== null);
  }
  conflicts.push(
    diagnoseMinTicketCap(input),
    openPositionsConflict(input, bounds),
    hotWindowConflict(input, bounds.minTicket, bounds),
    launchConflict(input, bounds.minTicket, bounds),
    mintAuthorityRunnerConflict(input, bounds.minTicket, bounds),
  );
  return conflicts.filter((conflict): conflict is EntryCapConflict => conflict !== null);
}

/** Compact human line for logs/status: message plus operator-approval options. */
export function formatEntryCapConflict(conflict: EntryCapConflict): string {
  const options = conflict.recommendations.map((item) => `${item} (needs user approval)`);
  return `${conflict.message} — options: ${options.join("; ")}`;
}
