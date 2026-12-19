import {
  detectSiblingVamp,
  selectRoutePool,
  SIBLING_VAMP_DEFAULT_CONFIRMATION_TICKS,
  SIBLING_VAMP_DEFAULT_TVL_SHARE,
  SIBLING_VAMP_DEFAULT_VOLUME_SHARE,
  type PairRoutePool,
  type PairRouteShare,
  type RoutePoolSelection,
  type SiblingVampResult,
  type SiblingVampTick,
} from "../sibling-pool.js";

/**
 * Sibling-pool route-share + vampire ENTER guard (`engine/sibling-pool.ts` is
 * the pure kernel).
 *
 * A pair can host several DLMM pools. Entering a pool that loses BOTH routed
 * volume and fee yield to a cheaper-fee sibling is structural adverse
 * selection: the incumbent keeps the toxic flow while the sibling takes the
 * volume. When the engine knows the pair's sibling pools, the guard skips such
 * an ENTER (`[sibling-route]`); a confirmed lower-fee sibling vampire is
 * warned/audited (`[sibling-vamp]`) without blocking on its own.
 *
 * Fail open by contract: unknown siblings (discovery has not listed the pair,
 * or a data source is down) leaves the decision unchanged. EXIT never
 * consults this module.
 */

export interface SiblingGuardConfig {
  readonly enabled: boolean;
  /** TVL-share floor for a lower-fee vamp sibling (kernel default 0.35). */
  readonly vampTvlShareThreshold?: number | undefined;
  /** Volume-share floor for a lower-fee vamp sibling (kernel default 0.40). */
  readonly vampVolumeShareThreshold?: number | undefined;
  /** Consecutive scans needed to confirm a vamp (kernel default 2). */
  readonly vampConfirmationTicks?: number | undefined;
}

/**
 * Bounded per-pool observation memory for vampire confirmation.
 *
 * Confirmation is TICK-COUNTED (`detectSiblingVamp` needs consecutive
 * observations), so a stateless caller that passes no history can never
 * confirm one: every cycle starts the streak at 1. The ring keeps the recent
 * pair observations (newest first) per candidate pool, mirroring the
 * `dynamic-fee-regime.ts` bounded ring so a long-running daemon cannot grow
 * RSS with one array per discovered pool.
 */
export const SIBLING_VAMP_MAX_POOLS = 256;
/** Observations retained per candidate pool (newest first). */
export const SIBLING_VAMP_MAX_HISTORY = 8;

const vampHistoryByPool = new Map<string, SiblingVampTick[]>();

/** Test/maintenance hook. */
export function resetSiblingVampHistory(): void {
  vampHistoryByPool.clear();
}

/** Current tracked pool count (bounded; diagnostics/tests). */
export function siblingVampHistoryPoolCount(): number {
  return vampHistoryByPool.size;
}

/**
 * Prior pair observations for one candidate pool, newest first. Callers pass
 * this as `vampHistory` BEFORE recording the current tick, so the current
 * observation is never compared against itself.
 */
export function siblingVampHistoryFor(poolAddress: string): ReadonlyArray<SiblingVampTick> {
  return vampHistoryByPool.get(poolAddress) ?? [];
}

export interface SiblingVampObservationInput {
  readonly poolAddress: string;
  readonly candidate: PairRoutePool;
  /** Known sibling pools observed in this same tick (empty = nothing to keep). */
  readonly siblings: ReadonlyArray<PairRoutePool>;
  readonly observedAtMs: number;
}

/**
 * Record one pool-cycle's pair observation. Ticks that cannot describe a
 * vampire (no known siblings) are not stored — an empty tick would otherwise
 * break every streak for free. LRU-capped like the dynamic-fee ring.
 */
export function rememberSiblingVampTick(input: SiblingVampObservationInput): void {
  if (input.siblings.length === 0) return;
  const tick: SiblingVampTick = {
    observedAtMs: input.observedAtMs,
    pools: [input.candidate, ...input.siblings],
  };
  const prior = vampHistoryByPool.get(input.poolAddress) ?? [];
  const next = [tick, ...prior].slice(0, SIBLING_VAMP_MAX_HISTORY);
  // Refresh recency (Map preserves insertion order) and evict the oldest
  // tracked pool beyond the cap.
  vampHistoryByPool.delete(input.poolAddress);
  vampHistoryByPool.set(input.poolAddress, next);
  while (vampHistoryByPool.size > SIBLING_VAMP_MAX_POOLS) {
    const oldest = vampHistoryByPool.keys().next().value;
    if (oldest === undefined) break;
    vampHistoryByPool.delete(oldest);
  }
}

export interface SiblingGuardInput {
  readonly config: SiblingGuardConfig;
  /** The candidate pool's own economic facts. */
  readonly candidate: PairRoutePool;
  /** Known sibling pools for the same pair; null/empty = unknown (fail open). */
  readonly siblings: ReadonlyArray<PairRoutePool> | null | undefined;
  /** Prior observations for vampire confirmation, newest first. */
  readonly vampHistory?: ReadonlyArray<SiblingVampTick> | undefined;
  readonly nowMs?: number | undefined;
}

export interface SiblingGuardVerdict {
  /** Skip the ENTER: a sibling dominates on flow AND fee yield. */
  readonly skipEnter: boolean;
  readonly reason: string;
  /** Selected route pool address when the pair is known. */
  readonly selectedRoute: string | null;
  /** Candidate's own pair-level shares. */
  readonly candidateShare: PairRouteShare | null;
  readonly vamp: SiblingVampResult | null;
  /** Warn-only note when a lower-fee sibling is vamping the pair. */
  readonly vampWarning: string | null;
}

interface ResolvedSiblingConfig {
  readonly vampTvlShareThreshold: number;
  readonly vampVolumeShareThreshold: number;
  readonly vampConfirmationTicks: number;
}

/** Narrow source shape (AppConfig-compatible) for the gate builder. */
export interface SiblingGuardConfigSource {
  readonly siblingPoolGuardEnabled?: boolean | undefined;
  readonly siblingVampTvlShareThreshold?: number | undefined;
  readonly siblingVampVolumeShareThreshold?: number | undefined;
  readonly siblingVampConfirmationTicks?: number | undefined;
}

/** Resolve AppConfig knobs into one concrete guard config. */
export function siblingGuardGateConfig(source: SiblingGuardConfigSource): SiblingGuardConfig {
  return {
    enabled: source.siblingPoolGuardEnabled === true,
    vampTvlShareThreshold: source.siblingVampTvlShareThreshold,
    vampVolumeShareThreshold: source.siblingVampVolumeShareThreshold,
    vampConfirmationTicks: source.siblingVampConfirmationTicks,
  };
}

export function resolveSiblingGuardConfig(config: SiblingGuardConfig): ResolvedSiblingConfig {
  return {
    vampTvlShareThreshold: config.vampTvlShareThreshold ?? SIBLING_VAMP_DEFAULT_TVL_SHARE,
    vampVolumeShareThreshold: config.vampVolumeShareThreshold ?? SIBLING_VAMP_DEFAULT_VOLUME_SHARE,
    vampConfirmationTicks: config.vampConfirmationTicks ?? SIBLING_VAMP_DEFAULT_CONFIRMATION_TICKS,
  };
}

function passVerdict(input: {
  readonly reason: string;
  readonly selection: RoutePoolSelection | null;
  readonly candidateShare: PairRouteShare | null;
  readonly vamp: SiblingVampResult | null;
}): SiblingGuardVerdict {
  return {
    skipEnter: false,
    reason: input.reason,
    selectedRoute: input.selection?.selected?.address ?? null,
    candidateShare: input.candidateShare,
    vamp: input.vamp,
    vampWarning: input.vamp?.detected === true ? `[sibling-vamp] ${input.vamp.reason}` : null,
  };
}

function detectVamp(
  input: SiblingGuardInput,
  siblings: ReadonlyArray<PairRoutePool>,
  resolved: ResolvedSiblingConfig,
): SiblingVampResult {
  const history = input.vampHistory ?? [];
  const observedAtMs = input.nowMs ?? Date.now();
  return detectSiblingVamp(input.candidate, siblings, {
    tvlShareThreshold: resolved.vampTvlShareThreshold,
    volumeShareThreshold: resolved.vampVolumeShareThreshold,
    confirmationTicks: resolved.vampConfirmationTicks,
    history,
    observedAtMs,
  });
}

/**
 * The candidate is dominated when another pool wins the pair route AND carries
 * MORE routed volume with AT LEAST as much fee yield per dollar. The guard's
 * contract is dominance on BOTH dimensions: winning the blended
 * fee-yield × volume-share score alone can be a pure fee edge on a thinner
 * pool — a deliberate cheap-fee route, not a dominated one. Unknown fee yield
 * fails open (a missing yield is never proof of dominance).
 */
function isDominatedSelection(
  selected: PairRouteShare | null,
  candidate: PairRouteShare | null,
): boolean {
  if (selected === null || candidate === null) return false;
  if (selected.address === candidate.address) return false;
  if (!(selected.volumeShare > candidate.volumeShare)) return false;
  const candidateYield = candidate.effectiveFeeYieldPerDay;
  const selectedYield = selected.effectiveFeeYieldPerDay;
  if (candidateYield === null || selectedYield === null) return false;
  return selectedYield >= candidateYield;
}

function blockedVerdict(input: {
  readonly candidate: PairRoutePool;
  readonly selection: RoutePoolSelection;
  readonly candidateShare: PairRouteShare | null;
  readonly vamp: SiblingVampResult;
}): SiblingGuardVerdict {
  return {
    skipEnter: true,
    reason: `[sibling-route] ${input.candidate.address} is the inferior route: ${input.selection.reason}`,
    selectedRoute: input.selection.selected?.address ?? null,
    candidateShare: input.candidateShare,
    vamp: input.vamp,
    vampWarning: input.vamp.detected ? `[sibling-vamp] ${input.vamp.reason}` : null,
  };
}

export function evaluateSiblingGuard(input: SiblingGuardInput): SiblingGuardVerdict {
  if (!input.config.enabled) {
    return passVerdict({ reason: "disabled", selection: null, candidateShare: null, vamp: null });
  }
  const siblings = input.siblings ?? [];
  if (siblings.length === 0) {
    return passVerdict({
      reason: "no known pair siblings",
      selection: null,
      candidateShare: null,
      vamp: null,
    });
  }
  const selection = selectRoutePool([input.candidate, ...siblings]);
  const candidateShare =
    selection.shares.find((share) => share.address === input.candidate.address) ?? null;
  const vamp = detectVamp(input, siblings, resolveSiblingGuardConfig(input.config));
  if (!isDominatedSelection(selection.selected, candidateShare)) {
    return passVerdict({
      reason: selection.reason,
      selection,
      candidateShare,
      vamp,
    });
  }
  return blockedVerdict({ candidate: input.candidate, selection, candidateShare, vamp });
}
