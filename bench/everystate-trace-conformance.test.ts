/**
 * Runtime trace conformance: record a real JSONL execution trace from the TS
 * `StalePositionReadTracker` and check that every observed step is a
 * behaviour of `native/tla/StaleRead.tla` via the native `everystate conform`
 * command (zero Java).
 *
 * Artifact: bench/tmp-e2e/everystate-stale-read-trace.jsonl (deterministic,
 * re-runnable). The negative assertion mutates one observation and proves the
 * conformance check can fail (exit 20).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { StalePositionReadTracker } from "../engine/stale-position-read.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EVERYSATE = path.join(ROOT, "node_modules/.bin/everystate");
const SPEC = path.join(ROOT, "native/tla/StaleRead.tla");
const CFG = path.join(ROOT, "native/tla/StaleReadFixed.cfg");
const ARTIFACT_DIR = path.join(ROOT, "bench/tmp-e2e");
const TRACE_PATH = path.join(ARTIFACT_DIR, "everystate-stale-read-trace.jsonl");

interface TraceObservation {
  readonly action?: string;
  readonly state: Readonly<Record<string, number | boolean>>;
}

interface RecordedState {
  clock: number;
  anchored: boolean;
  anchor: number;
  since: number;
  stale: boolean;
  forced: boolean;
  warned: boolean;
  failures: number;
  everSucceeded: boolean;
  firstFailAt: number;
  markExitWhileStale: number;
  addWhileStale: number;
  markKnown: boolean;
  peak: number;
  peakRaisedOnUnknown: number;
  accruedFees: number;
  accrualWhileUnknown: number;
  launchTpExited: boolean;
  tpWhileUnknown: number;
  launchDrawdownExited: boolean;
  drawdownWhileUnknown: number;
  timeboxExitAttempted: boolean;
  timeboxBlockedWhileStale: number;
  exitAttempted: boolean;
  forcedBlocked: number;
}

const NONE = 6; // MaxClock + 1 in StaleReadFixed.cfg

function buildStaleReadTrace(): TraceObservation[] {
  const tracker = new StalePositionReadTracker();
  const thresholds = { staleMs: 2, staleExitMs: 3 };
  const positionId = "paper-trace-position";

  const state: RecordedState = {
    clock: 0,
    anchored: false,
    anchor: 0,
    since: 0,
    stale: false,
    forced: false,
    warned: false,
    failures: 0,
    everSucceeded: false,
    firstFailAt: NONE,
    markExitWhileStale: 0,
    addWhileStale: 0,
    markKnown: false,
    peak: 0,
    peakRaisedOnUnknown: 0,
    accruedFees: 0,
    accrualWhileUnknown: 0,
    launchTpExited: false,
    tpWhileUnknown: 0,
    launchDrawdownExited: false,
    drawdownWhileUnknown: 0,
    timeboxExitAttempted: false,
    timeboxBlockedWhileStale: 0,
    exitAttempted: false,
    forcedBlocked: 0,
  };
  const trace: TraceObservation[] = [{ state: { ...state } }];

  const recordFailure = (): void => {
    const status = tracker.recordFailure(positionId, state.clock, thresholds);
    if (!state.anchored) {
      state.anchored = true;
      state.anchor = state.clock;
    }
    state.since = status.sinceLastSuccessMs;
    state.stale = status.stale;
    state.forced = status.forcedExit;
    state.warned = state.warned || status.episodeStarted;
    state.failures += 1;
    if (state.firstFailAt === NONE) state.firstFailAt = state.clock;
    state.markKnown = false;
  };

  const tick = (): void => {
    state.clock += 1;
    const status = tracker.status(positionId, state.clock, thresholds);
    state.since = status.sinceLastSuccessMs;
    state.stale = status.stale;
    state.forced = status.forcedExit;
  };

  const recordSuccess = (): void => {
    tracker.recordSuccess(positionId, state.clock);
    state.anchored = true;
    state.anchor = state.clock;
    state.since = 0;
    state.stale = false;
    state.forced = false;
    state.warned = false;
    state.everSucceeded = true;
    state.markKnown = true;
  };

  // Fail at clock 0 -> anchors grace at the first observed failure.
  recordFailure();
  trace.push({ action: "Fail", state: { ...state } });
  // Tick to clock 1 (still fresh), Fail again.
  tick();
  trace.push({ action: "Tick", state: { ...state } });
  recordFailure();
  trace.push({ action: "Fail", state: { ...state } });
  // Tick to clock 2 -> stale (since 2 >= staleMs 2), not forced yet.
  tick();
  trace.push({ action: "Tick", state: { ...state } });
  recordFailure();
  trace.push({ action: "Fail", state: { ...state } });
  // Tick to clock 3 -> forced (since 3 >= effective exit 3).
  tick();
  trace.push({ action: "Tick", state: { ...state } });
  // The phase-1 forced EXIT is evaluated in the cycle that observes the
  // forced state, before any later read observation can clear it.
  state.exitAttempted = true;
  trace.push({ action: "ForcedExit", state: { ...state } });
  // A successful read resets the anchor, episode, and warn-once flag.
  recordSuccess();
  trace.push({ action: "Success", state: { ...state } });

  return trace;
}

function runConform(tracePath: string, cfgPath: string = CFG) {
  return spawnSync(EVERYSATE, ["conform", "-trace", tracePath, "-config", cfgPath, SPEC], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
}

describe("everystate trace conformance (real TS stale-read tracker)", () => {
  it("records a real tracker trace that conforms to StaleRead.tla", () => {
    expect(existsSync(EVERYSATE)).toBe(true);
    mkdirSync(ARTIFACT_DIR, { recursive: true });
    const trace = buildStaleReadTrace();
    writeFileSync(TRACE_PATH, trace.map((o) => JSON.stringify(o)).join("\n"));

    const result = runConform(TRACE_PATH);
    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/is violated/);
  });

  it("rejects a non-conforming trace (forced exit while fresh)", () => {
    const trace = buildStaleReadTrace();
    if (trace[2] === undefined) throw new Error("trace index missing");
    // Mutate the observation after Tick to clock 1: claiming a forced exit
    // while fresh (clock 1 < staleMs 2) is not a behaviour of StaleRead.tla.
    const mutated = trace.map((obs, index) =>
      index === 2 ? { ...obs, state: { ...obs.state, forced: true } } : obs,
    );
    const badPath = path.join(ARTIFACT_DIR, "everystate-stale-read-trace-bad.jsonl");
    writeFileSync(badPath, mutated.map((o) => JSON.stringify(o)).join("\n"));
    const result = runConform(badPath);
    expect(result.status).not.toBe(0);
    expect(result.status).toBe(20); // trace does not conform to the spec
  });
});
