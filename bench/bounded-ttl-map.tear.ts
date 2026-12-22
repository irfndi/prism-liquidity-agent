/**
 * BoundedTtlMap: TTL expiry, LRU bound, and value integrity across a moving
 * clock.
 *
 * The engine keeps DLMM clients (~0.6 MB each) and pool metadata here, so the
 * failure modes that matter are all sequence-dependent: an entry served past
 * its TTL (a stale client priced against a dead pool), the map growing past
 * its bound (unbounded RSS on a 60-pool scan), and `hasFresh` disagreeing with
 * `get` (a caller that skips a refresh and then reads null).
 *
 * The model tracks only what the app cannot report — the order and time of
 * writes/reads, which is what decides recency — and judges the app's own
 * answers against it. It never re-derives the eviction order: it only checks
 * the NECESSARY condition for an eviction (enough distinct keys touched after
 * the write), so a wrong answer can never be excused by the model's guess.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { BoundedTtlMap } from "../engine/bounded-ttl-map.js";

const TTL_MS = 1_000;
const MAX_ENTRIES = 2;
const KEYS = ["a", "b", "c"] as const;
const VALUES = ["A", "B", "C", "D"] as const;

type Key = (typeof KEYS)[number];
type Value = (typeof VALUES)[number];

type Act =
  | { op: "set"; key: Key; value: Value }
  | { op: "get"; key: Key }
  | { op: "hasFresh"; key: Key }
  | { op: "delete"; key: Key }
  | { op: "advance"; byMs: number };

interface Clock {
  value: number;
}

interface App {
  clock: Clock;
  map: BoundedTtlMap<string, string>;
  lastGet: { key: Key; value: string | null; at: number } | null;
  lastHasFresh: { key: Key; fresh: boolean; at: number } | null;
}

interface Snap {
  readonly now: number;
  readonly size: number;
  readonly lastGet: App["lastGet"];
  readonly lastHasFresh: App["lastHasFresh"];
}

const mapHost = host<App, Act, { op: string }, Snap>({
  open: () => {
    const clock: Clock = { value: 0 };
    return {
      clock,
      map: new BoundedTtlMap<string, string>({
        maxEntries: MAX_ENTRIES,
        ttlMs: TTL_MS,
        now: () => clock.value,
      }),
      lastGet: null,
      lastHasFresh: null,
    };
  },
  act: (app, action) => {
    // An observation only speaks for the state it was taken in: drop it as soon
    // as anything else touches the map so `check` never judges a stale read
    // against a later write.
    if (action.op !== "get") app.lastGet = null;
    if (action.op !== "hasFresh") app.lastHasFresh = null;
    if (action.op === "advance") {
      app.clock.value += action.byMs;
      return { op: "advance" };
    }
    if (action.op === "set") {
      app.map.set(action.key, action.value);
      return { op: "set" };
    }
    if (action.op === "get") {
      app.lastGet = { key: action.key, value: app.map.get(action.key), at: app.clock.value };
      return { op: "get" };
    }
    if (action.op === "hasFresh") {
      app.lastHasFresh = {
        key: action.key,
        fresh: app.map.hasFresh(action.key),
        at: app.clock.value,
      };
      return { op: "hasFresh" };
    }
    app.map.delete(action.key);
    return { op: "delete" };
  },
  observe: (app) => ({
    now: app.clock.value,
    size: app.map.size,
    lastGet: app.lastGet,
    lastHasFresh: app.lastHasFresh,
  }),
});

/** One event in the model's history (newest last). */
interface Event {
  readonly kind: "set" | "delete" | "get";
  readonly key: string;
  readonly value?: string;
  readonly at: number;
}

interface History {
  readonly events: Event[];
}

function isWrite(event: Event): boolean {
  return event.kind === "set" || event.kind === "delete";
}

/** Index of the newest write/delete of `key`, or -1. */
function lastWriteIndex(events: ReadonlyArray<Event>, key: string): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.key === key && isWrite(event)) return i;
  }
  return -1;
}

/**
 * Bound eviction can only have dropped `key` if at least `maxEntries` DISTINCT
 * other keys were touched (written or read) after it — reads refresh recency.
 * A necessary condition only: it never explains a null the map actually owes
 * to expiry or a delete.
 */
function evictionPossible(events: ReadonlyArray<Event>, writeIndex: number, key: string): boolean {
  const distinct = new Set<string>();
  for (let i = writeIndex + 1; i < events.length; i++) {
    const other = events[i]!;
    if (other.key !== key) distinct.add(other.key);
  }
  return distinct.size >= MAX_ENTRIES;
}

export default test<Act, History, { map: typeof mapHost }>({
  id: "bounded-ttl-map-expiry-and-bound",
  description:
    "a bounded TTL/LRU map never serves an expired value, never exceeds its bound, and keeps hasFresh consistent with get",
  maxSteps: 10,
  hosts: { map: mapHost },
  state: () => ({ events: [] }),
  choices(): Choice<Act>[] {
    const actions: Choice<Act>[] = [];
    for (const key of KEYS) {
      for (const value of VALUES) actions.push(choice<Act>({ op: "set", key, value }, 1));
      actions.push(choice<Act>({ op: "get", key }, 2));
      actions.push(choice<Act>({ op: "hasFresh", key }, 1));
      actions.push(choice<Act>({ op: "delete", key }, 1));
    }
    actions.push(choice<Act>({ op: "advance", byMs: TTL_MS }, 2));
    actions.push(choice<Act>({ op: "advance", byMs: TTL_MS + 1 }, 2));
    return actions;
  },
  act(w, action) {
    const at = w.snapshots.map.now;
    // Events land at the snapshot's clock; `advance` never touches the map.
    if (action.op === "set") {
      w.state.events.push({ kind: "set", key: action.key, value: action.value, at });
    }
    if (action.op === "get") w.state.events.push({ kind: "get", key: action.key, at });
    if (action.op === "delete") w.state.events.push({ kind: "delete", key: action.key, at });
    w.hosts.map.send(action);
  },
  check(w) {
    const snap = w.snapshots.map;
    judgeBound(snap);
    judgeGet(snap, w.state.events);
    judgeHasFresh(snap, w.state.events);
  },
});

function judgeBound(snap: Snap): void {
  assert(
    snap.size <= MAX_ENTRIES,
    "map-never-exceeds-bound",
    `size=${snap.size} exceeds maxEntries=${MAX_ENTRIES} at t=${snap.now}`,
  );
}

function judgeGet(snap: Snap, events: ReadonlyArray<Event>): void {
  const read = snap.lastGet;
  if (read === null) return;
  const index = lastWriteIndex(events, read.key);
  const written = index === -1 ? undefined : events[index]!;
  if (read.value !== null) {
    judgeServedValue(read, written);
    return;
  }
  if (written === undefined || written.kind !== "set") return;
  judgeHiddenWrite(read, written, events, index);
}

function judgeServedValue(read: NonNullable<Snap["lastGet"]>, written: Event | undefined): void {
  assert(
    written !== undefined && written.kind === "set" && written.value === read.value,
    "served-value-is-the-written-value",
    `get(${read.key}) returned ${read.value}, last write was ${JSON.stringify(written)}`,
  );
  assert(
    written !== undefined && read.at - written.at <= TTL_MS,
    "never-serves-an-expired-entry",
    `get(${read.key}) at t=${read.at} served an entry past its ttl ${TTL_MS}ms`,
  );
}

function judgeHiddenWrite(
  read: NonNullable<Snap["lastGet"]>,
  written: Event,
  events: ReadonlyArray<Event>,
  index: number,
): void {
  const expired = read.at - written.at > TTL_MS;
  assert(
    expired || evictionPossible(events, index, read.key),
    "only-expiry-delete-or-eviction-hides-a-write",
    `get(${read.key}) at t=${read.at} returned null for an entry written at t=${written.at} (ttl ${TTL_MS}ms, bound ${MAX_ENTRIES}) inside its TTL and under no eviction pressure`,
  );
}

function judgeHasFresh(snap: Snap, events: ReadonlyArray<Event>): void {
  const probe = snap.lastHasFresh;
  if (probe === null || !probe.fresh) return;
  const index = lastWriteIndex(events, probe.key);
  const written = index === -1 ? undefined : events[index]!;
  assert(
    written !== undefined && written.kind === "set",
    "has-fresh-implies-a-live-write",
    `hasFresh(${probe.key}) reported fresh with no live recorded write`,
  );
  assert(
    written !== undefined && probe.at - written.at <= TTL_MS,
    "has-fresh-implies-unexpired",
    `hasFresh(${probe.key}) at t=${probe.at} reported fresh past its ttl ${TTL_MS}ms`,
  );
}
