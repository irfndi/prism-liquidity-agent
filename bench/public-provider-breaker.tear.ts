import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { PublicProviderBreaker } from "../engine/public-data-client.js";

const FAILURE_THRESHOLD = 2;
const COOLDOWN_MS = 1_000;
const TRIAL_TIMEOUT_MS = 1_200;

type Act =
  | { op: "fail" }
  | { op: "succeed" }
  | { op: "advance"; byMs: number }
  | { op: "request"; slot: "a" | "b" }
  | { op: "settle"; gateId: number; ok: boolean }
  | { op: "abandon"; gateId: number };

type Reply =
  | { op: "fail" | "succeed" }
  | { op: "advance"; now: number }
  | { op: "request"; allowed: boolean; gateId: number | null }
  | { op: "settle"; gateId: number; ok: boolean }
  | { op: "abandon"; gateId: number };

interface Trial {
  readonly id: number;
  readonly slot: "a" | "b";
  settled: boolean;
  abandoned: boolean;
  inHalfOpen: boolean;
}

interface BreakerApp {
  readonly breaker: PublicProviderBreaker;
  now: number;
  nextGateId: number;
  sawOpenBlock: boolean;
  halfOpen: boolean;
  halfOpenClaimedAt: number | null;
  lastRequestWedgeViolation: boolean;
  trials: Trial[];
}

interface Snap {
  readonly now: number;
  readonly sawOpenBlock: boolean;
  readonly halfOpen: boolean;
  readonly lastRequestWedgeViolation: boolean;
  readonly liveTrials: readonly { readonly id: number; readonly inHalfOpen: boolean }[];
}

function endHalfOpen(app: BreakerApp): void {
  app.halfOpen = false;
  app.halfOpenClaimedAt = null;
}

function failBreaker(app: BreakerApp): Reply {
  app.lastRequestWedgeViolation = false;
  app.breaker.recordFailure(app.now);
  endHalfOpen(app);
  const allowed = app.breaker.canTry(app.now);
  app.sawOpenBlock = !allowed;
  if (allowed) app.halfOpenClaimedAt = app.now;
  return { op: "fail" };
}

function succeedBreaker(app: BreakerApp): Reply {
  app.lastRequestWedgeViolation = false;
  app.breaker.recordSuccess();
  app.halfOpen = false;
  app.halfOpenClaimedAt = null;
  app.sawOpenBlock = false;
  return { op: "succeed" };
}

function advanceClock(app: BreakerApp, byMs: number): Reply {
  app.now += byMs;
  return { op: "advance", now: app.now };
}

function noteTrialClaim(app: BreakerApp, stealDue: boolean): void {
  if (app.sawOpenBlock && !app.halfOpen) {
    app.halfOpen = true;
    app.sawOpenBlock = false;
    app.halfOpenClaimedAt = app.now;
  } else if (stealDue && app.halfOpen) {
    // The trial bound elapsed: this request steals the claim, superseding any
    // still-live trial (a slow trial may be displaced once, never wedged).
    app.halfOpenClaimedAt = app.now;
    for (const trial of app.trials) {
      if (trial.inHalfOpen) trial.inHalfOpen = false;
    }
  }
}

function startRequest(app: BreakerApp, slot: "a" | "b"): Reply {
  // Wedge condition: a half-open trial was claimed, its bound has elapsed, and
  // no live trial holds the slot (the claim belongs to an abandoned trial).
  // A breaker honoring the trial bound must allow this request.
  const stealDue =
    app.halfOpenClaimedAt !== null && app.now - app.halfOpenClaimedAt >= TRIAL_TIMEOUT_MS;
  const liveHalfOpenTrial = app.trials.some((trial) => !trial.settled && trial.inHalfOpen);
  const wedgeBefore = app.halfOpen && stealDue && !liveHalfOpenTrial;
  if (!app.breaker.canTry(app.now)) {
    app.sawOpenBlock = true;
    app.lastRequestWedgeViolation = wedgeBefore;
    return { op: "request", allowed: false, gateId: null };
  }
  app.lastRequestWedgeViolation = false;
  noteTrialClaim(app, stealDue);
  const trial: Trial = {
    id: app.nextGateId++,
    slot,
    settled: false,
    abandoned: false,
    inHalfOpen: app.halfOpen,
  };
  app.trials.push(trial);
  return { op: "request", allowed: true, gateId: trial.id };
}

function settleRequest(app: BreakerApp, gateId: number, ok: boolean): Reply {
  app.lastRequestWedgeViolation = false;
  const trial = app.trials.find((candidate) => candidate.id === gateId);
  if (trial === undefined) throw new Error(`unknown trial ${gateId}`);
  let peekClaimed = false;
  if (ok) {
    app.breaker.recordSuccess();
    app.sawOpenBlock = false;
  } else {
    app.breaker.recordFailure(app.now);
    peekClaimed = app.breaker.canTry(app.now);
    app.sawOpenBlock = !peekClaimed;
  }
  trial.settled = true;
  endHalfOpen(app);
  if (peekClaimed) app.halfOpenClaimedAt = app.now;
  return { op: "settle", gateId: trial.id, ok };
}

function abandonRequest(app: BreakerApp, gateId: number): Reply {
  app.lastRequestWedgeViolation = false;
  const trial = app.trials.find((candidate) => candidate.id === gateId);
  if (trial === undefined) throw new Error(`unknown trial ${gateId}`);
  // The caller returned/threw without recording an outcome: the breaker keeps
  // its half-open claim (halfOpenClaimedAt untouched) until the bound elapses.
  trial.abandoned = true;
  trial.settled = true;
  return { op: "abandon", gateId: trial.id };
}

const breakerHost = host<BreakerApp, Act, Reply, Snap>({
  open: () => ({
    breaker: new PublicProviderBreaker(FAILURE_THRESHOLD, COOLDOWN_MS, TRIAL_TIMEOUT_MS),
    now: 0,
    nextGateId: 1,
    sawOpenBlock: false,
    halfOpen: false,
    halfOpenClaimedAt: null,
    lastRequestWedgeViolation: false,
    trials: [],
  }),
  act: (app, action) => {
    if (action.op === "fail") return failBreaker(app);
    if (action.op === "succeed") return succeedBreaker(app);
    if (action.op === "advance") {
      app.lastRequestWedgeViolation = false;
      return advanceClock(app, action.byMs);
    }
    if (action.op === "request") return startRequest(app, action.slot);
    if (action.op === "abandon") return abandonRequest(app, action.gateId);
    return settleRequest(app, action.gateId, action.ok);
  },
  observe: (app) => ({
    now: app.now,
    sawOpenBlock: app.sawOpenBlock,
    halfOpen: app.halfOpen,
    lastRequestWedgeViolation: app.lastRequestWedgeViolation,
    liveTrials: app.trials
      .filter((trial) => !trial.settled)
      .map((trial) => ({ id: trial.id, inHalfOpen: trial.inHalfOpen })),
  }),
});

export default test<Act, undefined, { breaker: typeof breakerHost }>({
  id: "public-provider-breaker-half-open",
  description:
    "after cooldown only one half-open trial may be in flight, and an abandoned trial cannot wedge the breaker past its bound",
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
        choice<Act>({ op: "abandon", gateId: trial.id }, 1),
      );
    }
    return actions;
  },
  act(w, action) {
    w.hosts.breaker.send(action);
  },
  check(w) {
    const { halfOpen, liveTrials, lastRequestWedgeViolation } = w.snapshots.breaker;
    assert(
      !lastRequestWedgeViolation,
      "half-open-liveness-after-abandoned-trial",
      "a request after the half-open trial bound elapsed was denied with no live trial holding the claim (wedged breaker)",
    );
    if (!halfOpen) return;
    const halfOpenTrials = liveTrials.filter((trial) => trial.inHalfOpen);
    assert(
      halfOpenTrials.length <= 1,
      "one-half-open-trial",
      `half-open allowed ${halfOpenTrials.length} concurrent trials: ${JSON.stringify(halfOpenTrials.map((trial) => trial.id))}`,
    );
  },
});
