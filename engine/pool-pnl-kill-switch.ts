/**
 * Pool-level realized-PnL kill switch.
 *
 * The detector is deliberately based only on known realized values and uses
 * the newest closes first. It blocks re-entry through the existing persisted
 * pool-cooldown path; it never decides whether an existing position should
 * EXIT.
 */

export interface PoolPnlObservation {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly realizedPnlUsd: number | null | undefined;
}

interface PoolPnlKillSwitchConfig {
  readonly minClosedPositions: number;
  readonly thresholdUsd: number;
}

interface ConsecutiveLossConfig {
  /** Consecutive priced losing closes that trip the breaker. 0 = off. */
  readonly maxConsecLosses: number;
}

/** A consecutive-loss trip: the priced losing streak (newest-first). */
interface ConsecutiveLossTrip {
  readonly poolAddress: string;
  readonly positionIds: ReadonlyArray<string>;
  readonly realizedPnlUsd: number;
  readonly streakLength: number;
}

interface PoolPnlKillSwitchTrip {
  readonly poolAddress: string;
  readonly positionIds: ReadonlyArray<string>;
  readonly realizedPnlUsd: number;
}

/**
 * Find pools whose trailing realized PnL is strictly below the configured
 * threshold. Unknown/non-finite realized values do not count toward N and do
 * not contribute to the sum, so the switch fails open on incomplete ledger
 * data rather than treating an unresolved close as a loss.
 */
export function findPoolPnlKillSwitchTrips(
  observations: ReadonlyArray<PoolPnlObservation>,
  config: PoolPnlKillSwitchConfig,
): ReadonlyArray<PoolPnlKillSwitchTrip> {
  const minClosedPositions = Math.max(1, Math.floor(config.minClosedPositions));
  const byPool = new Map<string, PoolPnlObservation[]>();

  for (const observation of observations) {
    const list = byPool.get(observation.poolAddress);
    if (list) {
      list.push(observation);
    } else {
      byPool.set(observation.poolAddress, [observation]);
    }
  }

  const trips: PoolPnlKillSwitchTrip[] = [];
  for (const [poolAddress, poolObservations] of byPool) {
    const known = poolObservations.filter(
      (observation): observation is PoolPnlObservation & { readonly realizedPnlUsd: number } =>
        observation.realizedPnlUsd !== null &&
        observation.realizedPnlUsd !== undefined &&
        Number.isFinite(observation.realizedPnlUsd),
    );
    if (known.length < minClosedPositions) continue;

    const trailing = known.slice(0, minClosedPositions);
    const realizedPnlUsd = trailing.reduce(
      (sum, observation) => sum + observation.realizedPnlUsd,
      0,
    );
    if (realizedPnlUsd < config.thresholdUsd) {
      trips.push({
        poolAddress,
        positionIds: trailing.map((observation) => observation.positionId),
        realizedPnlUsd,
      });
    }
  }

  return trips;
}

function knownRealized(observation: PoolPnlObservation): number | null {
  const value = observation.realizedPnlUsd;
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return value;
}

/**
 * Measured consecutive priced-losing-close streak for one pool, newest-first.
 * Unknown/NULL closes are skipped (neither count nor break); a priced non-loss
 * (win or flat ≥ 0) ends the streak. Returns 0 when no losing close leads the
 * pool's known history.
 */
export function consecutiveLossStreakForPool(
  observations: ReadonlyArray<PoolPnlObservation>,
  poolAddress: string,
): number {
  let streak = 0;
  for (const observation of observations) {
    if (observation.poolAddress !== poolAddress) continue;
    const realized = knownRealized(observation);
    if (realized === null) continue;
    if (realized >= 0) break;
    streak += 1;
  }
  return streak;
}

/**
 * Measured consecutive priced-losing-close streak per pool for a newest-first
 * ledger. Unknown/NULL closes are skipped (neither count nor break); a priced
 * non-loss (win or flat ≥ 0) ends the streak.
 */
export function consecutiveLossStreaksByPool(
  observations: ReadonlyArray<PoolPnlObservation>,
): ReadonlyMap<string, number> {
  const streaks = new Map<string, number>();
  const finished = new Set<string>();
  for (const observation of observations) {
    if (finished.has(observation.poolAddress)) continue;
    const realized = knownRealized(observation);
    if (realized === null) continue;
    if (realized >= 0) {
      finished.add(observation.poolAddress);
      continue;
    }
    streaks.set(observation.poolAddress, (streaks.get(observation.poolAddress) ?? 0) + 1);
  }
  return streaks;
}

/**
 * AX-X per-pool consecutive-loss breaker (separate counter from the
 * trailing-sum trip above; same newest-first observation order and the
 * same valued-only invariant). Unknown/non-finite realized values are
 * filtered BEFORE the streak is counted — matching the trailing-sum
 * rule, a NULL close neither counts toward the streak nor breaks it.
 * A priced non-loss (win or flat ≥ 0) resets the streak. Trips when the
 * newest priced closes form a losing streak of at least
 * `maxConsecLosses`; `maxConsecLosses <= 0` disables the breaker.
 * Realized losses only: a fabricated/mark value can never trip it.
 */
export function findConsecutiveLossTrips(
  observations: ReadonlyArray<PoolPnlObservation>,
  config: ConsecutiveLossConfig,
): ReadonlyArray<ConsecutiveLossTrip> {
  const maxConsecLosses = Math.floor(config.maxConsecLosses);
  if (!(maxConsecLosses > 0)) return [];

  const byPool = new Map<string, PoolPnlObservation[]>();
  for (const observation of observations) {
    const list = byPool.get(observation.poolAddress);
    if (list) {
      list.push(observation);
    } else {
      byPool.set(observation.poolAddress, [observation]);
    }
  }

  const trips: ConsecutiveLossTrip[] = [];
  for (const [poolAddress, poolObservations] of byPool) {
    const streak: PoolPnlObservation[] = [];
    let streakPnlUsd = 0;
    for (const observation of poolObservations) {
      const realized = knownRealized(observation);
      if (realized === null) continue;
      if (realized >= 0) break;
      streak.push(observation);
      streakPnlUsd += realized;
    }
    if (streak.length >= maxConsecLosses) {
      trips.push({
        poolAddress,
        positionIds: streak.map((observation) => observation.positionId),
        realizedPnlUsd: streakPnlUsd,
        streakLength: streak.length,
      });
    }
  }

  return trips;
}
