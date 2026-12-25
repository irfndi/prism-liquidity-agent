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
  /** Closed position cost basis (USD) for the percentage materiality floor. */
  readonly depositedUsd?: number | null | undefined;
  /** Close timestamp (ms) for the stale-close arm guard. */
  readonly closedAt?: number | null | undefined;
}

interface PoolPnlKillSwitchConfig {
  readonly minClosedPositions: number;
  readonly thresholdUsd: number;
}

interface ConsecutiveLossConfig {
  /** Consecutive priced losing closes that trip the breaker. 0 = off. */
  readonly maxConsecLosses: number;
  /**
   * Absolute loss materiality floor (USD magnitude). Negative closes smaller
   * than this are immaterial unless the percentage floor catches them. 0
   * disables this leg; default 0.50.
   */
  readonly minLossUsd?: number | undefined;
  /**
   * Loss materiality floor as a fraction of `depositedUsd` (0–1). 0 disables
   * this leg; default 0.01 (1% of the deposited position size).
   */
  readonly minLossPct?: number | undefined;
}

/** Default absolute loss floor (USD) when the config omits one. */
const DEFAULT_CONSEC_MIN_LOSS_USD = 0.5;
/** Default percentage-of-deposit loss floor when the config omits one. */
const DEFAULT_CONSEC_MIN_LOSS_PCT = 0.01;

/** A consecutive-loss trip: the priced losing streak (newest-first). */
interface ConsecutiveLossTrip {
  readonly poolAddress: string;
  readonly positionIds: ReadonlyArray<string>;
  readonly realizedPnlUsd: number;
  readonly streakLength: number;
  /**
   * Close timestamp (ms) of the newest material losing close in the streak;
   * null when the observation carries no usable timestamp (legacy caller).
   */
  readonly latestLossClosedAt: number | null;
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

interface MaterialityFloors {
  readonly minLossUsd: number;
  readonly minLossPct: number;
}

function resolveConsecutiveLossFloors(config: ConsecutiveLossConfig): MaterialityFloors {
  const minLossUsd =
    config.minLossUsd !== undefined && Number.isFinite(config.minLossUsd)
      ? Math.max(0, config.minLossUsd)
      : DEFAULT_CONSEC_MIN_LOSS_USD;
  const minLossPct =
    config.minLossPct !== undefined && Number.isFinite(config.minLossPct)
      ? Math.max(0, config.minLossPct)
      : DEFAULT_CONSEC_MIN_LOSS_PCT;
  return { minLossUsd, minLossPct };
}

function clearsPercentageFloor(
  observation: PoolPnlObservation,
  magnitude: number,
  minLossPct: number,
): boolean {
  if (!(minLossPct > 0)) return false;
  const depositedUsd = observation.depositedUsd;
  if (depositedUsd === null || depositedUsd === undefined) return false;
  if (!Number.isFinite(depositedUsd) || depositedUsd <= 0) return false;
  return magnitude / depositedUsd >= minLossPct;
}

/**
 * Materiality predicate for one priced negative close.
 *
 * - Both floors 0 = backward-compatible zero-floor mode: every negative close
 *   is material.
 * - Otherwise a loss is material when its magnitude clears the absolute USD
 *   floor (when enabled) OR clears the percentage-of-deposit floor (when
 *   enabled and `depositedUsd` is known and positive). The OR is deliberate:
 *   $0.50 catches real dollar losses on large tickets, while 1% catches real
 *   percentage losses on small tickets where $0.25 matters. A scratch loss
 *   below BOTH floors is immaterial and is skipped by the streak (it neither
 *   increments nor breaks it, matching the Lean `consec_streak` code-0 rule).
 */
function isMaterialConsecutiveLoss(
  realizedPnlUsd: number,
  observation: PoolPnlObservation,
  floors: MaterialityFloors,
): boolean {
  if (realizedPnlUsd >= 0) return false;
  if (floors.minLossUsd === 0 && floors.minLossPct === 0) return true;
  const magnitude = Math.abs(realizedPnlUsd);
  return (
    (floors.minLossUsd > 0 && magnitude >= floors.minLossUsd) ||
    clearsPercentageFloor(observation, magnitude, floors.minLossPct)
  );
}

function knownClosedAt(observation: PoolPnlObservation | undefined): number | null {
  const value = observation?.closedAt;
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/**
 * AX-X per-pool consecutive-loss breaker (separate counter from the
 * trailing-sum trip above; same newest-first observation order and the
 * same valued-only invariant). Unknown/non-finite realized values are
 * skipped BEFORE the streak is counted — matching the trailing-sum rule, a
 * NULL close neither counts toward the streak nor breaks it. A priced
 * non-loss (win or flat >= 0) resets the streak. A negative close below the
 * materiality floor (`minLossUsd` OR `minLossPct` of `depositedUsd`; both
 * floors 0 = count every negative) is also skipped, neither counting nor
 * breaking the streak. Trips when the newest priced closes form a material
 * losing streak of at least `maxConsecLosses`; `maxConsecLosses <= 0`
 * disables the breaker. Realized losses only: a fabricated/mark value can
 * never trip it.
 */
export function findConsecutiveLossTrips(
  observations: ReadonlyArray<PoolPnlObservation>,
  config: ConsecutiveLossConfig,
): ReadonlyArray<ConsecutiveLossTrip> {
  const maxConsecLosses = Math.floor(config.maxConsecLosses);
  if (!(maxConsecLosses > 0)) return [];
  const floors = resolveConsecutiveLossFloors(config);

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
      if (!isMaterialConsecutiveLoss(realized, observation, floors)) continue;
      streak.push(observation);
      streakPnlUsd += realized;
    }
    if (streak.length >= maxConsecLosses) {
      trips.push({
        poolAddress,
        positionIds: streak.map((observation) => observation.positionId),
        realizedPnlUsd: streakPnlUsd,
        streakLength: streak.length,
        latestLossClosedAt: knownClosedAt(streak[0]),
      });
    }
  }

  return trips;
}
