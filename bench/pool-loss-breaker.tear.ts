/**
 * Per-pool loss breakers over a newest-first close ledger.
 *
 * Three code paths answer "is this pool bleeding?" from the same observation
 * list — the single-pool streak, the batch streak map, and the trip finder —
 * plus the trailing-sum kill switch. They are consumed by different callers
 * (per-pool decision vs. one sweep over the ledger), so a divergence between
 * them means a pool is blocked on one code path and re-entered on another.
 *
 * The model appends closes the way the ledger returns them (newest first,
 * NULL realized = unknown) and cross-checks every implementation against the
 * others and against the history it just wrote.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  consecutiveLossStreakForPool,
  consecutiveLossStreaksByPool,
  findConsecutiveLossTrips,
  findPoolPnlKillSwitchTrips,
  type PoolPnlObservation,
} from "../engine/pool-pnl-kill-switch.js";

const POOLS = ["pool-a", "pool-b"] as const;
type Pool = (typeof POOLS)[number];

/**
 * Priced outcomes. The magnitudes are chosen so a three-close trailing window
 * can land BELOW the -$20 threshold (-22, -29, -36), exactly ON it
 * (-10 -5 -5 = -20, which must NOT trip: the switch is a strict `<`), and
 * above it (-15, the all-"loss" window).
 */
type Outcome = "loss" | "heavyLoss" | "midLoss" | "win" | "flat" | "unknown";

const OUTCOMES: Readonly<Record<Outcome, number | null>> = {
  loss: -5,
  heavyLoss: -12,
  midLoss: -10,
  win: 3,
  flat: 0,
  unknown: null,
};

type Act = { op: "close"; pool: Pool; outcome: Outcome };

interface App {
  /** Newest first, exactly how the DB returns closed rows. */
  observations: PoolPnlObservation[];
  seq: number;
}

interface Snap {
  readonly observations: ReadonlyArray<PoolPnlObservation>;
  readonly snapshotIds: ReadonlyArray<string>;
}

const breakerHost = host<App, Act, { op: string }, Snap>({
  open: () => ({ observations: [], seq: 0 }),
  act: (app, action) => {
    app.seq += 1;
    app.observations.unshift({
      positionId: `pos-${app.seq}`,
      poolAddress: action.pool,
      realizedPnlUsd: OUTCOMES[action.outcome],
    });
    return { op: "close" };
  },
  observe: (app) => ({
    observations: app.observations,
    snapshotIds: app.observations.map((observation) => observation.positionId),
  }),
});

const MAX_CONSEC_LOSSES = 2;
const MIN_CLOSED_POSITIONS = 3;
const THRESHOLD_USD = -20;

function assertStreakPathsAgree(snap: Snap): void {
  const batch = consecutiveLossStreaksByPool(snap.observations);
  const trips = findConsecutiveLossTrips(snap.observations, {
    maxConsecLosses: MAX_CONSEC_LOSSES,
  });
  for (const pool of POOLS) {
    const single = consecutiveLossStreakForPool(snap.observations, pool);
    const batched = batch.get(pool) ?? 0;
    assert(
      single === batched,
      "streak-single-and-batch-agree",
      `${pool}: single=${single} batch=${batched} for ${JSON.stringify(snap.observations.filter((o) => o.poolAddress === pool))}`,
    );
    const trip = trips.find((entry) => entry.poolAddress === pool);
    if (single >= MAX_CONSEC_LOSSES) {
      assert(
        trip !== undefined,
        "streak-at-or-past-threshold-trips",
        `${pool}: streak ${single} over threshold ${MAX_CONSEC_LOSSES} did not trip`,
      );
      assert(
        trip!.streakLength === single,
        "trip-reports-the-whole-streak",
        `${pool}: trip streakLength=${trip!.streakLength} but streak=${single}`,
      );
      assert(
        trip!.positionIds.length === single,
        "trip-lists-one-id-per-loss",
        `${pool}: ${trip!.positionIds.length} ids for streak ${single}`,
      );
    } else {
      assert(
        trip === undefined,
        "sub-threshold-streak-does-not-trip",
        `${pool}: streak ${single} tripped at threshold ${MAX_CONSEC_LOSSES}`,
      );
    }
  }
}

function assertTripsAreLeadingKnownLosses(snap: Snap): void {
  const trips = findConsecutiveLossTrips(snap.observations, {
    maxConsecLosses: MAX_CONSEC_LOSSES,
  });
  for (const trip of trips) {
    const byId = new Map(
      snap.observations.map((observation) => [observation.positionId, observation]),
    );
    for (const id of trip.positionIds) {
      const observation = byId.get(id);
      const realized = observation?.realizedPnlUsd ?? null;
      assert(
        realized !== null && realized < 0,
        "trip-lists-only-priced-losses",
        `${trip.poolAddress} trip lists ${id} with realized ${String(realized)}`,
      );
      assert(
        observation !== undefined && observation.poolAddress === trip.poolAddress,
        "trip-stays-on-its-pool",
        `${trip.poolAddress} trip lists ${id} from ${String(observation?.poolAddress)}`,
      );
    }
    const newest = trip.positionIds[0];
    const newestIndex = snap.observations.findIndex(
      (observation) => observation.positionId === newest,
    );
    const firstLossIndex = snap.observations.findIndex((observation) => {
      const realized = observation.realizedPnlUsd;
      return (
        observation.poolAddress === trip.poolAddress &&
        realized !== null &&
        realized !== undefined &&
        realized < 0
      );
    });
    assert(
      newest !== undefined && newestIndex <= firstLossIndex,
      "trip-starts-at-the-newest-priced-loss",
      `${trip.poolAddress} trip starts at ${String(newest)} (index ${newestIndex}) but the newest priced loss is at ${firstLossIndex}`,
    );
  }
}

function assertTrailingSumSwitch(snap: Snap, collect: (tag: string) => void): void {
  const trips = findPoolPnlKillSwitchTrips(snap.observations, {
    minClosedPositions: MIN_CLOSED_POSITIONS,
    thresholdUsd: THRESHOLD_USD,
  });
  for (const pool of POOLS) {
    const known: number[] = [];
    for (const observation of snap.observations) {
      const realized = observation.realizedPnlUsd;
      if (observation.poolAddress !== pool) continue;
      if (realized === null || realized === undefined || !Number.isFinite(realized)) continue;
      known.push(realized);
    }
    const trip = trips.find((entry) => entry.poolAddress === pool);
    if (known.length < MIN_CLOSED_POSITIONS) {
      assert(
        trip === undefined,
        "trailing-sum-needs-enough-closes",
        `${pool}: tripped on ${known.length} known closes < ${MIN_CLOSED_POSITIONS}`,
      );
      continue;
    }
    const trailing = known.slice(0, MIN_CLOSED_POSITIONS).reduce((sum, value) => sum + value, 0);
    const shouldTrip = trailing < THRESHOLD_USD;
    if (trailing === THRESHOLD_USD) collect("trailing-at-threshold");
    assert(
      (trip !== undefined) === shouldTrip,
      "trailing-sum-trips-exactly-below-threshold",
      `${pool}: trailing ${trailing} vs threshold ${THRESHOLD_USD}, trip=${String(trip !== undefined)}`,
    );
    if (trip !== undefined) {
      collect("trailing-trip");
      assert(
        Math.abs(trip.realizedPnlUsd - trailing) < 1e-9,
        "trailing-sum-reports-the-trailing-window",
        `${pool}: reported ${trip.realizedPnlUsd}, trailing window sums to ${trailing}`,
      );
      assert(
        trip.positionIds.length === MIN_CLOSED_POSITIONS,
        "trailing-sum-names-the-window",
        `${pool}: ${trip.positionIds.length} ids for a ${MIN_CLOSED_POSITIONS}-close window`,
      );
    }
  }
}

export default test<Act, undefined, { breaker: typeof breakerHost }>({
  id: "pool-loss-breaker-streak-and-trailing-sum",
  description:
    "every per-pool loss-breaker path agrees on the streak, trips only on priced losses, and the trailing-sum switch fires exactly at its threshold",
  maxSteps: 10,
  hosts: { breaker: breakerHost },
  // Both trailing-window edges must actually be reached, or the switch's
  // assertions above are vacuous (a model that never trips proves nothing).
  cover: { "trailing-trip": 2, "trailing-at-threshold": 1 },
  choices(): Choice<Act>[] {
    const actions: Choice<Act>[] = [];
    for (const pool of POOLS) {
      for (const outcome of ["loss", "heavyLoss", "midLoss", "win", "flat", "unknown"] as const) {
        actions.push(choice<Act>({ op: "close", pool, outcome }, 1));
      }
    }
    return actions;
  },
  act(w, action) {
    w.hosts.breaker.send(action);
  },
  check(w) {
    const snap = w.snapshots.breaker;
    if (snap.observations.length === 0) return;
    assertStreakPathsAgree(snap);
    assertTripsAreLeadingKnownLosses(snap);
    assertTrailingSumSwitch(snap, (tag) => w.collect(tag));
  },
});
