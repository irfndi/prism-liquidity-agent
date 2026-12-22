/**
 * Runner APR confirmation ring (`aprob:<pool>` in the metadata table).
 *
 * A pool qualifies for the high-yield runner lane (and for rotation
 * superiority over an incumbent) only when its measured fee APR clears the
 * floor across CONSECUTIVE observations — a single-cycle fee spike must never
 * qualify. The ring is persisted JSON, so it must survive a restart exactly,
 * must never record the same print twice (a universe print served across
 * cycles carries the same `at`), and must never let a stale or below-floor
 * print sit inside the counted prefix.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  MAX_RUNNER_CONFIRM_CYCLES,
  appendRunnerAprObservation,
  consecutiveAboveFloorObservations,
  runnerObservationMaxGapMs,
  type RunnerAprObservation,
} from "../engine/market-runner.js";
import { parseJsonMetadata } from "../engine/paper-ledger.js";

const FLOOR_APR = 500;
const BASE_NOW = 1_800_000_000_000;
const SCAN_INTERVAL_MS = 600_000;
const JITTER_MS = 60_000;
const CONFIRM_CYCLES = 2;
const MAX_GAP_MS = runnerObservationMaxGapMs(SCAN_INTERVAL_MS, JITTER_MS, CONFIRM_CYCLES);

type Act =
  /** A universe print re-served with its own observed timestamp. */
  | { op: "observeServed"; apr: number; stalePrintMs: number }
  /** A fresh detail print: production sends observedAtMs = null. */
  | { op: "observeFresh"; apr: number }
  | { op: "restart" }
  /** Move the wall clock, including backwards (a restarted host correcting it). */
  | { op: "advance"; byMs: number };

type Reply = { op: Act["op"]; appended: boolean; count: number };

interface Observation {
  readonly at: number;
  readonly identityAt: number | null;
  /** Clock the streak check ran at (the engine's `now` for this print). */
  readonly countedAt: number;
  /** Head timestamp before this print was offered (null on an empty ring). */
  readonly previousHeadAt: number | null;
  /** The wall clock this print was offered on (its own reading, never the stamp). */
  readonly clockAt: number;
  /** The ring was restarted because the clock read behind the head. */
  readonly resetOnClockBackstep: boolean;
  readonly apr: number;
  readonly consecutiveCount: number;
  readonly appended: boolean;
}

interface App {
  now: number;
  /** Persisted `aprob:<pool>` value, exactly as SQLite would hold it. */
  metadata: string | null;
  /** In-memory read of the ring (what a cycle uses). */
  ring: RunnerAprObservation[];
  last: Observation | null;
}

interface Snap {
  readonly now: number;
  readonly metadata: string | null;
  readonly ring: { at: number; apr: number }[];
  readonly last: Observation | null;
}

/** The shipped reader: JSON metadata → array, or [] when unreadable. */
function parseRing(raw: string | null): RunnerAprObservation[] {
  if (!raw) return [];
  const parsed = parseJsonMetadata(raw);
  // SAFETY: the ring writer is the only producer of this metadata key; the
  // array check is the reader's shape guard for a corrupt/tampered row.
  return Array.isArray(parsed) ? (parsed as RunnerAprObservation[]) : [];
}

function runClockOrRestart(app: App, a: Extract<Act, { op: "advance" | "restart" }>): Reply {
  if (a.op === "advance") {
    app.now += a.byMs;
    return { op: a.op, appended: false, count: 0 };
  }
  // A fresh process: the ring is rebuilt from the persisted metadata only.
  app.ring = parseRing(app.metadata);
  return { op: a.op, appended: false, count: app.ring.length };
}

/** One APR print (universe-served with an identity, or a fresh detail print). */
function runObserve(app: App, a: Extract<Act, { op: "observeServed" | "observeFresh" }>): Reply {
  const identityAt = a.op === "observeServed" ? app.now - a.stalePrintMs : null;
  const clockAt = app.now;
  const previousHeadAt = app.ring[0]?.at ?? null;
  const appended = appendRunnerAprObservation({
    ring: app.ring,
    at: clockAt,
    identityAt,
    apr: a.apr,
    maxEntries: MAX_RUNNER_CONFIRM_CYCLES,
  });
  if (appended.appended) {
    app.ring = appended.ring;
    app.metadata = JSON.stringify(appended.ring);
  }
  const countedAt = appended.appended
    ? Math.max(clockAt, appended.at)
    : (app.ring[0]?.at ?? app.now);
  const count = consecutiveAboveFloorObservations(
    appended.appended ? appended.ring : app.ring,
    FLOOR_APR,
    countedAt,
    MAX_GAP_MS,
  );
  app.last = {
    at: appended.at,
    identityAt,
    countedAt,
    previousHeadAt,
    clockAt,
    resetOnClockBackstep: appended.resetOnClockBackstep,
    apr: a.apr,
    consecutiveCount: count,
    appended: appended.appended,
  };
  return { op: a.op, appended: appended.appended, count };
}

const aprHost = host<App, Act, Reply, Snap>({
  open: () => ({
    now: BASE_NOW,
    metadata: null,
    ring: [],
    last: null,
  }),
  act: (app, a) => {
    if (a.op === "advance" || a.op === "restart") return runClockOrRestart(app, a);
    return runObserve(app, a);
  },
  observe: (app) => ({
    now: app.now,
    metadata: app.metadata,
    ring: app.ring.map((observation) => ({ at: observation.at, apr: observation.apr })),
    last: app.last,
  }),
});

function assertRingPersistence(snap: Snap): void {
  assert(
    snap.ring.length <= MAX_RUNNER_CONFIRM_CYCLES,
    "ring-within-bound",
    `${snap.ring.length} entries > ${MAX_RUNNER_CONFIRM_CYCLES}`,
  );
  for (let i = 1; i < snap.ring.length; i += 1) {
    assert(
      snap.ring[i - 1]!.at > snap.ring[i]!.at,
      "ring-strictly-newest-first",
      `entries ${i - 1}/${i} share or invert time (${snap.ring[i - 1]!.at} <= ${snap.ring[i]!.at})`,
    );
  }
  assert(
    snap.metadata === (snap.ring.length === 0 ? null : JSON.stringify(snap.ring)),
    "persisted-ring-matches-memory",
    `metadata ${String(snap.metadata)} vs ring ${JSON.stringify(snap.ring)}`,
  );
}

/** Length of the newest-first run of non-stale, above-floor prints. */
function contiguousEligiblePrefix(ring: Snap["ring"], now: number): number {
  let count = 0;
  for (const observation of ring) {
    if (now - observation.at > MAX_GAP_MS || observation.apr < FLOOR_APR) return count;
    count += 1;
  }
  return count;
}

function assertCountIsPrefixLength(snap: Snap): void {
  const { last, ring } = snap;
  if (last === null) return;
  assert(
    last.consecutiveCount <= ring.length,
    "count-within-ring",
    `count ${last.consecutiveCount} > ring ${ring.length}`,
  );
  const expected = contiguousEligiblePrefix(ring, last.countedAt);
  assert(
    last.consecutiveCount === expected,
    "count-is-contiguous-prefix",
    `count ${last.consecutiveCount} != contiguous prefix ${expected} over ${JSON.stringify(ring)}`,
  );
  if (last.appended) {
    assert(
      ring[0] !== undefined && ring[0].at === last.at && ring[0].apr === last.apr,
      "appended-print-is-head",
      `head ${JSON.stringify(ring[0])} vs print at ${last.at} apr ${last.apr}`,
    );
  }
}

/** A fresh print has no identity of its own, so it is always a NEW
 *  observation: it must be recorded even when a corrected clock sits at or
 *  behind the persisted head, and it must become the head. */
function assertFreshPrintAlwaysRecorded(snap: Snap): void {
  const { last, ring } = snap;
  if (last === null || last.identityAt !== null) return;
  assert(
    last.appended,
    "fresh-print-always-recorded",
    `fresh print (clock ${last.at}, apr ${last.apr}) was refused over ${JSON.stringify(ring)}`,
  );
  assert(
    ring[0] !== undefined && ring[0].at === last.at && ring[0].apr === last.apr,
    "fresh-print-is-head",
    `head ${JSON.stringify(ring[0])} vs fresh print at ${last.at} apr ${last.apr}`,
  );
}

/** A clock reading at or behind the persisted head makes the real gap to those
 *  prints unmeasurable, so their continuity cannot be shown. The observation is
 *  still recorded, but the streak must restart at it: one fresh print must
 *  never chain onto a stale history and satisfy the confirm window. */
function assertClockBackstepRestartsStreak(snap: Snap): void {
  const { last, ring } = snap;
  if (last === null || !last.appended || last.identityAt !== null) return;
  if (last.previousHeadAt === null || last.clockAt > last.previousHeadAt) return;
  assert(
    last.resetOnClockBackstep,
    "clock-backstep-is-flagged",
    `clock ${last.clockAt} behind head ${last.previousHeadAt} was not flagged as a restart`,
  );
  assert(
    ring.length === 1 && ring[0]?.at === last.at,
    "clock-backstep-restarts-streak",
    `ring ${JSON.stringify(ring)} chained a print whose clock (${last.clockAt}) read behind head ${last.previousHeadAt}`,
  );
  const expected = last.apr >= FLOOR_APR ? 1 : 0;
  assert(
    last.consecutiveCount === expected,
    "clock-backstep-counts-once",
    `backstep print (apr ${last.apr}) counted ${last.consecutiveCount}, expected ${expected}`,
  );
}

function assertSpikeNeverQualifies(snap: Snap): void {
  const { last, ring } = snap;
  if (last === null) return;
  // A lone above-floor print counts once — unless the print itself is older
  // than the confirmation gap (a stale universe print is recorded, never
  // counted, which is the same rule the contiguous-prefix check enforces).
  const loneHeadAboveFloor =
    last.appended &&
    last.apr >= FLOOR_APR &&
    ring[0] !== undefined &&
    last.countedAt - ring[0].at <= MAX_GAP_MS &&
    ring.slice(1).every((observation) => observation.apr < FLOOR_APR);
  if (loneHeadAboveFloor) {
    assert(
      last.consecutiveCount === 1,
      "single-spike-counts-once",
      `lone above-floor print at ${last.at} counted ${last.consecutiveCount}`,
    );
  }
  if (last.apr < FLOOR_APR && last.appended) {
    assert(
      last.consecutiveCount === 0,
      "below-floor-print-breaks-streak",
      `print apr ${last.apr} < ${FLOOR_APR} still counted ${last.consecutiveCount}`,
    );
  }
}

export default test<Act, undefined, { apr: typeof aprHost }>({
  id: "runner-apr-ring-persistence",
  description:
    "the runner APR confirmation ring never double-records a print, stays bounded and newest-first, survives restart, and never counts a stale or below-floor prefix",
  maxSteps: 10,
  hosts: { apr: aprHost },
  cover: { "ring-holds-print": 50, "fresh-print-recorded": 20, "clock-backstep-reset": 10 },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "observeServed", apr: 900, stalePrintMs: 0 }, 3),
      choice<Act>({ op: "observeServed", apr: 700, stalePrintMs: 30_000 }, 2),
      choice<Act>({ op: "observeFresh", apr: 900 }, 3),
      choice<Act>({ op: "observeFresh", apr: 120 }, 2),
      choice<Act>({ op: "observeServed", apr: 900, stalePrintMs: MAX_GAP_MS + 60_000 }, 2),
      choice<Act>({ op: "advance", byMs: SCAN_INTERVAL_MS }, 3),
      choice<Act>({ op: "advance", byMs: -5 * SCAN_INTERVAL_MS }, 2),
      choice<Act>({ op: "restart" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.apr.send(action);
  },
  check(w) {
    const snap = w.snapshots.apr;
    assertRingPersistence(snap);
    assertFreshPrintAlwaysRecorded(snap);
    assertClockBackstepRestartsStreak(snap);
    assertCountIsPrefixLength(snap);
    assertSpikeNeverQualifies(snap);
    if (snap.ring.length > 0) w.collect("ring-holds-print");
    if (snap.last !== null && snap.last.identityAt === null && snap.last.appended) {
      w.collect("fresh-print-recorded");
    }
    if (snap.last?.resetOnClockBackstep === true) w.collect("clock-backstep-reset");
  },
});
