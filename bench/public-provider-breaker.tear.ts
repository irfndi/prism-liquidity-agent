import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { PublicProviderBreaker } from "../engine/public-data-client.js";

const FAILURE_THRESHOLD = 2;
const COOLDOWN_MS = 1_000;
const HALF_OPEN_LEASE_MS = 1_500;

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
  readonly startedAt: number;
  settled: boolean;
  abandoned: boolean;
  superseded: boolean;
  inHalfOpen: boolean;
}

interface BreakerApp {
  readonly breaker: PublicProviderBreaker;
  now: number;
  nextGateId: number;
  sawOpenBlock: boolean;
  halfOpen: boolean;
  trials: Trial[];
  // Mirror oracle: independently recomputes breaker admission (cooldown +
  // half-open lease) so liveness — a probe allowed after cooldown, and
  // again after an abandoned trial's lease expires — is checked, not just
  // the at-most-one-trial safety invariant.
  modelFailures: number;
  modelOpenUntil: number;
  modelTrialInFlight: boolean;
  modelTrialStartedAt: number;
  violations: string[];
}

interface Snap {
  readonly now: number;
  readonly sawOpenBlock: boolean;
  readonly halfOpen: boolean;
  readonly violations: readonly string[];
  readonly liveTrials: readonly {
    readonly id: number;
    readonly inHalfOpen: boolean;
    readonly startedAt: number;
    readonly abandoned: boolean;
    readonly superseded: boolean;
  }[];
}

function modelCanTry(app: BreakerApp, nowMs: number): boolean {
  if (app.modelOpenUntil === 0) return true;
  if (nowMs < app.modelOpenUntil) return false;
  if (app.modelTrialInFlight && nowMs - app.modelTrialStartedAt < HALF_OPEN_LEASE_MS) {
    return false;
  }
  app.modelTrialInFlight = true;
  app.modelTrialStartedAt = nowMs;
  return true;
}

function modelRecordSuccess(app: BreakerApp): void {
  app.modelFailures = 0;
  app.modelOpenUntil = 0;
  app.modelTrialInFlight = false;
  app.modelTrialStartedAt = 0;
}

function modelRecordFailure(app: BreakerApp, nowMs: number): void {
  app.modelFailures += 1;
  if (app.modelOpenUntil !== 0 || app.modelFailures >= FAILURE_THRESHOLD) {
    app.modelOpenUntil = nowMs + COOLDOWN_MS;
  }
  app.modelTrialInFlight = false;
  app.modelTrialStartedAt = 0;
}

function endHalfOpen(app: BreakerApp): void {
  app.halfOpen = false;
}

/**
 * An outcome recording clears the breaker's single trial flag, so every
 * still-unsettled trial claimed before it loses its claim even though the
 * caller may settle it later (a late outcome then acts on the new state).
 */
function supersedeLiveTrials(app: BreakerApp): void {
  for (const trial of app.trials) {
    if (!trial.settled) trial.superseded = true;
  }
}

function failBreaker(app: BreakerApp): Reply {
  app.breaker.recordFailure(app.now);
  modelRecordFailure(app, app.now);
  supersedeLiveTrials(app);
  endHalfOpen(app);
  app.sawOpenBlock = !app.breaker.canTry(app.now);
  modelCanTry(app, app.now);
  return { op: "fail" };
}

function succeedBreaker(app: BreakerApp): Reply {
  app.breaker.recordSuccess();
  modelRecordSuccess(app);
  supersedeLiveTrials(app);
  app.halfOpen = false;
  app.sawOpenBlock = false;
  return { op: "succeed" };
}

function advanceClock(app: BreakerApp, byMs: number): Reply {
  app.now += byMs;
  return { op: "advance", now: app.now };
}

function startRequest(app: BreakerApp, slot: "a" | "b"): Reply {
  const expected = modelCanTry(app, app.now);
  const allowed = app.breaker.canTry(app.now);
  if (allowed !== expected) {
    app.violations.push(
      `request at ${app.now}: breaker allowed=${allowed}, oracle expected=${expected}`,
    );
  }
  if (!allowed) {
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
    startedAt: app.now,
    settled: false,
    abandoned: false,
    superseded: false,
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
    modelRecordSuccess(app);
    app.sawOpenBlock = false;
  } else {
    app.breaker.recordFailure(app.now);
    modelRecordFailure(app, app.now);
    app.sawOpenBlock = !app.breaker.canTry(app.now);
    modelCanTry(app, app.now);
  }
  supersedeLiveTrials(app);
  trial.settled = true;
  endHalfOpen(app);
  return { op: "settle", gateId: trial.id, ok };
}

function abandonRequest(app: BreakerApp, gateId: number): Reply {
  const trial = app.trials.find((candidate) => candidate.id === gateId);
  if (trial === undefined) throw new Error(`unknown trial ${gateId}`);
  // The caller gives up without recording an outcome; the breaker only
  // recovers when the trial lease expires (modelled by modelCanTry).
  trial.abandoned = true;
  return { op: "abandon", gateId: trial.id };
}

const breakerHost = host<BreakerApp, Act, Reply, Snap>({
  open: () => ({
    breaker: new PublicProviderBreaker(FAILURE_THRESHOLD, COOLDOWN_MS, HALF_OPEN_LEASE_MS),
    now: 0,
    nextGateId: 1,
    sawOpenBlock: false,
    halfOpen: false,
    trials: [],
    modelFailures: 0,
    modelOpenUntil: 0,
    modelTrialInFlight: false,
    modelTrialStartedAt: 0,
    violations: [],
  }),
  act: (app, action) => {
    if (action.op === "fail") return failBreaker(app);
    if (action.op === "succeed") return succeedBreaker(app);
    if (action.op === "advance") return advanceClock(app, action.byMs);
    if (action.op === "request") return startRequest(app, action.slot);
    if (action.op === "abandon") return abandonRequest(app, action.gateId);
    return settleRequest(app, action.gateId, action.ok);
  },
  observe: (app) => ({
    now: app.now,
    sawOpenBlock: app.sawOpenBlock,
    halfOpen: app.halfOpen,
    violations: [...app.violations],
    liveTrials: app.trials
      .filter((trial) => !trial.settled)
      .map((trial) => ({
        id: trial.id,
        inHalfOpen: trial.inHalfOpen,
        startedAt: trial.startedAt,
        abandoned: trial.abandoned,
        superseded: trial.superseded,
      })),
  }),
});

export default test<Act, undefined, { breaker: typeof breakerHost }>({
  id: "public-provider-breaker-half-open",
  description:
    "after cooldown only one half-open trial may be in flight; an abandoned trial's lease expires so probes stay live",
  maxSteps: 16,
  concurrency: 2,
  hosts: { breaker: breakerHost },
  choices(w): Choice<Act>[] {
    const actions: Choice<Act>[] = [
      choice<Act>({ op: "fail" }, 2),
      choice<Act>({ op: "succeed" }, 1),
      choice<Act>({ op: "advance", byMs: 600 }, 2),
      choice<Act>({ op: "advance", byMs: 1_200 }, 1),
      choice<Act>({ op: "request", slot: "a" }, 3),
      choice<Act>({ op: "request", slot: "b" }, 3),
    ];
    for (const trial of w.snapshots.breaker.liveTrials) {
      actions.push(
        choice<Act>({ op: "settle", gateId: trial.id, ok: true }, 2),
        choice<Act>({ op: "settle", gateId: trial.id, ok: false }, 2),
      );
      if (!trial.abandoned) {
        actions.push(choice<Act>({ op: "abandon", gateId: trial.id }, 2));
      }
    }
    return actions;
  },
  act(w, action) {
    w.hosts.breaker.send(action);
  },
  check(w) {
    const { now, halfOpen, liveTrials, violations } = w.snapshots.breaker;
    assert(
      violations.length === 0,
      "breaker-oracle-match",
      `breaker admission diverged from oracle (cooldown/lease liveness): ${violations.join("; ")}`,
    );
    if (!halfOpen) return;
    // A trial blocks new probes only until its lease expires; an abandoned
    // (or merely slow) trial past the lease no longer counts.
    const halfOpenTrials = liveTrials.filter(
      (trial) =>
        trial.inHalfOpen && !trial.superseded && now - trial.startedAt < HALF_OPEN_LEASE_MS,
    );
    assert(
      halfOpenTrials.length <= 1,
      "one-half-open-trial",
      `half-open allowed ${halfOpenTrials.length} concurrent trials: ${JSON.stringify(halfOpenTrials.map((trial) => trial.id))}`,
    );
  },
});
