/**
 * Per-pool loss breaker over a newest-first close ledger.
 *
 * The trailing-sum kill switch is the synchronous pure matcher exercised here;
 * the consecutive-loss streak/trip predicates are Blood-primary async kernels
 * and are covered by `bench/blood-small-predicates-primary.test.ts` and
 * `bench/pool-pnl-kill-switch.test.ts`.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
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

const MIN_CLOSED_POSITIONS = 3;
const THRESHOLD_USD = -20;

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
  id: "pool-loss-breaker-trailing-sum",
  description:
    "the trailing-sum kill switch fires exactly at its strict threshold and names the trailing window",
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
    assertTrailingSumSwitch(snap, (tag) => w.collect(tag));
  },
});
