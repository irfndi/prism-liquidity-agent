import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { BoundedTtlCache } from "../engine/public-data-client.js";

type Key = "a" | "b";
type Act =
  | { op: "start"; key: Key }
  | { op: "clear" }
  | { op: "resolve"; gateId: number; value: string }
  | { op: "reject"; gateId: number };

type Reply =
  | { op: "start"; gateId: number | null; fetchCalls: number }
  | { op: "clear" }
  | { op: "resolve"; gateId: number; ok: true; value: string }
  | { op: "reject"; gateId: number; ok: false };

interface Gate {
  readonly id: number;
  readonly key: Key;
  readonly promise: Promise<string>;
  resolve(value: string): void;
  reject(error: Error): void;
  settled?: Promise<unknown>;
}

interface Snap {
  readonly cached: { readonly a: string | null; readonly b: string | null };
  readonly gates: readonly {
    readonly id: number;
    readonly key: Key;
    readonly settled: boolean;
    readonly orphaned: boolean;
  }[];
  readonly fetchCalls: number;
}

interface CacheApp {
  readonly cache: BoundedTtlCache<string>;
  readonly gates: Map<number, Gate>;
  readonly settledIds: Set<number>;
  readonly orphanedIds: Set<number>;
  nextGateId: number;
  fetchCalls: number;
}

const TTL_MS = 1_000_000_000_000;

const cacheHost = host<CacheApp, Act, Reply, Snap>({
  open: () => ({
    cache: new BoundedTtlCache<string>(8),
    gates: new Map(),
    settledIds: new Set(),
    orphanedIds: new Set(),
    nextGateId: 1,
    fetchCalls: 0,
  }),
  act: async (app, action) => {
    if (action.op === "start") {
      let created: Gate | null = null;
      const pending = app.cache.getOrFetch(action.key, TTL_MS, () => {
        app.fetchCalls += 1;
        let resolve!: (value: string) => void;
        let reject!: (error: Error) => void;
        const promise = new Promise<string>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        created = {
          id: app.nextGateId++,
          key: action.key,
          promise,
          resolve,
          reject,
        };
        app.gates.set(created.id, created);
        return promise;
      });
      if (created !== null) {
        const gate: Gate = created;
        gate.settled = pending.then(
          (value) => {
            app.settledIds.add(gate.id);
            return value;
          },
          () => {
            app.settledIds.add(gate.id);
          },
        );
        return { op: "start", gateId: gate.id, fetchCalls: app.fetchCalls };
      }
      return { op: "start", gateId: null, fetchCalls: app.fetchCalls };
    }
    if (action.op === "clear") {
      for (const gate of app.gates.values()) {
        if (!app.settledIds.has(gate.id)) app.orphanedIds.add(gate.id);
      }
      app.cache.clear();
      return { op: "clear" };
    }
    const gate = app.gates.get(action.gateId);
    if (gate === undefined) throw new Error(`unknown gate ${action.gateId}`);
    if (action.op === "resolve") {
      gate.resolve(action.value);
      await gate.settled;
      return { op: "resolve", gateId: gate.id, ok: true, value: action.value };
    }
    gate.reject(new Error("boom"));
    await gate.settled;
    return { op: "reject", gateId: gate.id, ok: false };
  },
  observe: async (app) => ({
    cached: {
      a: app.cache.get("a") ?? null,
      b: app.cache.get("b") ?? null,
    },
    gates: [...app.gates.values()].map((gate) => ({
      id: gate.id,
      key: gate.key,
      settled: app.settledIds.has(gate.id),
      orphaned: app.orphanedIds.has(gate.id),
    })),
    fetchCalls: app.fetchCalls,
  }),
});

export default test<Act, undefined, { cache: typeof cacheHost }>({
  id: "bounded-ttl-cache-concurrency",
  maxSteps: 8,
  concurrency: 2,
  hosts: { cache: cacheHost },
  choices(w): Choice<Act>[] {
    const actions: Choice<Act>[] = [
      choice<Act>({ op: "start", key: "a" }, 3),
      choice<Act>({ op: "start", key: "b" }, 2),
      choice<Act>({ op: "clear" }, 2),
    ];
    for (const gate of w.snapshots.cache.gates) {
      if (gate.settled) continue;
      actions.push(
        choice<Act>({ op: "resolve", gateId: gate.id, value: `${gate.key}-${gate.id}` }, 2),
        choice<Act>({ op: "reject", gateId: gate.id }, 2),
      );
    }
    return actions;
  },
  act(w, action) {
    w.hosts.cache.send(action);
  },
  check(w) {
    for (const key of ["a", "b"] as const) {
      const live = w.snapshots.cache.gates.filter(
        (gate) => gate.key === key && !gate.settled && !gate.orphaned,
      );
      assert(
        live.length <= 1,
        "one-live-fetch-per-key",
        `key ${key} has live in-flight fetches ${JSON.stringify(live.map((g) => g.id))}`,
      );
    }
    const liveCount = w.snapshots.cache.gates.filter(
      (gate) => !gate.settled && !gate.orphaned,
    ).length;
    assert(
      liveCount <= w.snapshots.cache.fetchCalls,
      "fetch-count-covers-live-gates",
      `live ${liveCount} > fetchCalls ${w.snapshots.cache.fetchCalls}`,
    );
  },
});
