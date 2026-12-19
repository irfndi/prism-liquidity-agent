/**
 * Sibling-pool routing + vampire detection (R32B #1). Pure and deterministic.
 *
 * A "pair" can host several DLMM pools (different bin steps / fee tiers). Flow
 * routes to one dominant pool; a cheaper-fee sibling can still win routing when
 * its effective fee yield × route share beats the volume leader. Entering or
 * staying in a pool whose sibling is capturing the pair is a structural
 * adverse-selection signal: the held pool keeps the toxic flow while the
 * sibling takes the volume.
 *
 * Every function is fail-closed for POSITIVE conclusions (vamp/route swap):
 * missing volume or TVL never fabricates a dominant sibling. Empty/unknown
 * inputs return no selection rather than a default.
 */

/** The economic facts a pair's pools need for routing/vamp analysis. */
export interface PairRoutePool {
  readonly address: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
}

/** One pool's pair-level shares plus its own economics. */
export interface PairRouteShare {
  readonly address: string;
  readonly pool: PairRoutePool;
  /** Share of the pair's summed 24h TVL, 0..1 (0 when TVL unknown). */
  readonly tvlShare: number;
  /** Share of the pair's summed 24h volume, 0..1 (0 when volume unknown). */
  readonly volumeShare: number;
  /** Share of the pair's summed 24h fees, 0..1 (0 when fees unknown). */
  readonly feeShare: number;
  /** Realized take rate: fees24h / volume24h (null when volume is 0/unknown). */
  readonly effectiveFeeRate: number | null;
  /** Daily fee yield per deployed dollar: fees24h / tvl (null when tvl is 0). */
  readonly effectiveFeeYieldPerDay: number | null;
}

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function shareOf(value: number, total: number): number {
  return total > 0 ? value / total : 0;
}

/** A fee is usable only when finite and non-negative; 0 is a known zero. */
function knownFee(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function effectiveFeeRate(pool: PairRoutePool): number | null {
  if (!knownFee(pool.fees24hUsd)) return null;
  const volume = finiteNonNegative(pool.volume24hUsd);
  if (volume <= 0) return null;
  return pool.fees24hUsd / volume;
}

function effectiveFeeYieldPerDay(pool: PairRoutePool): number | null {
  if (!knownFee(pool.fees24hUsd)) return null;
  const tvl = finiteNonNegative(pool.tvlUsd);
  if (tvl <= 0) return null;
  return pool.fees24hUsd / tvl;
}

/** Deduplicate by address (first occurrence wins) so a held pool included in
 *  its own sibling list cannot inflate pair totals. */
function uniquePools(pools: ReadonlyArray<PairRoutePool>): PairRoutePool[] {
  const seen = new Set<string>();
  const unique: PairRoutePool[] = [];
  for (const pool of pools) {
    if (seen.has(pool.address)) continue;
    seen.add(pool.address);
    unique.push(pool);
  }
  return unique;
}

/**
 * Compute each pool's share of pair-level 24h TVL / volume / fees.
 * Shares are computed against the summed POSITIVE finite values; a pool with
 * missing data gets 0 rather than distorting the denominator.
 */
export function pairRouteShare(pools: ReadonlyArray<PairRoutePool>): ReadonlyArray<PairRouteShare> {
  const unique = uniquePools(pools);
  const totalTvl = unique.reduce((sum, pool) => sum + finiteNonNegative(pool.tvlUsd), 0);
  const totalVolume = unique.reduce((sum, pool) => sum + finiteNonNegative(pool.volume24hUsd), 0);
  const totalFees = unique.reduce((sum, pool) => sum + finiteNonNegative(pool.fees24hUsd), 0);
  return unique.map((pool) => ({
    address: pool.address,
    pool,
    tvlShare: shareOf(finiteNonNegative(pool.tvlUsd), totalTvl),
    volumeShare: shareOf(finiteNonNegative(pool.volume24hUsd), totalVolume),
    feeShare: shareOf(finiteNonNegative(pool.fees24hUsd), totalFees),
    effectiveFeeRate: effectiveFeeRate(pool),
    effectiveFeeYieldPerDay: effectiveFeeYieldPerDay(pool),
  }));
}

export interface RoutePoolSelection {
  readonly selected: PairRouteShare | null;
  readonly leader: PairRouteShare | null;
  readonly shares: ReadonlyArray<PairRouteShare>;
  /** True when a lower-share sibling displaced the volume leader. */
  readonly swapped: boolean;
  readonly reason: string;
}

function routeScore(share: PairRouteShare): number | null {
  if (share.effectiveFeeYieldPerDay === null) return null;
  const score = share.effectiveFeeYieldPerDay * share.volumeShare;
  // A non-finite product (e.g. an overflowed yield × a zero volume share) is
  // not a usable comparison fact; fail closed rather than let NaN displace.
  return Number.isFinite(score) ? score : null;
}

function volumeLeader(shares: ReadonlyArray<PairRouteShare>): PairRouteShare | null {
  let leader: PairRouteShare | null = null;
  for (const share of shares) {
    // Zero/unknown volume is not a usable route: the module contract returns no
    // selection rather than naming a pool nothing routes through.
    if (share.volumeShare <= 0) continue;
    if (leader === null || share.volumeShare > leader.volumeShare) {
      leader = share;
      continue;
    }
    if (share.volumeShare === leader.volumeShare) {
      // Tie-break only on two KNOWN scores; an unknown leader score is never
      // displaced (a missing fee yield is not a finite zero).
      const shareScore = routeScore(share);
      const leaderScore = routeScore(leader);
      if (shareScore !== null && leaderScore !== null && shareScore > leaderScore) {
        leader = share;
      }
    }
  }
  return leader;
}

/**
 * Rank pools by effective fee yield × route share. The volume leader is the
 * default route; a LOWER-share sibling displaces it only when its own
 * fee-yield × share score strictly beats the leader's — a cheap fee tier is not
 * enough on its own, it must also carry real routed flow.
 */
export function selectRoutePool(pools: ReadonlyArray<PairRoutePool>): RoutePoolSelection {
  const shares = pairRouteShare(pools);
  const leader = volumeLeader(shares);
  if (leader === null) {
    return {
      selected: null,
      leader: null,
      shares,
      swapped: false,
      reason: "no usable pools",
    };
  }
  let best = leader;
  const leaderScore = routeScore(leader);
  if (leaderScore !== null) {
    let bestScore = leaderScore;
    for (const share of shares) {
      if (share.volumeShare >= leader.volumeShare) continue;
      const score = routeScore(share);
      // A swap needs a KNOWN, POSITIVELY better score: `score > bestScore`
      // rejects NaN as well as equal/lower scores.
      if (score === null || !(score > bestScore)) continue;
      best = share;
      bestScore = score;
    }
    if (best !== leader) {
      return {
        selected: best,
        leader,
        shares,
        swapped: true,
        reason:
          `lower-share sibling ${best.address} beats volume leader ${leader.address} ` +
          `on fee-yield × route share (${bestScore.toFixed(4)} > ${leaderScore.toFixed(4)})`,
      };
    }
  }
  return {
    selected: leader,
    leader,
    shares,
    swapped: false,
    reason:
      leaderScore === null
        ? `volume leader ${leader.address} (fee yield unknown — no swap)`
        : `volume leader ${leader.address} (share ${leader.volumeShare.toFixed(3)})`,
  };
}

/** One prior observation of the pair used to confirm a vampire pattern. */
export interface SiblingVampTick {
  readonly observedAtMs: number;
  readonly pools: ReadonlyArray<PairRoutePool>;
}

export interface SiblingVampConfig {
  /** TVL-share floor for a lower-fee sibling (default 0.35). */
  readonly tvlShareThreshold?: number;
  /** Volume-share floor for a lower-fee sibling (default 0.40). */
  readonly volumeShareThreshold?: number;
  /** Consecutive ticks (current included) required to confirm (default 2). */
  readonly confirmationTicks?: number;
  /** Older confirmation ticks, newest first. */
  readonly history?: ReadonlyArray<SiblingVampTick>;
  /** Observation time of the current `siblings` list (default Date.now()). */
  readonly observedAtMs?: number;
  /** Max gap between consecutive confirmation ticks (default 15 min). */
  readonly maxTickGapMs?: number;
}

export interface SiblingVampResult {
  readonly detected: boolean;
  readonly sibling: PairRoutePool | null;
  readonly tvlShare: number;
  readonly volumeShare: number;
  /** Current + consecutive prior ticks showing the same vampire. */
  readonly consecutiveTicks: number;
  readonly reason: string;
}

export const SIBLING_VAMP_DEFAULT_TVL_SHARE = 0.35;
export const SIBLING_VAMP_DEFAULT_VOLUME_SHARE = 0.4;
export const SIBLING_VAMP_DEFAULT_CONFIRMATION_TICKS = 2;
export const SIBLING_VAMP_DEFAULT_MAX_TICK_GAP_MS = 15 * 60_000;

interface VampCandidate {
  readonly share: PairRouteShare;
  readonly intensity: number;
}

function lowerFeeRate(share: PairRouteShare, heldRate: number | null): boolean {
  if (heldRate === null || share.effectiveFeeRate === null) return false;
  return share.effectiveFeeRate < heldRate;
}

function vampIntensity(
  share: PairRouteShare,
  tvlThreshold: number,
  volumeThreshold: number,
): number | null {
  const tvlHit = share.tvlShare >= tvlThreshold;
  const volumeHit = share.volumeShare >= volumeThreshold;
  if (!tvlHit && !volumeHit) return null;
  const tvlIntensity = tvlThreshold > 0 ? share.tvlShare / tvlThreshold : 0;
  const volumeIntensity = volumeThreshold > 0 ? share.volumeShare / volumeThreshold : 0;
  return Math.max(tvlIntensity, volumeIntensity);
}

function vampCandidates(
  shares: ReadonlyArray<PairRouteShare>,
  heldAddress: string,
  tvlThreshold: number,
  volumeThreshold: number,
): VampCandidate[] {
  const held = shares.find((share) => share.address === heldAddress);
  const heldRate = held?.effectiveFeeRate ?? null;
  const candidates: VampCandidate[] = [];
  for (const share of shares) {
    if (share.address === heldAddress) continue;
    if (!lowerFeeRate(share, heldRate)) continue;
    const intensity = vampIntensity(share, tvlThreshold, volumeThreshold);
    if (intensity === null) continue;
    candidates.push({ share, intensity });
  }
  return candidates;
}

interface TickConfirmation {
  readonly consecutive: number;
  readonly staleGap: boolean;
}

function tickConfirms(
  tick: SiblingVampTick,
  siblingAddress: string,
  heldAddress: string,
  tvlThreshold: number,
  volumeThreshold: number,
): boolean {
  // Shares are pair-level facts: compute them over every pool observed in the
  // tick, then check the NAMED sibling's own qualification. Filtering the tick
  // down to (held, named) would let a third pool that dominates the pair
  // inflate the named sibling's share above the floors.
  const shares = pairRouteShare(tick.pools);
  const held = shares.find((share) => share.address === heldAddress);
  const sibling = shares.find((share) => share.address === siblingAddress);
  if (sibling === undefined) return false;
  if (!lowerFeeRate(sibling, held?.effectiveFeeRate ?? null)) return false;
  return vampIntensity(sibling, tvlThreshold, volumeThreshold) !== null;
}

function countConfirmations(
  currentObservedAt: number,
  siblingAddress: string,
  heldAddress: string,
  history: ReadonlyArray<SiblingVampTick>,
  config: Required<
    Pick<
      SiblingVampConfig,
      "tvlShareThreshold" | "volumeShareThreshold" | "confirmationTicks" | "maxTickGapMs"
    >
  >,
): TickConfirmation {
  let consecutive = 1;
  if (consecutive >= config.confirmationTicks) return { consecutive, staleGap: false };
  let previousAt = currentObservedAt;
  for (const tick of history) {
    if (previousAt - tick.observedAtMs > config.maxTickGapMs) {
      return { consecutive, staleGap: true };
    }
    if (
      !tickConfirms(
        tick,
        siblingAddress,
        heldAddress,
        config.tvlShareThreshold,
        config.volumeShareThreshold,
      )
    ) {
      return { consecutive, staleGap: false };
    }
    consecutive += 1;
    previousAt = tick.observedAtMs;
    if (consecutive >= config.confirmationTicks) break;
  }
  return { consecutive, staleGap: false };
}

function resolveVampConfig(config: SiblingVampConfig) {
  const confirmationTicks = Math.max(
    1,
    Math.floor(config.confirmationTicks ?? SIBLING_VAMP_DEFAULT_CONFIRMATION_TICKS),
  );
  return {
    tvlShareThreshold: config.tvlShareThreshold ?? SIBLING_VAMP_DEFAULT_TVL_SHARE,
    volumeShareThreshold: config.volumeShareThreshold ?? SIBLING_VAMP_DEFAULT_VOLUME_SHARE,
    confirmationTicks,
    maxTickGapMs: config.maxTickGapMs ?? SIBLING_VAMP_DEFAULT_MAX_TICK_GAP_MS,
  };
}

type ResolvedVampConfig = ReturnType<typeof resolveVampConfig>;

interface ConfirmedStreak {
  readonly candidate: VampCandidate;
  readonly consecutive: number;
}

interface PendingStreak extends ConfirmedStreak {
  readonly staleGap: boolean;
}

interface StreakScan {
  readonly confirmed: ConfirmedStreak | null;
  readonly pending: PendingStreak | null;
}

/** Check EVERY qualifying sibling's streak; the strongest confirmed wins. */
function scanCandidateStreaks(
  candidates: ReadonlyArray<VampCandidate>,
  heldAddress: string,
  observedAtMs: number,
  history: ReadonlyArray<SiblingVampTick>,
  resolved: ResolvedVampConfig,
): StreakScan {
  let confirmed: ConfirmedStreak | null = null;
  let pending: PendingStreak | null = null;
  for (const candidate of candidates) {
    const confirmation = countConfirmations(
      observedAtMs,
      candidate.share.address,
      heldAddress,
      history,
      resolved,
    );
    if (!confirmation.staleGap && confirmation.consecutive >= resolved.confirmationTicks) {
      if (confirmed === null || candidate.intensity > confirmed.candidate.intensity) {
        confirmed = { candidate, consecutive: confirmation.consecutive };
      }
      continue;
    }
    if (pending === null || candidate.intensity > pending.candidate.intensity) {
      pending = {
        candidate,
        consecutive: confirmation.consecutive,
        staleGap: confirmation.staleGap,
      };
    }
  }
  return { confirmed, pending };
}

function noCandidateResult(): SiblingVampResult {
  return {
    detected: false,
    sibling: null,
    tvlShare: 0,
    volumeShare: 0,
    consecutiveTicks: 0,
    reason: "no lower-fee sibling above the share floors",
  };
}

function confirmedResult(confirmed: ConfirmedStreak): SiblingVampResult {
  return {
    detected: true,
    sibling: confirmed.candidate.share.pool,
    tvlShare: confirmed.candidate.share.tvlShare,
    volumeShare: confirmed.candidate.share.volumeShare,
    consecutiveTicks: confirmed.consecutive,
    reason:
      `lower-fee sibling ${confirmed.candidate.share.address} captured ` +
      `tvl ${(confirmed.candidate.share.tvlShare * 100).toFixed(1)}% / ` +
      `volume ${(confirmed.candidate.share.volumeShare * 100).toFixed(1)}% for ` +
      `${confirmed.consecutive} tick(s)`,
  };
}

function pendingResult(
  pending: PendingStreak | null,
  confirmationTicks: number,
): SiblingVampResult {
  if (pending === null) {
    // Unreachable: a non-empty candidate list always yields a pending entry
    // when nothing confirmed. Fail closed anyway.
    return {
      detected: false,
      sibling: null,
      tvlShare: 0,
      volumeShare: 0,
      consecutiveTicks: 0,
      reason: "no confirmed sibling",
    };
  }
  return {
    detected: false,
    sibling: null,
    tvlShare: pending.candidate.share.tvlShare,
    volumeShare: pending.candidate.share.volumeShare,
    consecutiveTicks: pending.consecutive,
    reason: pending.staleGap
      ? "confirmation tick gap exceeded — streak reset"
      : `sibling ${pending.candidate.share.address} above floors for ${pending.consecutive}/` +
        `${confirmationTicks} tick(s) — awaiting confirmation`,
  };
}

/**
 * Detect a lower-fee sibling vampiring the pair: the sibling's TVL share is at
 * or above `tvlShareThreshold` OR its volume share is at or above
 * `volumeShareThreshold`, observed for `confirmationTicks` consecutive scans
 * (current tick included; prior ticks arrive newest-first in `history`).
 *
 * Every qualifying current sibling's streak is checked before ranking, so a
 * new, stronger — but still unconfirmed — sibling cannot mask an existing
 * sibling whose streak is already confirmed. The strongest CONFIRMED sibling
 * wins.
 *
 * Confirmation is deliberately tick-counted, not one-shot: a single snapshot
 * cannot distinguish a durable route shift from a transient flow spike.
 */
export function detectSiblingVamp(
  heldPool: PairRoutePool,
  siblings: ReadonlyArray<PairRoutePool>,
  config: SiblingVampConfig = {},
): SiblingVampResult {
  const resolved = resolveVampConfig(config);
  const shares = pairRouteShare([heldPool, ...siblings]);
  const candidates = vampCandidates(
    shares,
    heldPool.address,
    resolved.tvlShareThreshold,
    resolved.volumeShareThreshold,
  );
  if (candidates.length === 0) return noCandidateResult();
  const scan = scanCandidateStreaks(
    candidates,
    heldPool.address,
    config.observedAtMs ?? Date.now(),
    config.history ?? [],
    resolved,
  );
  if (scan.confirmed !== null) return confirmedResult(scan.confirmed);
  return pendingResult(scan.pending, resolved.confirmationTicks);
}
