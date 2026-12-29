import { z } from "zod";
import { runBloodKernelPrimary, type BloodKernelWorker } from "./blood-kernels-worker.js";
import { createLogger } from "./logger.js";

const logger = createLogger("small-predicates");

const FAMILY = "small-predicates";

interface ConsecLossDeps {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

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

const consecRowSchema = z.array(
  z.object({
    family: z.literal("consec_loss"),
    name: z.string(),
    streak: z.number().int().nonnegative(),
    trip: z.boolean(),
    counted_indices: z.array(z.number().int().nonnegative()),
    sum_loss_micro: z.number().int().nonnegative(),
    latest_loss_closed_at_ms: z.number().int().nonnegative(),
  }),
);

interface ConsecKernelPoolRow {
  readonly name: string;
  readonly streak: number;
  readonly trip: boolean;
  readonly countedIndices: ReadonlyArray<number>;
  readonly sumLossMicro: number;
  readonly latestLossClosedAtMs: number;
}

function usdMicro(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return 0;
  const micro = Math.round(Math.abs(value) * 1_000_000);
  return Number.isSafeInteger(micro) ? micro : 0;
}

function positiveUsdMicro(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const micro = Math.round(value * 1_000_000);
  return Number.isSafeInteger(micro) ? micro : 0;
}

function positiveClosedAtMs(value: number | null | undefined): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value);
  return Number.isSafeInteger(floored) ? floored : 0;
}

function observationCases(observations: ReadonlyArray<PoolPnlObservation>) {
  return observations.map((observation) => {
    const value = knownRealized(observation);
    const isLoss = value !== null && value < 0;
    return {
      known: value !== null,
      is_loss: isLoss,
      loss_micro: isLoss ? usdMicro(value) : 0,
      deposited_micro: positiveUsdMicro(observation.depositedUsd),
      closed_at_ms: positiveClosedAtMs(observation.closedAt),
    };
  });
}

function groupObservationsByPool(
  observations: ReadonlyArray<PoolPnlObservation>,
): Map<string, PoolPnlObservation[]> {
  const byPool = new Map<string, PoolPnlObservation[]>();
  for (const observation of observations) {
    const list = byPool.get(observation.poolAddress);
    if (list) {
      list.push(observation);
    } else {
      byPool.set(observation.poolAddress, [observation]);
    }
  }
  return byPool;
}

/**
 * Per-pool streak kernel dispatch. `pools` preserves first-appearance order;
 * each case's observations stay in caller order (newest first). Worker-
 * unavailable failure policy: fail SAFE (no streaks/trips) — an outage never
 * fabricates a cooldown arm.
 */
async function runConsecLossKernel(
  pools: ReadonlyArray<{
    readonly poolAddress: string;
    readonly observations: ReadonlyArray<PoolPnlObservation>;
  }>,
  args: {
    readonly maxConsecLosses: number;
    readonly minLossMicro: number;
    readonly minLossPctPpm: number;
  },
  deps: ConsecLossDeps,
): Promise<ReadonlyArray<ConsecKernelPoolRow> | null> {
  const named = pools.map((pool) => pool.poolAddress);
  const observed = pools.map((pool) => observationCases(pool.observations));
  const outcome = await runBloodKernelPrimary<ReadonlyArray<ConsecKernelPoolRow>>({
    family: FAMILY,
    args: {
      max_age: [],
      fee_starved: [],
      single_sided_oor: [],
      per_token_cap: [],
      session_window: [],
      consec_loss: pools.map((pool, index) => ({
        name: pool.poolAddress,
        max_consec_losses: args.maxConsecLosses,
        min_loss_micro: args.minLossMicro,
        min_loss_pct_ppm: args.minLossPctPpm,
        observations: observed[index] ?? [],
        expected_streak: 0,
        expected_trip: false,
        expected_sum_loss_micro: 0,
        expected_latest_loss_closed_at_ms: 0,
        expected_counted_indices: [],
      })),
      risk_reward: [],
      severe_loss_cap: [],
      confirm_loss_cap: [],
      watchdog_cache: [],
      quote_impact: [],
    },
    schema: consecRowSchema.transform((rows) =>
      rows.map((row) => ({
        name: row.name,
        streak: row.streak,
        trip: row.trip,
        countedIndices: row.counted_indices,
        sumLossMicro: row.sum_loss_micro,
        latestLossClosedAtMs: row.latest_loss_closed_at_ms,
      })),
    ),
    worker: deps.worker,
    env: deps.env,
  });
  if (!outcome.ok) {
    logger.warn(
      `[small-predicates] Blood consec_loss unavailable (${outcome.code}: ${outcome.message}) — fail-safe: no streak/trip`,
    );
    return null;
  }
  return outcome.value.map((row, index) => ({ ...row, name: named[index] ?? row.name }));
}

/**
 * Measured consecutive priced-losing-close streak per pool for a newest-first
 * ledger, Blood primary (`small-predicates` `consec_loss`). Unknown closes are
 * skipped; a priced non-loss ends the streak. Worker-unavailable policy: fail
 * SAFE (return null so callers keep the measurement unknown rather than
 * reporting a fabricated zero streak).
 */
export async function consecutiveLossStreaksByPool(
  observations: ReadonlyArray<PoolPnlObservation>,
  deps: ConsecLossDeps = {},
): Promise<ReadonlyMap<string, number> | null> {
  const streaks = new Map<string, number>();
  if (observations.length === 0) return streaks;
  const byPool = groupObservationsByPool(observations);
  const pools = [...byPool.entries()].map(([poolAddress, poolObservations]) => ({
    poolAddress,
    observations: poolObservations,
  }));
  const rows = await runConsecLossKernel(
    pools,
    { maxConsecLosses: 1, minLossMicro: 0, minLossPctPpm: 0 },
    deps,
  );
  if (rows === null) return null;
  for (const row of rows) {
    if (row.streak > 0) streaks.set(row.name, row.streak);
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

/**
 * AX-X per-pool consecutive-loss breaker (separate counter from the
 * trailing-sum trip above; same newest-first observation order and the
 * same valued-only invariant), Blood primary (`small-predicates` `consec_loss`).
 * Unknown/non-finite realized values are skipped BEFORE the streak is counted;
 * a priced non-loss resets; a negative close below the materiality floor
 * (`minLossUsd` OR `minLossPct` of `depositedUsd`; both floors 0 = count every
 * negative) is skipped. Trips when the streak reaches `maxConsecLosses`;
 * `maxConsecLosses <= 0` disables. Worker-unavailable failure policy: fail
 * SAFE (no trips / no cooldown arm).
 */
// oxlint-disable-next-line complexity -- ordered trip reconstruction with kernel failure policy.
export async function findConsecutiveLossTrips(
  observations: ReadonlyArray<PoolPnlObservation>,
  config: ConsecutiveLossConfig,
  deps: ConsecLossDeps = {},
): Promise<ReadonlyArray<ConsecutiveLossTrip>> {
  const maxConsecLosses = Math.floor(config.maxConsecLosses);
  if (!(maxConsecLosses > 0)) return [];
  if (!Number.isSafeInteger(maxConsecLosses)) return [];
  const floors = resolveConsecutiveLossFloors(config);
  const minLossMicro = Math.round(floors.minLossUsd * 1_000_000);
  const minLossPctPpm = Math.round(floors.minLossPct * 1_000_000);
  if (
    !Number.isSafeInteger(minLossMicro) ||
    !Number.isSafeInteger(minLossPctPpm) ||
    minLossMicro < 0 ||
    minLossPctPpm < 0
  ) {
    return [];
  }
  if (observations.length === 0) return [];
  const byPool = groupObservationsByPool(observations);
  const pools = [...byPool.entries()].map(([poolAddress, poolObservations]) => ({
    poolAddress,
    observations: poolObservations,
  }));
  const rows = await runConsecLossKernel(
    pools,
    { maxConsecLosses, minLossMicro, minLossPctPpm },
    deps,
  );
  if (rows === null) return [];
  const trips: ConsecutiveLossTrip[] = [];
  for (let index = 0; index < pools.length; index += 1) {
    const pool = pools[index];
    const row = rows[index];
    if (pool === undefined || row === undefined || !row.trip) continue;
    const poolObservations = pool.observations;
    trips.push({
      poolAddress: pool.poolAddress,
      positionIds: row.countedIndices
        .map((observationIndex) => poolObservations[observationIndex]?.positionId)
        .filter((id): id is string => id !== undefined),
      realizedPnlUsd: -(row.sumLossMicro / 1_000_000),
      streakLength: row.streak,
      latestLossClosedAt: row.latestLossClosedAtMs > 0 ? row.latestLossClosedAtMs : null,
    });
  }
  return trips;
}
