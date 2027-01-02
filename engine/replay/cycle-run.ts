// oxlint-disable anti-slop/no-runtime-typeof -- every value inspected here comes
// from the fixture's own `Captured` union (or from a log payload the loop wrote),
// so these checks narrow a documented union rather than guessing a representation.
/**
 * One cycle of the production scan loop, driven through the replay layer.
 *
 * This is the only place that knows how to start and stop a cycle: it boots the
 * real `program` effect against a substituted service graph, waits for the
 * cycle-complete signal, interrupts the loop, and reads back the decisions the
 * cycle wrote. Capture and replay both go through it, which is what makes a
 * captured trace and a replayed trace comparable — they are produced by the
 * same code under the same frozen clock.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { AppConfig } from "../config-service.js";
import { program } from "../cycle/program-runtime.js";
import { parseBigIntSafe } from "../bigint-json.js";
import { createLogger } from "../logger.js";
import { subscribeCycleComplete } from "../cycle/cycle-signal.js";
import { installFrozenClock } from "./clock.js";
import {
  encodeCaptured,
  type Captured,
  type CycleTrace,
  type CycleTraceDecision,
  type CycleTraceSummary,
  type NetworkRecording,
} from "./cycle-fixture.js";
import { buildReplayLayer, type BoundaryServices } from "./layer.js";
import type { BoundaryMiss } from "./boundary.js";
import { installNetworkSeam, type NetworkMiss } from "./network.js";

const log = createLogger("replay-cycle");

export interface CycleRunArgs {
  readonly config: AppConfig;
  /** SQLite file the cycle reads and writes (seeded for a replay). */
  readonly dbPath: string;
  readonly boundary: BoundaryServices;
  readonly frozenAtMs: number;
  /** Wall-clock budget for the cycle; replay must never hang a CI run. */
  readonly timeoutMs?: number;
  /** Collector for boundary calls the recording could not answer. */
  readonly misses?: BoundaryMiss[];
  /** Fetch seam policy: record pass-through HTTP, or answer it from the fixture. */
  readonly network?: {
    readonly mode: "record" | "replay";
    readonly recording: NetworkRecording;
    readonly misses?: NetworkMiss[];
    /** Chain-RPC URLs whose traffic the recording leaves out (the adapter boundary covers them). */
    readonly skipUrl?: (url: string) => boolean;
  };
}

export interface CycleRunResult {
  readonly trace: CycleTrace;
  /** False when the loop never reported a completed cycle (timeout or failure). */
  readonly completed: boolean;
  /** The program fiber's exit text when it ended before a completed cycle. */
  readonly programFailure: string | null;
  readonly misses: ReadonlyArray<BoundaryMiss>;
  readonly networkMisses: ReadonlyArray<NetworkMiss>;
  /** Decisions the cycle wrote, including their generated ids (unnormalized). */
  readonly auditRows: ReadonlyArray<Captured>;
}

interface AuditRow {
  readonly action: string | null;
  readonly pool_address: string | null;
  readonly confidence: number | null;
  readonly reasoning: string | null;
  readonly executed: number | null;
  readonly error: string | null;
  readonly metrics_json: string | null;
  readonly risk_result_json: string | null;
  readonly rule_ids_json: string | null;
}

function maxAuditRowid(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query("SELECT COALESCE(MAX(rowid), 0) AS maxRowid FROM audit").get();
    // SAFETY: the SELECT above aliases exactly one numeric column, and SQLite
    // returns one row object whose `maxRowid` is the aggregate it computed.
    const maxRowid = (row as { maxRowid?: number } | null)?.maxRowid;
    return typeof maxRowid === "number" ? maxRowid : 0;
  } catch {
    return 0;
  } finally {
    db.close();
  }
}

interface AuditRead {
  readonly decisions: CycleTraceDecision[];
  readonly rows: ReadonlyArray<Captured>;
}

/**
 * Read the cycle's audit rows once, converting each streamed row into both its
 * trace decision and its encoded capture form. Iterating instead of `.all()`
 * keeps the raw driver result out of the heap during a replay cycle.
 */
function readAuditRowsSince(dbPath: string, sinceRowid: number): AuditRead {
  const decisions: CycleTraceDecision[] = [];
  const rows: Captured[] = [];
  if (!existsSync(dbPath)) return { decisions, rows };
  const db = new Database(dbPath, { readonly: true });
  try {
    const statement = db.query(
      `SELECT action, pool_address, confidence, reasoning, executed, error,
              metrics_json, risk_result_json, rule_ids_json
         FROM audit WHERE rowid > ? ORDER BY rowid ASC`,
    );
    for (const raw of statement.iterate(sinceRowid)) {
      // SAFETY: the SELECT lists exactly the columns AuditRow declares, so
      // every returned row already has that contract.
      const row = raw as AuditRow;
      decisions.push(toDecision(row));
      rows.push(encodeCaptured(row));
    }
    return { decisions, rows };
  } finally {
    db.close();
  }
}

function parseJsonOrNull(text: string | null): Captured {
  if (text === null || text === "") return null;
  try {
    return encodeCaptured(parseBigIntSafe(text));
  } catch {
    return null;
  }
}

function readField(document: Captured, key: string): Captured {
  if (document === null || typeof document !== "object" || Array.isArray(document)) return null;
  return document[key] ?? null;
}

function readString(document: Captured, key: string): string | null {
  const value = readField(document, key);
  return typeof value === "string" ? value : null;
}

function readBoolean(document: Captured, key: string): boolean | null {
  const value = readField(document, key);
  return typeof value === "boolean" ? value : null;
}

function parseStringArray(text: string | null): string[] {
  const parsed = parseJsonOrNull(text);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === "string");
}

function toDecision(row: AuditRow): CycleTraceDecision {
  const risk = parseJsonOrNull(row.risk_result_json);
  return {
    poolAddress: row.pool_address,
    action: row.action ?? "unknown",
    confidence: row.confidence,
    reasoning: row.reasoning ?? "",
    executed: row.executed === 1,
    error: row.error,
    riskApproved: readBoolean(risk, "approved"),
    riskReason: readString(risk, "reason"),
    ruleIds: parseStringArray(row.rule_ids_json),
    metrics: parseJsonOrNull(row.metrics_json),
  };
}

/** Signals the program installs handlers for during start-up. */
const SHUTDOWN_SIGNALS: ReadonlyArray<NodeJS.Signals> = ["SIGINT", "SIGTERM"];

function snapshotSignalListeners(): Map<NodeJS.Signals, Set<unknown>> {
  const snapshot = new Map<NodeJS.Signals, Set<unknown>>();
  for (const signal of SHUTDOWN_SIGNALS) {
    snapshot.set(signal, new Set<unknown>(process.listeners(signal)));
  }
  return snapshot;
}

/**
 * Drop the signal handlers the program installed during this run. They are
 * registered before the initial cycle and only removed when its scheduler
 * unwinds, so an interrupted capture would otherwise leave them on the host
 * process — and a suite (or a daemon) running many cycles would accumulate them.
 */
function removeAddedSignalListeners(snapshot: Map<NodeJS.Signals, Set<unknown>>): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    const before = snapshot.get(signal) ?? new Set<unknown>();
    for (const listener of process.listeners(signal)) {
      if (before.has(listener)) continue;
      // SAFETY: `listener` was returned by `process.listeners(signal)` for this
      // exact signal name, which is the type `process.off` requires.
      process.off(signal, listener as NodeJS.SignalsListener);
    }
  }
}

/**
 * Run exactly one scan cycle. Returns the trace the cycle produced: its
 * decision rows in write order plus the loop's own scanned/decided counters.
 */
// oxlint-disable-next-line complexity -- one imperative driver: start, latch the completion event, interrupt, read back.
export async function runOneCycle(args: CycleRunArgs): Promise<CycleRunResult> {
  const timeoutMs = args.timeoutMs ?? 120_000;
  const beforeRowid = maxAuditRowid(args.dbPath);
  const layer = buildReplayLayer({
    config: args.config,
    dbPath: args.dbPath,
    boundary: args.boundary,
  });

  const clock = installFrozenClock(args.frozenAtMs);
  const signalSnapshot = snapshotSignalListeners();
  // One collector for both the seam and the result: a caller-supplied array has
  // to be the array the run reports, or a replay could miss HTTP silently.
  const networkMisses: NetworkMiss[] = args.network?.misses ?? [];
  const networkPolicy = {
    mode: args.network?.mode ?? "replay",
    recording: args.network?.recording ?? {},
    // The collector must be the one this run returns: a replay that asks for
    // HTTP the fixture does not hold has to fail the comparison, not report MATCH.
    misses: networkMisses,
  };
  const networkSeam = installNetworkSeam(
    args.network?.skipUrl === undefined
      ? networkPolicy
      : { ...networkPolicy, skipUrl: args.network.skipUrl },
  );
  let summary: CycleTraceSummary = { scanned: 0, decided: 0, executed: 0, failed: 0 };
  let completed = false;

  // Completion is the flag the cycle-complete subscription sets (the engine
  // reports the edge directly), and the wait polls that flag on the Effect
  // clock: the emitter is a foreign continuation, so polling keeps the wait
  // correct on any scheduler instead of resuming the runtime from inside it.
  const pollCompletion = (): Effect.Effect<void> =>
    completed
      ? Effect.void
      : Effect.flatMap(Effect.sleep(20), () => Effect.suspend(pollCompletion));
  let programFailure: string | null = null;
  const driver = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(program);
    yield* Effect.raceFirst(
      // A loop that exits before signalling a completed cycle has failed (or
      // been interrupted): stop waiting instead of burning the whole budget.
      Fiber.await(fiber).pipe(
        Effect.tap((exit) =>
          Effect.sync(() => {
            programFailure = exit._tag === "Failure" ? Cause.pretty(exit.cause) : "program exited";
          }),
        ),
      ),
      Effect.raceFirst(Effect.suspend(pollCompletion), Effect.sleep(timeoutMs)),
    );
    yield* Fiber.interrupt(fiber);
  });

  // The cycle reports its own completion to in-process observers, so the
  // harness takes the edge directly instead of inferring it from a log line.
  const unsubscribe = subscribeCycleComplete((cycle) => {
    summary = {
      scanned: cycle.scanned,
      decided: cycle.decided,
      executed: cycle.executed,
      failed: cycle.failed,
    };
    completed = true;
  });
  try {
    await Effect.runPromise(
      Effect.provide(driver, layer).pipe(Effect.catchCause(() => Effect.void)),
    );
  } finally {
    unsubscribe();
    networkSeam.restore();
    clock.restore();
    removeAddedSignalListeners(signalSnapshot);
  }

  const audit = readAuditRowsSince(args.dbPath, beforeRowid);
  const trace: CycleTrace = {
    summary,
    decisions: audit.decisions,
  };
  if (!completed) {
    log.error("replayed cycle did not complete", {
      programFailure,
      timeoutMs,
      auditRows: audit.rows.length,
    });
  }
  return {
    trace,
    completed,
    programFailure,
    misses: args.misses ?? [],
    networkMisses,
    auditRows: audit.rows,
  };
}
