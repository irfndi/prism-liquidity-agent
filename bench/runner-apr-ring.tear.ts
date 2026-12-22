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
  | { op: "observe"; apr: number; stalePrintMs: number | null }
  | { op: "restart" }
  | { op: "advance"; byMs: number };

type Reply = { op: Act["op"]; appended: boolean; count: number };

interface Observation {
  readonly at: number;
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

const aprHost = host<App, Act, Reply, Snap>({
  open: () => ({
    now: BASE_NOW,
    metadata: null,
    ring: [],
    last: null,
  }),
  act: (app, a) => {
    if (a.op === "advance") {
      app.now += a.byMs;
      return { op: a.op, appended: false, count: 0 };
    }
    if (a.op === "restart") {
      // A fresh process: the ring is rebuilt from the persisted metadata only.
      app.ring = parseRing(app.metadata);
      return { op: a.op, appended: false, count: app.ring.length };
    }
    // A universe print served again carries its own (earlier) observed time.
    const at = a.stalePrintMs === null ? app.now : app.now - a.stalePrintMs;
    const appended = appendRunnerAprObservation({
      ring: app.ring,
      at,
      apr: a.apr,
      maxEntries: MAX_RUNNER_CONFIRM_CYCLES,
    });
    if (appended.appended) {
      app.ring = appended.ring;
      app.metadata = JSON.stringify(appended.ring);
    }
    const count = consecutiveAboveFloorObservations(
      appended.appended ? appended.ring : app.ring,
      FLOOR_APR,
      appended.appended ? at : (app.ring[0]?.at ?? app.now),
      MAX_GAP_MS,
    );
    app.last = {
      at,
      apr: a.apr,
      consecutiveCount: count,
      appended: appended.appended,
    };
    return { op: a.op, appended: appended.appended, count };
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
  const now = last.appended ? last.at : (ring[0]?.at ?? snap.now);
  const expected = contiguousEligiblePrefix(ring, now);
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

function assertSpikeNeverQualifies(snap: Snap): void {
  const { last, ring } = snap;
  if (last === null) return;
  const loneHeadAboveFloor =
    last.appended &&
    last.apr >= FLOOR_APR &&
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
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "observe", apr: 900, stalePrintMs: null }, 3),
      choice<Act>({ op: "observe", apr: 700, stalePrintMs: 30_000 }, 2),
      choice<Act>({ op: "observe", apr: 120, stalePrintMs: null }, 2),
      choice<Act>({ op: "observe", apr: 900, stalePrintMs: MAX_GAP_MS + 60_000 }, 2),
      choice<Act>({ op: "advance", byMs: SCAN_INTERVAL_MS }, 3),
      choice<Act>({ op: "restart" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.apr.send(action);
  },
  check(w) {
    const snap = w.snapshots.apr;
    assertRingPersistence(snap);
    assertCountIsPrefixLength(snap);
    assertSpikeNeverQualifies(snap);
    if (snap.ring.length > 0) w.collect("ring-holds-print");
  },
});
