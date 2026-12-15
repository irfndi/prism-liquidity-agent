/**
 * Pure config-interaction diagnostics for entry sizing. These checks never
 * clamp or loosen a gate — they only explain when a configured minimum ticket
 * is mathematically unreachable at the current equity/caps, so operators can
 * choose the threshold change explicitly.
 */
import { dynamicMaxEntrySizeUsd, dynamicMinEntrySizeUsd } from "./entry-sizing.js";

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

function maxEntryBelowMinimumConflict(maxEntry: number, minTicket: number): EntryCapConflict {
  return {
    code: "min-ticket-unreachable",
    message:
      `MAX_ENTRY_SIZE_USD ${usd(maxEntry)} < MIN_ENTRY_SIZE_USD ${usd(minTicket)} — ` +
      "every finalized ENTER is skipped at [min-ticket]; needs operator approval to change",
    recommendations: [
      `raise MAX_ENTRY_SIZE_USD from ${usd(maxEntry)} to at least ${usd(minTicket)}`,
      `lower MIN_ENTRY_SIZE_USD from ${usd(minTicket)} to at most ${usd(maxEntry)}`,
      "set MIN_ENTRY_SIZE_USD=0 to disable the min-ticket guard",
    ],
  };
}

function requiredAllocationPct(equity: number, minTicket: number): number | null {
  return equity > 0 ? minTicket / equity : null;
}

function allocationConflictRecommendations(input: {
  readonly minTicket: number;
  readonly maxEntry: number;
  readonly equity: number;
  readonly effectiveCap: number;
  readonly maxPerPoolAllocationPct: number;
  readonly requiredEquity: number | null;
}): string[] {
  const recommendations: string[] = [];
  if (input.requiredEquity !== null) {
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
  recommendations.push(
    `lower MIN_ENTRY_SIZE_USD from ${usd(input.minTicket)} to at most ${usd(input.effectiveCap)}`,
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
  const requiredEquity =
    input.maxPerPoolAllocationPct > 0 ? input.minTicket / input.maxPerPoolAllocationPct : null;
  const requiredDetail =
    requiredEquity !== null
      ? `equity needed at ${pct(input.maxPerPoolAllocationPct)}: ${usd(requiredEquity)}`
      : "MAX_PER_POOL_ALLOCATION_PCT is 0 — allocation blocks every ENTER";
  return {
    code: "min-ticket-unreachable",
    message:
      `MIN_ENTRY_SIZE_USD ${usd(input.minTicket)} is unreachable: min(MAX_ENTRY_SIZE_USD ${usd(input.maxEntry)}, ` +
      `equity ${usd(input.equity)} × MAX_PER_POOL_ALLOCATION_PCT ${pct(input.maxPerPoolAllocationPct)} = ` +
      `${usd(allocationCap)}) = ${usd(effectiveCap)} < ${usd(input.minTicket)} — every ENTER is skipped at ` +
      `[min-ticket]; binding cap: ${allocationCap < input.maxEntry ? "MAX_PER_POOL_ALLOCATION_PCT" : "MAX_ENTRY_SIZE_USD"}; ` +
      `${requiredDetail}; needs operator approval to change`,
    recommendations: allocationConflictRecommendations({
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
  if (!positiveFinite(input.maxEntrySizeUsd)) return null;
  if (!Number.isFinite(input.maxPerPoolAllocationPct) || input.maxPerPoolAllocationPct < 0) {
    return null;
  }
  const minTicket = dynamicMinEntrySizeUsd({
    equityUsd: input.equityUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
  });
  if (!positiveFinite(minTicket)) return null;
  const maxEntry = dynamicMaxEntrySizeUsd({
    equityUsd: input.equityUsd,
    maxEntrySizeUsd: input.maxEntrySizeUsd,
    maxEntrySizePct: input.maxEntrySizePct,
  });
  if (maxEntry < minTicket) {
    return maxEntryBelowMinimumConflict(maxEntry, minTicket);
  }
  if (!nonNegativeFinite(input.equityUsd)) return null;
  return allocationCappedConflict({
    ...input,
    minTicket,
    maxEntry,
    equity: input.equityUsd,
  });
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
    allocationCap === null ? "" : `; allocation-capped hot size ${usd(effectiveHotSize)}`;
  return {
    code: "min-ticket-hot-window",
    message:
      `HOT_WINDOW_ENTRY_SIZE_USD ${usd(hotSize)}${equityDetail} is below ` +
      `MIN_ENTRY_SIZE_USD ${usd(minTicket)} — hot-window ENTERs are skipped at [min-ticket] while ` +
      "the hot lane still owns the pool that cycle, blocking normal/launch selection; needs operator approval to change",
    recommendations: [
      `raise HOT_WINDOW_ENTRY_SIZE_USD to at least ${usd(minTicket)}`,
      `lower MIN_ENTRY_SIZE_USD to at most ${usd(hotSize)}`,
      "set HOT_WINDOW_ENABLED=false to stop the lane owning pools",
    ],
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
      `lower MIN_ENTRY_SIZE_USD to at most ${usd(input.launchPositionMaxSizeUsd)}`,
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
      `lower MIN_ENTRY_SIZE_USD to at most ${usd(input.mintAuthorityRunnerMaxSizeUsd)}`,
      "set MARKET_SCAN_ALLOW_MINT_AUTHORITY_RUNNER=false to disable the exemption",
    ],
  };
}

/**
 * Lane-specific config interactions that systematically skip every ENTER in a
 * lane before/after allocation. All are diagnostics only.
 */
export function diagnoseEntryCapConflicts(input: EntryCapConflictInput): EntryCapConflict[] {
  const minTicket = dynamicMinEntrySizeUsd({
    equityUsd: input.equityUsd,
    minEntrySizeUsd: input.minEntrySizeUsd,
    minEntrySizePct: input.minEntrySizePct,
  });
  if (!positiveFinite(minTicket)) return [];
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
