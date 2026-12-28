// Frozen integer oracle for the `small-predicates` Blood kernel family.
//
// This is the integer projection of the small decision predicates:
// - `isMaxPositionAgeBreached` / `isFeeStarved` in `engine/max-position-age.ts`
// - `evaluateSingleSidedOorAboveExit` / `isSingleSidedOorAbove` in
//   `engine/single-sided-oor-exit.ts`
// - `checkPerTokenPositionCap` in `engine/per-token-position-cap.ts`
// - `isWithinUtcSessionWindow` in `engine/entry-session-gate.ts`
// - `findConsecutiveLossTrips` / `consecutiveLossStreaksByPool` in
//   `engine/pool-pnl-kill-switch.ts`
//
// It backs fixture generation, the parity gate and the Lean parity rows; the
// production call sites dispatch the Blood kernels directly (no TS twin).

export interface MaxAgeCase {
  readonly name: string;
  readonly is_launch: boolean;
  readonly age_ms: number;
  readonly max_age_ms: number;
  readonly expected_breached: boolean;
}

export interface FeeStarvedCase {
  readonly name: string;
  readonly age_ms: number;
  readonly fees_micro: number;
  readonly rewards_micro: number;
  readonly starve_age_ms: number;
  readonly starve_fees_micro: number;
  readonly expected_starved: boolean;
}

export interface SingleSidedOorCase {
  readonly name: string;
  readonly enabled: boolean;
  readonly is_single_sided_y: boolean;
  readonly oor_since_known: boolean;
  readonly active_bin: number;
  readonly upper_bin: number;
  readonly oor_since_ms: number;
  readonly now_ms: number;
  readonly configured_grace_ms: number;
  readonly expected_above: boolean;
  readonly expected_exit: boolean;
}

export interface PerTokenCapCase {
  readonly name: string;
  readonly cap: number;
  readonly candidate_ids: ReadonlyArray<number>;
  readonly open_x: ReadonlyArray<number>;
  readonly open_y: ReadonlyArray<number>;
  readonly expected_allowed: boolean;
  readonly expected_blocked_id: number;
  readonly expected_open_count: number;
}

export interface SessionWindowCase {
  readonly name: string;
  readonly now_ms: number;
  readonly start_hour: number;
  readonly end_hour: number;
  readonly expected_in_window: boolean;
}

export interface ConsecObservationCase {
  readonly known: boolean;
  readonly is_loss: boolean;
  readonly loss_micro: number;
  readonly deposited_micro: number;
  readonly closed_at_ms: number;
}

export interface ConsecLossCase {
  readonly name: string;
  readonly max_consec_losses: number;
  readonly min_loss_micro: number;
  readonly min_loss_pct_ppm: number;
  readonly observations: ReadonlyArray<ConsecObservationCase>;
  readonly expected_streak: number;
  readonly expected_trip: boolean;
  readonly expected_sum_loss_micro: number;
  readonly expected_latest_loss_closed_at_ms: number;
  readonly expected_counted_indices: ReadonlyArray<number>;
}

export interface SmallPredicatesFixture {
  readonly max_age: ReadonlyArray<MaxAgeCase>;
  readonly fee_starved: ReadonlyArray<FeeStarvedCase>;
  readonly single_sided_oor: ReadonlyArray<SingleSidedOorCase>;
  readonly per_token_cap: ReadonlyArray<PerTokenCapCase>;
  readonly session_window: ReadonlyArray<SessionWindowCase>;
  readonly consec_loss: ReadonlyArray<ConsecLossCase>;
}

const MIN_GRACE_MS = 300_000n;
const HOUR_MS = 3_600_000n;
const DAY_MS = 86_400_000n;
const LOSS_PCT_SCALE = 1_000_000n;

export function maxPositionAgeBreachedOracle(c: MaxAgeCase): boolean {
  return !c.is_launch && c.max_age_ms > 0 && c.age_ms >= c.max_age_ms;
}

export function feeStarvedOracle(c: FeeStarvedCase): boolean {
  if (c.starve_age_ms === 0 || c.age_ms < c.starve_age_ms) return false;
  return c.fees_micro + c.rewards_micro < c.starve_fees_micro;
}

export function singleSidedOorAboveOracle(c: SingleSidedOorCase): boolean {
  return c.enabled && c.is_single_sided_y && c.active_bin > c.upper_bin;
}

export function singleSidedOorExitOracle(c: SingleSidedOorCase): boolean {
  if (!singleSidedOorAboveOracle(c)) return false;
  if (!c.oor_since_known || c.now_ms < c.oor_since_ms) return false;
  const grace =
    BigInt(c.configured_grace_ms) > MIN_GRACE_MS ? BigInt(c.configured_grace_ms) : MIN_GRACE_MS;
  return BigInt(c.now_ms) - BigInt(c.oor_since_ms) >= grace;
}

function countOpenFor(
  id: number,
  openX: ReadonlyArray<number>,
  openY: ReadonlyArray<number>,
): number {
  let count = 0;
  const n = Math.min(openX.length, openY.length);
  for (let i = 0; i < n; i += 1) {
    if (openX[i] === id || openY[i] === id) count += 1;
  }
  return count;
}

export interface PerTokenCapOracleResult {
  readonly allowed: boolean;
  readonly blockedId: number;
  readonly openCount: number;
}

export function perTokenCapOracle(c: PerTokenCapCase): PerTokenCapOracleResult {
  if (c.cap === 0) return { allowed: true, blockedId: 0, openCount: 0 };
  for (let i = 0; i < c.candidate_ids.length; i += 1) {
    const id = c.candidate_ids[i];
    if (id === undefined || id === 0) continue;
    let duplicate = false;
    for (let j = 0; j < i; j += 1) {
      if (c.candidate_ids[j] === id) duplicate = true;
    }
    if (duplicate) continue;
    const openCount = countOpenFor(id, c.open_x, c.open_y);
    if (openCount >= c.cap) {
      return { allowed: false, blockedId: id, openCount };
    }
  }
  return { allowed: true, blockedId: 0, openCount: 0 };
}

export function utcSessionWindowContainsOracle(c: SessionWindowCase): boolean {
  const start = c.start_hour > 23 ? 23 : c.start_hour;
  const end = c.end_hour > 24 ? 24 : c.end_hour;
  if (start === end) return false;
  const hour = Math.floor((c.now_ms % 86_400_000) / 3_600_000);
  if (end === 24) return hour >= start;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function lossIsMaterial(
  obs: ConsecObservationCase,
  minLossMicro: number,
  minLossPctPpm: number,
): boolean {
  if (minLossMicro === 0 && minLossPctPpm === 0) return true;
  if (minLossMicro > 0 && obs.loss_micro >= minLossMicro) return true;
  if (minLossPctPpm > 0 && obs.deposited_micro > 0) {
    return (
      BigInt(obs.loss_micro) * LOSS_PCT_SCALE >= BigInt(obs.deposited_micro) * BigInt(minLossPctPpm)
    );
  }
  return false;
}

export interface ConsecLossOracleResult {
  readonly streak: number;
  readonly trip: boolean;
  readonly sumLossMicro: number;
  readonly latestLossClosedAtMs: number;
  readonly countedIndices: ReadonlyArray<number>;
}

export function consecLossOracle(c: ConsecLossCase): ConsecLossOracleResult {
  const countedIndices: number[] = [];
  let sumLossMicro = 0;
  let latestLossClosedAtMs = 0;
  let stopped = false;
  for (let i = 0; i < c.observations.length; i += 1) {
    if (stopped) continue;
    const obs = c.observations[i];
    if (obs === undefined || !obs.known) continue;
    if (!obs.is_loss) {
      stopped = true;
      continue;
    }
    if (!lossIsMaterial(obs, c.min_loss_micro, c.min_loss_pct_ppm)) continue;
    if (countedIndices.length === 0) latestLossClosedAtMs = obs.closed_at_ms;
    countedIndices.push(i);
    sumLossMicro += obs.loss_micro;
  }
  const streak = countedIndices.length;
  return {
    streak,
    trip: c.max_consec_losses > 0 && streak >= c.max_consec_losses,
    sumLossMicro,
    latestLossClosedAtMs,
    countedIndices,
  };
}

export function sessionHourMs(hour: number, minute = 0): number {
  return hour * Number(HOUR_MS) + minute * 60_000;
}

export { DAY_MS, HOUR_MS };

/**
 * Frozen consecutive-loss expectation for the legacy cooldown fixture's coded
 * observations: 0 = unknown, 1 = priced loss, 2 = priced non-loss. Uses the
 * production default materiality floors ($0.50 / 1%) so a $1 loss is material.
 */
export interface FrozenConsecCodesResult {
  readonly streak: number;
  readonly trip: boolean;
}

export function frozenConsecCodes(
  codes: ReadonlyArray<number>,
  maxLosses: number,
): FrozenConsecCodesResult {
  const result = consecLossOracle({
    name: "codes",
    max_consec_losses: maxLosses,
    min_loss_micro: 500_000,
    min_loss_pct_ppm: 10_000,
    observations: codes.map((code) => ({
      known: code !== 0,
      is_loss: code === 1,
      loss_micro: code === 1 ? 1_000_000 : 0,
      deposited_micro: 0,
      closed_at_ms: 0,
    })),
    expected_streak: 0,
    expected_trip: false,
    expected_sum_loss_micro: 0,
    expected_latest_loss_closed_at_ms: 0,
    expected_counted_indices: [],
  });
  return { streak: result.streak, trip: result.trip };
}
