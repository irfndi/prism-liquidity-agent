import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { PublicProviderBreaker } from "../engine/public-data-client.js";

const FAILURE_THRESHOLD = 2;
const COOLDOWN_MS = 1_000;

type Act =
  | { op: "fail" }
  | { op: "succeed" }
  | { op: "advance"; byMs: number }
  | { op: "request"; slot: "a" | "b" }
  | { op: "settle"; gateId: number; ok: boolean };

type Reply =
  | { op: "fail" | "succeed" }
  | { op: "advance"; now: number }
  | { op: "request"; allowed: boolean; gateId: number | null }
  | { op: "settle"; gateId: number; ok: boolean };

interface Trial {
  readonly id: number;
  readonly slot: "a" | "b";
  settled: boolean;
  inHalfOpen: boolean;
}

interface BreakerApp {
  readonly breaker: PublicProviderBreaker;
  now: number;
  nextGateId: number;
  sawOpenBlock: boolean;
  halfOpen: boolean;
  trials: Trial[];
}

interface Snap {
  readonly now: number;
  readonly sawOpenBlock: boolean;
  readonly halfOpen: boolean;
  readonly liveTrials: readonly { readonly id: number; readonly inHalfOpen: boolean }[];
}

function endHalfOpen(app: BreakerApp): void {
  app.halfOpen = false;
}

function failBreaker(app: BreakerApp): Reply {
  app.breaker.recordFailure(app.now);
  endHalfOpen(app);
  app.sawOpenBlock = !app.breaker.canTry(app.now);
  return { op: "fail" };
}

function succeedBreaker(app: BreakerApp): Reply {
  app.breaker.recordSuccess();
  app.halfOpen = false;
  app.sawOpenBlock = false;
  return { op: "succeed" };
}

function advanceClock(app: BreakerApp, byMs: number): Reply {
  app.now += byMs;
  return { op: "advance", now: app.now };
}

function startRequest(app: BreakerApp, slot: "a" | "b"): Reply {
  if (!app.breaker.canTry(app.now)) {
    app.sawOpenBlock = true;
    return { op: "request", allowed: false, gateId: null };
  }
  if (app.sawOpenBlock && !app.halfOpen) {
    app.halfOpen = true;
    app.sawOpenBlock = false;
  }
  const trial: Trial = {
    id: app.nextGateId++,
    slot,
    settled: false,
    inHalfOpen: app.halfOpen,
  };
  app.trials.push(trial);
  return { op: "request", allowed: true, gateId: trial.id };
}

function settleRequest(app: BreakerApp, gateId: number, ok: boolean): Reply {
  const trial = app.trials.find((candidate) => candidate.id === gateId);
  if (trial === undefined) throw new Error(`unknown trial ${gateId}`);
  if (ok) {
    app.breaker.recordSuccess();
    app.sawOpenBlock = false;
  } else {
    app.breaker.recordFailure(app.now);
    app.sawOpenBlock = !app.breaker.canTry(app.now);
  }
  trial.settled = true;
  endHalfOpen(app);
  return { op: "settle", gateId: trial.id, ok };
}

const breakerHost = host<BreakerApp, Act, Reply, Snap>({
  open: () => ({
    breaker: new PublicProviderBreaker(FAILURE_THRESHOLD, COOLDOWN_MS),
    now: 0,
    nextGateId: 1,
    sawOpenBlock: false,
    halfOpen: false,
    trials: [],
  }),
  act: (app, action) => {
    if (action.op === "fail") return failBreaker(app);
    if (action.op === "succeed") return succeedBreaker(app);
    if (action.op === "advance") return advanceClock(app, action.byMs);
    if (action.op === "request") return startRequest(app, action.slot);
    return settleRequest(app, action.gateId, action.ok);
  },
  observe: (app) => ({
    now: app.now,
    sawOpenBlock: app.sawOpenBlock,
    halfOpen: app.halfOpen,
    liveTrials: app.trials
      .filter((trial) => !trial.settled)
      .map((trial) => ({ id: trial.id, inHalfOpen: trial.inHalfOpen })),
  }),
});

export default test<Act, undefined, { breaker: typeof breakerHost }>({
  id: "public-provider-breaker-half-open",
  description: "after cooldown only one half-open trial may be in flight",
  maxSteps: 12,
  concurrency: 2,
  hosts: { breaker: breakerHost },
  choices(w): Choice<Act>[] {
    const actions: Choice<Act>[] = [
      choice<Act>({ op: "fail" }, 2),
      choice<Act>({ op: "succeed" }, 1),
      choice<Act>({ op: "advance", byMs: 600 }, 2),
      choice<Act>({ op: "request", slot: "a" }, 3),
      choice<Act>({ op: "request", slot: "b" }, 3),
    ];
    for (const trial of w.snapshots.breaker.liveTrials) {
      actions.push(
        choice<Act>({ op: "settle", gateId: trial.id, ok: true }, 2),
        choice<Act>({ op: "settle", gateId: trial.id, ok: false }, 2),
      );
    }
    return actions;
  },
  act(w, action) {
    w.hosts.breaker.send(action);
  },
  check(w) {
    const { halfOpen, liveTrials } = w.snapshots.breaker;
    if (!halfOpen) return;
    const halfOpenTrials = liveTrials.filter((trial) => trial.inHalfOpen);
    assert(
      halfOpenTrials.length <= 1,
      "one-half-open-trial",
      `half-open allowed ${halfOpenTrials.length} concurrent trials: ${JSON.stringify(halfOpenTrials.map((trial) => trial.id))}`,
    );
  },
});
