import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  publish,
  route,
  type CopySignalObservation,
  type FeedOptions,
  type FeedState,
  type HealthVerdict,
} from "../engine/copy-signal-feed.js";

const RETENTION_MS = 60_000;
const STALE_MS = 30_000;
const MAX_ENTRIES = 4;

type Act =
  | { op: "advance"; byMs: number }
  | { op: "publish"; when: "past" | "now" | "future" }
  | { op: "health" }
  | { op: "list" };

type Reply =
  | { op: "advance"; now: number }
  | { op: "publish"; status: number }
  | { op: "health"; status: number }
  | { op: "list"; status: number };

interface Snap {
  readonly now: number;
  readonly observations: readonly { readonly observedAt: number }[];
  readonly lastHealth: HealthVerdict | null;
  readonly lastActionPruned: boolean;
}

interface FeedApp {
  readonly state: FeedState;
  readonly options: FeedOptions;
  now: number;
  lastHealth: HealthVerdict | null;
  lastActionPruned: boolean;
}

const feedHost = host<FeedApp, Act, Reply, Snap>({
  open: () => {
    const app: FeedApp = {
      state: { observations: [] },
      now: 10_000_000,
      lastHealth: null,
      lastActionPruned: false,
      options: {
        token: "test-token",
        retentionMs: RETENTION_MS,
        maxEntries: MAX_ENTRIES,
        staleMs: STALE_MS,
        now: () => app.now,
      },
    };
    return app;
  },
  act: (app, action) => {
    if (action.op === "advance") {
      app.now += action.byMs;
      app.lastActionPruned = false;
      return { op: "advance", now: app.now };
    }
    app.lastActionPruned = true;
    if (action.op === "publish") {
      const observedAt =
        app.now +
        (action.when === "future"
          ? RETENTION_MS * 4
          : action.when === "past"
            ? -RETENTION_MS * 2
            : 0);
      const observation: CopySignalObservation = {
        wallet: "11111111111111111111111111111111",
        poolAddress: "pool-a",
        action: "ENTER",
        confidence: 0.8,
        observedAt,
      };
      const reply = publish(app.state, app.options, JSON.stringify(observation));
      return { op: "publish", status: reply.status };
    }
    if (action.op === "health") {
      const reply = route(app.state, app.options, { method: "GET", path: "/health", body: "" });
      // SAFETY: the /health route always returns its HealthVerdict body.
      app.lastHealth = reply.body as HealthVerdict;
      return { op: "health", status: reply.status };
    }
    const reply = route(app.state, app.options, { method: "GET", path: "/signals", body: "" });
    return { op: "list", status: reply.status };
  },
  observe: (app) => ({
    now: app.now,
    observations: app.state.observations.map((observation) => ({
      observedAt: observation.observedAt,
    })),
    lastHealth: app.lastHealth,
    lastActionPruned: app.lastActionPruned,
  }),
});

export default test<Act, undefined, { feed: typeof feedHost }>({
  id: "copy-signal-feed-retention",
  description: "future-dated observations must not bypass retention or corrupt feed health",
  maxSteps: 6,
  hosts: { feed: feedHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "publish", when: "future" }, 3),
      choice<Act>({ op: "publish", when: "now" }, 2),
      choice<Act>({ op: "publish", when: "past" }, 2),
      choice<Act>({ op: "advance", byMs: RETENTION_MS * 2 }, 3),
      choice<Act>({ op: "health" }, 2),
      choice<Act>({ op: "list" }, 1),
    ];
  },
  act(w, action) {
    w.hosts.feed.send(action);
  },
  check(w) {
    const { now, observations, lastHealth, lastActionPruned } = w.snapshots.feed;
    for (const observation of observations) {
      assert(
        observation.observedAt <= now,
        "retained-observation-not-future-dated",
        `retained observedAt=${observation.observedAt} while now=${now}`,
      );
      if (lastActionPruned) {
        assert(
          now - observation.observedAt <= RETENTION_MS,
          "retained-observation-within-retention",
          `retained observation age ${now - observation.observedAt}ms exceeds retention ${RETENTION_MS}ms`,
        );
      }
    }
    if (lastHealth !== null && lastHealth.ageMs !== null) {
      assert(
        lastHealth.ageMs >= 0,
        "health-age-not-negative",
        `health reported ageMs=${lastHealth.ageMs} at now=${now}`,
      );
      assert(
        lastHealth.ageMs <= STALE_MS,
        "health-age-within-stale-window",
        `health reported ageMs=${lastHealth.ageMs} above staleMs=${STALE_MS}`,
      );
    }
  },
});
