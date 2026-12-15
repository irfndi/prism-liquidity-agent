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
  readonly maxEntrySizeUsd: number;
  readonly maxPerPoolAllocationPct: number;
  readonly equityUsd?: number | null | undefined;
  /** Name of the ceiling being compared (defaults to MAX_ENTRY_SIZE_USD). */
  readonly ceilingLabel?: string | undefined;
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

const DEFAULT_CEILING_LABEL = "MAX_ENTRY_SIZE_USD";

function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function pctPrecise(fraction: number): string {
  return `${(fraction * 100).toFixed(2)}%`;
}

function roundUpUsd(value: number): number {
  return Math.ceil(value * 100 - 1e-9) / 100;
}

function roundDownUsd(value: number): number {
  return Math.floor(value * 100 + 1e-9) / 100;
}

function roundUpAllocationFraction(value: number): number {
  return Math.ceil(value * 10_000 - 1e-9) / 10_000;
}

function positiveFinite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

function nonNegativeFinite(value: number | null | undefined): value is number {
  return value !== undefined && value !== null && Number.isFinite(value) && value >= 0;
}

function ceilingLabelOf(input: MinTicketCapInput): string {
  return input.ceilingLabel ?? DEFAULT_CEILING_LABEL;
}

function maxEntryBelowMinimumConflict(
  maxEntry: number,
  minTicket: number,
  ceilingLabel: string,
): EntryCapConflict {
  return {
    code: "min-ticket-unreachable",
    message:
      `${ceilingLabel} ${usd(maxEntry)} < MIN_ENTRY_SIZE_USD ${usd(minTicket)} — ` +
      `ENTERs sized by ${ceilingLabel} are skipped at [min-ticket]; needs operator approval to change`,
    recommendations: [
      `raise ${ceilingLabel} from ${usd(maxEntry)} to at least ${usd(minTicket)}`,
      `lower MIN_ENTRY_SIZE_USD from ${usd(minTicket)} to at most ${usd(roundDownUsd(maxEntry))}`,
      "set MIN_ENTRY_SIZE_USD=0 to disable the min-ticket guard",
    ],
  };
}

function zeroAllocationConflict(
  minTicket: number,
  maxEntry: number,
  ceilingLabel: string,
): EntryCapConflict {
  return {
    code: "min-ticket-unreachable",
    message:
      `MAX_PER_POOL_ALLOCATION_PCT is 0 — per-pool allocation blocks every ENTER before sizing ` +
      `(MIN_ENTRY_SIZE_USD ${usd(minTicket)} is unreachable under ${ceilingLabel} ${usd(maxEntry)}); ` +
      "needs operator approval to change",
    recommendations: [
      "raise MAX_PER_POOL_ALLOCATION_PCT above 0 so the per-pool allocation cap is positive",
      "set MIN_ENTRY_SIZE_USD=0 if the minimum ticket is not intended to gate entries",
    ],
  };
}

function allocationConflictRecommendations(input: {
  readonly minTicket: number;
  readonly equity: number;
  readonly effectiveCap: number;
  readonly maxPerPoolAllocationPct: number;
  readonly requiredEquity: number | null;
}): string[] {
  const recommendations: string[] = [];
  if (input.requiredEquity !== null) {
    recommendations.push(
      `raise equity to at least ${usd(roundUpUsd(input.requiredEquity))} (from ${usd(input.equity)}) so ${pctPrecise(input.maxPerPoolAllocationPct)} covers the minimum`,
    );
  }
  if (input.equity > 0 && input.maxPerPoolAllocationPct > 0) {
    const pctNeeded = roundUpAllocationFraction(input.minTicket / input.equity);
    recommendations.push(
      `raise MAX_PER_POOL_ALLOCATION_PCT from ${input.maxPerPoolAllocationPct} to at least ${pctNeeded} (${pctPrecise(pctNeeded)})`,
    );
  }
  recommendations.push(
    `lower MIN_ENTRY_SIZE_USD from ${usd(input.minTicket)} to at most ${usd(roundDownUsd(input.effectiveCap))}`,
    "set MIN_ENTRY_SIZE_USD=0 to disable the min-ticket guard",
  );
  return recommendations;
}

function allocationCappedConflict(
  input: MinTicketCapInput & {
    readonly minTicket: number;
    readonly maxEntry: number;
    readonly equity: number;
  },
): EntryCapConflict | null {
  const allocationCap = input.equity * input.maxPerPoolAllocationPct;
  const effectiveCap = Math.min(input.maxEntry, allocationCap);
  if (!(effectiveCap < input.minTicket)) return null;
  const ceilingLabel = ceilingLabelOf(input);
  const requiredEquity =
    input.maxPerPoolAllocationPct > 0 ? input.minTicket / input.maxPerPoolAllocationPct : null;
  const requiredDetail =
    requiredEquity !== null
      ? `equity needed at ${pctPrecise(input.maxPerPoolAllocationPct)}: ${usd(roundUpUsd(requiredEquity))}`
      : "MAX_PER_POOL_ALLOCATION_PCT is 0 — allocation blocks every ENTER";
  return {
    code: "min-ticket-unreachable",
    message:
      `MIN_ENTRY_SIZE_USD ${usd(input.minTicket)} is unreachable at the current cap: min(${ceilingLabel} ${usd(input.maxEntry)}, ` +
      `equity ${usd(input.equity)} × MAX_PER_POOL_ALLOCATION_PCT ${pctPrecise(input.maxPerPoolAllocationPct)} = ` +
      `${usd(allocationCap)}) = ${usd(effectiveCap)} < ${usd(input.minTicket)} — finalized ENTERs capped by ${ceilingLabel} at this size are skipped at ` +
      `[min-ticket]; binding cap: ${allocationCap < input.maxEntry ? "MAX_PER_POOL_ALLOCATION_PCT" : ceilingLabel}; ` +
      `${requiredDetail}; needs operator approval to change`,
    recommendations: allocationConflictRecommendations({
      minTicket: input.minTicket,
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
  if (!positiveFinite(input.minEntrySizeUsd)) return null;
  if (!positiveFinite(input.maxEntrySizeUsd)) return null;
  if (!Number.isFinite(input.maxPerPoolAllocationPct) || input.maxPerPoolAllocationPct < 0) {
    return null;
  }
  const ceilingLabel = ceilingLabelOf(input);
  if (input.maxEntrySizeUsd < input.minEntrySizeUsd) {
    return maxEntryBelowMinimumConflict(input.maxEntrySizeUsd, input.minEntrySizeUsd, ceilingLabel);
  }
  if (input.maxPerPoolAllocationPct === 0) {
    return zeroAllocationConflict(input.minEntrySizeUsd, input.maxEntrySizeUsd, ceilingLabel);
  }
  if (!nonNegativeFinite(input.equityUsd)) return null;
  return allocationCappedConflict({
    ...input,
    minTicket: input.minEntrySizeUsd,
    maxEntry: input.maxEntrySizeUsd,
    equity: input.equityUsd,
  });
}

function hotWindowRecommendations(input: {
  readonly hotSize: number;
  readonly minTicket: number;
  readonly effectiveHotSize: number;
  readonly equityUsd: number | undefined;
  readonly maxPerPoolAllocationPct: number;
}): string[] {
  const recommendations: string[] = [];
  if (input.hotSize < input.minTicket) {
    recommendations.push(
      `raise HOT_WINDOW_ENTRY_SIZE_USD from ${usd(input.hotSize)} to at least ${usd(input.minTicket)}`,
    );
  }
  if (nonNegativeFinite(input.equityUsd) && input.maxPerPoolAllocationPct > 0) {
    const allocationCap = input.equityUsd * input.maxPerPoolAllocationPct;
    if (allocationCap < input.minTicket) {
      const requiredEquity = input.minTicket / input.maxPerPoolAllocationPct;
      recommendations.push(
        `raise equity to at least ${usd(roundUpUsd(requiredEquity))} (from ${usd(input.equityUsd)}) so ${pctPrecise(input.maxPerPoolAllocationPct)} covers the minimum`,
      );
      if (input.equityUsd > 0) {
        const pctNeeded = roundUpAllocationFraction(input.minTicket / input.equityUsd);
        recommendations.push(
          `raise MAX_PER_POOL_ALLOCATION_PCT from ${input.maxPerPoolAllocationPct} to at least ${pctNeeded} (${pctPrecise(pctNeeded)})`,
        );
      }
    }
  }
  recommendations.push(
    `lower MIN_ENTRY_SIZE_USD from ${usd(input.minTicket)} to at most ${usd(roundDownUsd(input.effectiveHotSize))}`,
    "set HOT_WINDOW_ENABLED=false to stop the lane owning pools",
  );
  return recommendations;
}

function hotWindowConflict(
  input: EntryCapConflictInput,
  minTicket: number,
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
    allocationCap === null ? "" : ` / allocation-capped effective size ${usd(effectiveHotSize)}`;
  return {
    code: "min-ticket-hot-window",
    message:
      `HOT_WINDOW_ENTRY_SIZE_USD ${usd(hotSize)}${equityDetail} is below ` +
      `MIN_ENTRY_SIZE_USD ${usd(minTicket)} — hot-window ENTERs are skipped at [min-ticket] while ` +
      "the hot lane still owns the pool that cycle, blocking normal/launch selection; needs operator approval to change",
    recommendations: hotWindowRecommendations({
      hotSize,
      minTicket,
      effectiveHotSize,
      equityUsd: nonNegativeFinite(input.equityUsd) ? input.equityUsd : undefined,
      maxPerPoolAllocationPct: input.maxPerPoolAllocationPct,
    }),
  };
}

function launchConflict(input: EntryCapConflictInput, minTicket: number): EntryCapConflict | null {
  if (input.launchScanEnabled !== true) return null;
  if (input.launchExecutionEnabled !== true) return null;
  if (!positiveFinite(input.launchPositionMaxSizeUsd)) return null;
  if (input.launchPositionMaxSizeUsd >= minTicket) return null;
  return {
    code: "min-ticket-launch",
    message:
      `LAUNCH_POSITION_MAX_SIZE_USD ${usd(input.launchPositionMaxSizeUsd)} < ` +
      `MIN_ENTRY_SIZE_USD ${usd(minTicket)} — every launch-lane ENTER is skipped at [min-ticket]; ` +
      "needs operator approval to change",
    recommendations: [
      `raise LAUNCH_POSITION_MAX_SIZE_USD to at least ${usd(minTicket)}`,
      `lower MIN_ENTRY_SIZE_USD to at most ${usd(roundDownUsd(input.launchPositionMaxSizeUsd))}`,
    ],
  };
}

function mintAuthorityRunnerConflict(
  input: EntryCapConflictInput,
  minTicket: number,
): EntryCapConflict | null {
  if (input.mintAuthorityRunnerEnabled !== true) return null;
  if (!positiveFinite(input.mintAuthorityRunnerMaxSizeUsd)) return null;
  if (input.mintAuthorityRunnerMaxSizeUsd >= minTicket) return null;
  return {
    code: "min-ticket-mint-authority-runner",
    message:
      `MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD ${usd(input.mintAuthorityRunnerMaxSizeUsd)} < ` +
      `MIN_ENTRY_SIZE_USD ${usd(minTicket)} — mint-authority-exempt runner ENTERs are clamped below ` +
      "the minimum and skipped at [min-ticket]; needs operator approval to change",
    recommendations: [
      `raise MARKET_SCAN_MINT_AUTHORITY_RUNNER_MAX_SIZE_USD to at least ${usd(minTicket)}`,
      `lower MIN_ENTRY_SIZE_USD to at most ${usd(roundDownUsd(input.mintAuthorityRunnerMaxSizeUsd))}`,
      "set MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER=false to disable the exemption",
    ],
  };
}

/**
 * Lane-specific config interactions that systematically skip every ENTER in a
 * lane before/after allocation. All are diagnostics only.
 */
export function diagnoseEntryCapConflicts(input: EntryCapConflictInput): EntryCapConflict[] {
  if (!positiveFinite(input.minEntrySizeUsd)) return [];
  const minTicket = input.minEntrySizeUsd;
  const conflicts = [
    diagnoseMinTicketCap(input),
    hotWindowConflict(input, minTicket),
    launchConflict(input, minTicket),
    mintAuthorityRunnerConflict(input, minTicket),
  ];
  return conflicts.filter((conflict): conflict is EntryCapConflict => conflict !== null);
}

/** Compact human line for logs/status: message plus operator-approval options. */
export function formatEntryCapConflict(conflict: EntryCapConflict): string {
  const options = conflict.recommendations.map((item) => `${item} (needs user approval)`);
  return `${conflict.message} — options: ${options.join("; ")}`;
}
