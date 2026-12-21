import { assert, choice, host, knownBug, test, type Choice } from "@anomaly/tear/mbt";
import { Effect } from "effect";
import { CircuitBreaker, type CircuitBreakerState } from "../engine/adapter-retry.js";

type Outcome = "success" | "retryableFailure" | "nonRetryableFailure";

type Act = { op: "start" } | { op: "settle"; id: number; outcome: Outcome };

type Reply =
  | { op: "start"; admittedState: CircuitBreakerState; id: number | null }
  | { op: "settle"; id: number; outcome: Outcome };

interface Execution {
  readonly id: number;
  readonly admittedState: CircuitBreakerState;
  readonly gate: {
    resolve(value: string): void;
    reject(error: Error): void;
  };
  readonly done: Promise<void>;
  started: boolean;
  settled: boolean;
}

interface App {
  readonly breaker: CircuitBreaker;
  readonly executions: Execution[];
  nextId: number;
}

interface Snap {
  readonly state: CircuitBreakerState;
  readonly executions: readonly {
    readonly id: number;
    readonly admittedState: CircuitBreakerState;
    readonly started: boolean;
    readonly settled: boolean;
    readonly inFlight: boolean;
  }[];
}

class ClassifiedError extends Error {
  readonly retryable: boolean;

  constructor(outcome: Outcome) {
    super(outcome);
    this.retryable = outcome === "retryableFailure";
  }
}

const classifiedError = (outcome: Outcome): Error => new ClassifiedError(outcome);

const breakerHost = host<App, Act, Reply, Snap>({
  open: () => ({
    breaker: new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 0 }),
    executions: [],
    nextId: 1,
  }),
  act: async (app, action) => {
    if (action.op === "start") {
      const id = app.nextId++;
      const admittedState = app.breaker.getState();
      let resolveGate!: (value: string) => void;
      let rejectGate!: (error: Error) => void;
      const gatePromise = new Promise<string>((resolve, reject) => {
        resolveGate = resolve;
        rejectGate = reject;
      });
      let signalStarted!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      let signalDone!: () => void;
      const done = new Promise<void>((resolve) => {
        signalDone = resolve;
      });
      const execution: Execution = {
        id,
        admittedState,
        gate: { resolve: resolveGate, reject: rejectGate },
        done,
        started: false,
        settled: false,
      };
      app.executions.push(execution);
      const effect = Effect.tryPromise({
        try: () => {
          execution.started = true;
          signalStarted();
          return gatePromise;
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const outcome = Effect.runPromise(
        app.breaker.execute(effect, (error) => error instanceof ClassifiedError && error.retryable),
      ).then(
        () => {
          execution.settled = true;
        },
        () => {
          execution.settled = true;
        },
      );
      void outcome.finally(signalDone);
      const first = await Promise.race([
        startedPromise.then(() => "started" as const),
        done.then(() => "rejected" as const),
      ]);
      if (first === "rejected") {
        return { op: "start", admittedState, id: null };
      }
      return { op: "start", admittedState, id };
    }
    const execution = app.executions.find((candidate) => candidate.id === action.id);
    if (execution === undefined) throw new Error(`unknown execution ${action.id}`);
    if (action.outcome === "success") {
      execution.gate.resolve("ok");
    } else {
      execution.gate.reject(classifiedError(action.outcome));
    }
    await execution.done;
    return { op: "settle", id: execution.id, outcome: action.outcome };
  },
  observe: async (app) => ({
    state: app.breaker.getState(),
    executions: app.executions.map((execution) => ({
      id: execution.id,
      admittedState: execution.admittedState,
      started: execution.started,
      settled: execution.settled,
      inFlight: execution.started && !execution.settled,
    })),
  }),
});

export default test<Act, undefined, { breaker: typeof breakerHost }>({
  id: "circuit-breaker-half-open-single-trial",
  maxSteps: 14,
  hosts: { breaker: breakerHost },
  choices(w): Choice<Act>[] {
    const actions: Choice<Act>[] = [choice<Act>({ op: "start" }, 3)];
    for (const execution of w.snapshots.breaker.executions) {
      if (!execution.inFlight) continue;
      actions.push(
        choice<Act>({ op: "settle", id: execution.id, outcome: "nonRetryableFailure" }, 2),
        choice<Act>({ op: "settle", id: execution.id, outcome: "retryableFailure" }, 2),
        choice<Act>({ op: "settle", id: execution.id, outcome: "success" }, 1),
      );
    }
    return actions;
  },
  act(w, action) {
    w.hosts.breaker.send(action);
  },
  check(w) {
    const halfOpenInFlight = w.snapshots.breaker.executions.filter(
      (execution) => execution.admittedState === "HALF_OPEN" && execution.inFlight,
    );
    if (halfOpenInFlight.length > 1) {
      knownBug("half-open-single-trial", { issue: "#738" });
    }
    assert(
      halfOpenInFlight.length <= 1,
      "half-open-single-trial",
      `breaker state ${w.snapshots.breaker.state} has ${halfOpenInFlight.length} half-open trials in flight: ${halfOpenInFlight
        .map((execution) => execution.id)
        .join(",")}`,
    );
  },
});
