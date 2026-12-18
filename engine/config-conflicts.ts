/**
 * Pure config-interaction diagnostics for entry sizing. These checks never
 * clamp or loosen a gate — they only explain when a configured minimum ticket
 * is mathematically unreachable at the current equity/caps, so operators can
 * choose the threshold change explicitly.
 */

export type EntryCapConflictCode =
  | "min-ticket-unreachable"
  | "min-ticket-hot-window"
  | "min-ticket-launch"
  | "min-ticket-mint-authority-runner";

export interface EntryCapConflict {
  readonly code: EntryCapConflictCode;
  readonly message: string;
  readonly recommendations: ReadonlyArray<string>;
}

export interface MinTicketCapInput {
  readonly minEntrySizeUsd?: number | undefined;
  readonly minEntrySizePct?: number | undefined;
  readonly maxEntrySizeUsd: number;
  readonly maxEntrySizePct?: number | undefined;
  readonly maxPerPoolAllocationPct: number;
  readonly equityUsd?: number | null | undefined;
}

export interface EntryCapConflictInput extends MinTicketCapInput {
  readonly hotWindowEnabled?: boolean | undefined;
  readonly hotWindowEntrySizeUsd?: number | undefined;
  readonly launchScanEnabled?: boolean | undefined;
  readonly launchExecutionEnabled?: boolean | undefined;
  readonly launchPositionMaxSizeUsd?: number | undefined;
  readonly mintAuthorityRunnerEnabled?: boolean | undefined;
  readonly mintAuthorityRunnerMaxSizeUsd?: number | undefined;
}

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function pct(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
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
  readonly maxPctBinding: boolean;
  readonly equity: number | null;
}

function resolveTicketBounds(input: MinTicketCapInput): ResolvedTicketBounds | null {
  if (!positiveFinite(input.maxEntrySizeUsd)) return null;
  const equity = nonNegativeFinite(input.equityUsd) ? input.equityUsd : null;
  const staticMin = nonNegativeFinite(input.minEntrySizeUsd) ? input.minEntrySizeUsd : 0;
  const staticMax = input.maxEntrySizeUsd;
  const minPct =
    equity !== null && positiveFinite(input.minEntrySizePct) ? equity * input.minEntrySizePct : 0;
  const maxPct =
    equity !== null && positiveFinite(input.maxEntrySizePct)
      ? equity * input.maxEntrySizePct
      : null;
  const minTicket = Math.max(staticMin, minPct);
  const maxEntry = maxPct === null ? staticMax : Math.min(staticMax, maxPct);
  return {
    minTicket,
    maxEntry,
    minPctBinding: minPct > staticMin,
    maxPctBinding: maxPct !== null && maxPct < staticMax,
    equity,
  };
}

function minimumLabel(input: MinTicketCapInput, bounds: ResolvedTicketBounds): string {
  if (bounds.minPctBinding && positiveFinite(input.minEntrySizePct)) {
    return `MIN_ENTRY_SIZE_PCT ${pct(input.minEntrySizePct)} (${usd(bounds.minTicket)})`;
  }
  return `MIN_ENTRY_SIZE_USD ${usd(bounds.minTicket)}`;
}

function maximumLabel(input: MinTicketCapInput, bounds: ResolvedTicketBounds): string {
  if (bounds.maxPctBinding && positiveFinite(input.maxEntrySizePct)) {
    return `MAX_ENTRY_SIZE_PCT ${pct(input.maxEntrySizePct)} (${usd(bounds.maxEntry)})`;
  }
  return `MAX_ENTRY_SIZE_USD ${usd(bounds.maxEntry)}`;
}

function lowerMinimumRemedy(
  input: MinTicketCapInput,
  bounds: ResolvedTicketBounds,
  bindingCapUsd: number = bounds.maxEntry,
): string {
  if (bounds.minPctBinding && positiveFinite(input.minEntrySizePct) && bounds.equity !== null) {
    const pctAtCap = bounds.equity > 0 ? bindingCapUsd / bounds.equity : 0;
    return `lower MIN_ENTRY_SIZE_PCT from ${pct(input.minEntrySizePct)} to at most ${pct(pctAtCap)}`;
  }
  return `lower MIN_ENTRY_SIZE_USD from ${usd(bounds.minTicket)} to at most ${usd(bindingCapUsd)}`;
}

function raiseMaximumRemedy(input: MinTicketCapInput, bounds: ResolvedTicketBounds): string {
  if (bounds.maxPctBinding && positiveFinite(input.maxEntrySizePct) && bounds.equity !== null) {
    const pctNeeded = bounds.equity > 0 ? bounds.minTicket / bounds.equity : 0;
    return `raise MAX_ENTRY_SIZE_PCT from ${pct(input.maxEntrySizePct)} to at least ${pct(pctNeeded)}`;
  }
  return `raise MAX_ENTRY_SIZE_USD from ${usd(bounds.maxEntry)} to at least ${usd(bounds.minTicket)}`;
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
      lowerMinimumRemedy(input, bounds),
      "disable the percentage bounds (MIN_ENTRY_SIZE_PCT=0 / MAX_ENTRY_SIZE_PCT=0) or set MIN_ENTRY_SIZE_USD=0",
    ],
  };
}

function requiredAllocationPct(equity: number, minTicket: number): number | null {
  return equity > 0 ? minTicket / equity : null;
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
  // A percentage minimum above the per-pool allocation percentage is
  // scale-invariant: raising equity raises both sides proportionally, so it
  // can never make the ticket reachable.
  const pctFloorExceedsAllocation =
    input.bounds.minPctBinding &&
    positiveFinite(input.source.minEntrySizePct) &&
    input.source.minEntrySizePct > input.maxPerPoolAllocationPct;
  if (input.requiredEquity !== null && !pctFloorExceedsAllocation) {
    recommendations.push(
      `raise equity to at least ${usd(input.requiredEquity)} (from ${usd(input.equity)}) so ${pct(input.maxPerPoolAllocationPct)} covers the minimum`,
    );
  }
  const pctNeeded = requiredAllocationPct(input.equity, input.minTicket);
  if (pctNeeded !== null) {
    recommendations.push(
      `raise MAX_PER_POOL_ALLOCATION_PCT from ${pct(input.maxPerPoolAllocationPct)} to at least ${pct(pctNeeded)}`,
    );
  }
  if (input.bounds.maxPctBinding) {
    recommendations.push(raiseMaximumRemedy(input.source, input.bounds));
  }
  recommendations.push(lowerMinimumRemedy(input.source, input.bounds, input.effectiveCap));
  if (input.bounds.minPctBinding) {
    recommendations.push(
      "lower MIN_ENTRY_SIZE_PCT or raise MAX_ENTRY_SIZE_PCT before changing static USD values",
    );
  } else {
    recommendations.push("set MIN_ENTRY_SIZE_USD=0 to disable the min-ticket guard");
  }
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

function hotWindowConflict(
  input: EntryCapConflictInput,
  minTicket: number,
  bounds: ResolvedTicketBounds,
): EntryCapConflict | null {
  if (input.hotWindowEnabled !== true) return null;
  if (!positiveFinite(input.hotWindowEntrySizeUsd)) return null;
  const hotSize = input.hotWindowEntrySizeUsd;
  const allocationCap = nonNegativeFinite(input.equityUsd)
    ? input.equityUsd * input.maxPerPoolAllocationPct
    : null;
  const effectiveHotSize = allocationCap === null ? hotSize : Math.min(hotSize, allocationCap);
  if (!(effectiveHotSize < minTicket)) return null;
  const equityDetail =
    allocationCap === null ? "" : `; allocation-capped hot size ${usd(effectiveHotSize)}`;
  return {
    code: "min-ticket-hot-window",
    message:
      `HOT_WINDOW_ENTRY_SIZE_USD ${usd(hotSize)}${equityDetail} is below ` +
      `${minimumLabel(input, bounds)} — hot-window ENTERs are skipped at [min-ticket] while ` +
      "the hot lane still owns the pool that cycle, blocking normal/launch selection; needs operator approval to change",
    recommendations: [
      `raise HOT_WINDOW_ENTRY_SIZE_USD to at least ${usd(minTicket)}`,
      lowerMinimumRemedy(input, bounds, effectiveHotSize),
      "set HOT_WINDOW_ENABLED=false to stop the lane owning pools",
    ],
  };
}

function allocationCappedLaneSize(
  equityUsd: number | null | undefined,
  maxPerPoolAllocationPct: number,
  laneSizeUsd: number,
): number {
  if (!nonNegativeFinite(equityUsd)) return laneSizeUsd;
  return Math.min(laneSizeUsd, Math.max(0, equityUsd * maxPerPoolAllocationPct));
}

function launchConflict(
  input: EntryCapConflictInput,
  minTicket: number,
  bounds: ResolvedTicketBounds,
): EntryCapConflict | null {
  if (input.launchScanEnabled !== true) return null;
  if (input.launchExecutionEnabled !== true) return null;
  if (!positiveFinite(input.launchPositionMaxSizeUsd)) return null;
  if (input.launchPositionMaxSizeUsd >= minTicket) return null;
  const effectiveLaunchSize = allocationCappedLaneSize(
    input.equityUsd,
    input.maxPerPoolAllocationPct,
    input.launchPositionMaxSizeUsd,
  );
  return {
    code: "min-ticket-launch",
    message:
      `LAUNCH_POSITION_MAX_SIZE_USD ${usd(input.launchPositionMaxSizeUsd)} < ` +
      `${minimumLabel(input, bounds)} — every launch-lane ENTER is skipped at [min-ticket]; ` +
      "needs operator approval to change",
    recommendations: [
      `raise LAUNCH_POSITION_MAX_SIZE_USD to at least ${usd(minTicket)}`,
      lowerMinimumRemedy(
        input,
        bounds,
        Math.min(effectiveLaunchSize, input.launchPositionMaxSizeUsd),
      ),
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
  if (input.mintAuthorityRunnerMaxSizeUsd >= minTicket) return null;
  const effectiveRunnerSize = allocationCappedLaneSize(
    input.equityUsd,
    input.maxPerPoolAllocationPct,
    input.mintAuthorityRunnerMaxSizeUsd,
  );
  return {
    code: "min-ticket-mint-authority-runner",
    message:
      `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD ${usd(input.mintAuthorityRunnerMaxSizeUsd)} < ` +
      `${minimumLabel(input, bounds)} — mint-authority-exempt runner ENTERs are clamped below ` +
      "the minimum and skipped at [min-ticket]; needs operator approval to change",
    recommendations: [
      `raise MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD to at least ${usd(minTicket)}`,
      lowerMinimumRemedy(
        input,
        bounds,
        Math.min(effectiveRunnerSize, input.mintAuthorityRunnerMaxSizeUsd),
      ),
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
  if (bounds === null || !positiveFinite(bounds.minTicket)) return [];
  const conflicts = [
    diagnoseMinTicketCap(input),
    hotWindowConflict(input, bounds.minTicket, bounds),
    launchConflict(input, bounds.minTicket, bounds),
    mintAuthorityRunnerConflict(input, bounds.minTicket, bounds),
  ];
  return conflicts.filter((conflict): conflict is EntryCapConflict => conflict !== null);
}

/** Compact human line for logs/status: message plus operator-approval options. */
export function formatEntryCapConflict(conflict: EntryCapConflict): string {
  const options = conflict.recommendations.map((item) => `${item} (needs user approval)`);
  return `${conflict.message} — options: ${options.join("; ")}`;
}
