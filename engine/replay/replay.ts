/**
 * Replay: feed a fixture back through the same decision code path.
 *
 * Nothing here re-implements a gate. The seed restores the cycle's starting
 * database, the boundary player answers every external call the recording
 * captured, and `runOneCycle` boots the production `program`. What replay adds
 * is comparison: the replayed trace against the trace the captured cycle
 * produced, decision by decision.
 */
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AppConfig } from "../config-service.js";
import { replayingBoundary, type BoundaryMiss } from "./boundary.js";
import {
  canonicalJson,
  decodeCaptured,
  decodedAs,
  encodeCaptured,
  parseFixture,
  traceDigest,
  traceText,
  type CycleFixture,
  type CycleTrace,
  type CycleTraceDecision,
  type CycleTraceSummary,
} from "./cycle-fixture.js";
import { runOneCycle, type CycleRunArgs } from "./cycle-run.js";
import { rpcUrlFilter } from "./network.js";

/** The configured chain endpoints (plus their hosts) that the seam skips. */
export function rpcHosts(config: AppConfig): ReadonlyArray<string> {
  const configured: ReadonlyArray<string | undefined> = [
    config.solanaRpcUrl,
    config.solanaRpcFallbackUrl,
    config.solanaSendTxRpcUrl,
  ];
  return configured.filter((url): url is string => url !== undefined && url.length > 0);
}

/** Add the optional budget without an empty-object spread. */
export function withTimeout(args: CycleRunArgs, timeoutMs: number | undefined): CycleRunArgs {
  return timeoutMs === undefined ? args : { ...args, timeoutMs };
}

import { BOUNDARY_SERVICE_NAMES, inertAlertApi, type BoundaryServices } from "./layer.js";
import { restoreSeed } from "./seed.js";

export interface ReplayArgs {
  readonly fixture: CycleFixture;
  /** Directory that holds the throwaway replay database. */
  readonly workDir: string;
  readonly timeoutMs?: number;
}

export interface ReplayResult {
  readonly trace: CycleTrace;
  readonly expected: CycleTrace;
  /** False when the replayed loop timed out or failed before a completed cycle. */
  readonly completed: boolean;
  /** The program fiber's exit text when it ended before a completed cycle. */
  readonly programFailure: string | null;
  readonly matches: boolean;
  readonly digest: string;
  readonly expectedDigest: string;
  readonly misses: ReadonlyArray<BoundaryMiss>;
  /** HTTP the cycle asked for that the recording could not answer. */
  readonly networkMisses: ReadonlyArray<{ readonly method: string; readonly url: string }>;
  /** First human-readable divergence, or null when the replay matched. */
  readonly difference: string | null;
  /** Rows the seed restored (0 = the cycle started from an empty database). */
  readonly seededRows: number;
}

function replayBoundaryFromFixture(
  fixture: CycleFixture,
  misses: BoundaryMiss[],
): BoundaryServices {
  const play = <T extends object>(key: keyof BoundaryServices): T =>
    replayingBoundary<T>(BOUNDARY_SERVICE_NAMES[key], fixture.boundary, misses);
  return {
    adapter: play("adapter"),
    datapi: play("datapi"),
    gecko: play("gecko"),
    dexscreener: play("dexscreener"),
    raydium: play("raydium"),
    orca: play("orca"),
    dlmmPro: play("dlmmPro"),
    revenueConfig: play("revenueConfig"),
    // Alerts are delivery, not input: keep the captured surface answered but
    // never require a capture-time alert for a replay-time one.
    alert: { ...inertAlertApi(), ...play("alert") },
    copySignals: play("copySignals"),
    blacklist: play("blacklist"),
  };
}

function describeDecision(decision: CycleTraceDecision): string {
  const pool = decision.poolAddress ?? "<no pool>";
  const risk = decision.riskReason === null ? "n/a" : decision.riskReason;
  return `${decision.action} ${pool} (risk=${risk}, executed=${decision.executed}) ${decision.reasoning}`;
}

/** Stand-in counters for the per-decision comparison. */
const NO_COUNTERS: CycleTraceSummary = { scanned: 0, decided: 0, executed: 0, failed: 0 };

/** First divergence between two traces, as text a person can act on. */
function diffTraces(expected: CycleTrace, actual: CycleTrace): string | null {
  const count = Math.max(expected.decisions.length, actual.decisions.length);
  for (let i = 0; i < count; i++) {
    const want = expected.decisions[i];
    const got = actual.decisions[i];
    if (want === undefined) {
      // SAFETY: count is max(captured, replayed), so got exists exactly when want does not.
      return `decision #${i + 1} is new in the replay: ${describeDecision(got as CycleTraceDecision)}`;
    }
    if (got === undefined) {
      return `decision #${i + 1} is missing from the replay (captured: ${describeDecision(want)})`;
    }
    // Decisions only: the counters are compared once, after the loop, so a
    // counter-only divergence is reported as counters rather than attributed to
    // a decision whose text is identical.
    const wantText = traceText({ summary: NO_COUNTERS, decisions: [want] });
    const gotText = traceText({ summary: NO_COUNTERS, decisions: [got] });
    if (wantText !== gotText) {
      const field = firstDifferingField(want, got);
      return [
        `decision #${i + 1} of ${count} diverged on "${field}"`,
        `  captured: ${describeDecision(want)}`,
        `  replayed: ${describeDecision(got)}`,
      ].join("\n");
    }
  }
  const wantSummary = canonicalJson(encodeCaptured(expected.summary));
  const gotSummary = canonicalJson(encodeCaptured(actual.summary));
  if (wantSummary !== gotSummary) {
    return `cycle counters diverged: captured ${wantSummary}, replayed ${gotSummary}`;
  }
  return null;
}

function firstDifferingField(want: CycleTraceDecision, got: CycleTraceDecision): string {
  // SAFETY: every own enumerable key of a trace decision IS a key of the type.
  const keys = Object.keys(want) as Array<keyof CycleTraceDecision>;
  for (const key of keys) {
    const a = JSON.stringify(want[key]);
    const b = JSON.stringify(got[key]);
    if (a !== b) return String(key);
  }
  return "unknown";
}

/** Restore the fixture's starting state and re-run the cycle. */
export async function replayCycle(args: ReplayArgs): Promise<ReplayResult> {
  if (!mkdirDir(args.workDir)) {
    throw new Error(`could not create replay work directory ${args.workDir}`);
  }
  const dbPath = join(args.workDir, "replay.db");
  // A previous replay in the same directory must not leak positions or cash
  // into this one.
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${dbPath}${suffix}`, { force: true });
  const seededRows = restoreSeed(dbPath, args.fixture.seed);
  const misses: BoundaryMiss[] = [];
  // The fixture records the AppConfig the capture cycle ran under, and the codec
  // round-trips every field it carried — including the ReadonlySet/Map fields
  // the tagged form preserves.
  const config = decodedAs<AppConfig>(decodeCaptured(args.fixture.config));

  const run = await runOneCycle(
    withTimeout(
      {
        config,
        dbPath,
        boundary: replayBoundaryFromFixture(args.fixture, misses),
        frozenAtMs: args.fixture.frozenAtMs,
        misses,
        network: {
          mode: "replay",
          recording: args.fixture.network ?? {},
          skipUrl: rpcUrlFilter(rpcHosts(config)),
        },
      },
      args.timeoutMs,
    ),
  );

  return {
    trace: run.trace,
    expected: args.fixture.expect,
    completed: run.completed,
    matches: diffTraces(args.fixture.expect, run.trace) === null,
    digest: traceDigest(run.trace),
    expectedDigest: traceDigest(args.fixture.expect),
    misses,
    difference: diffTraces(args.fixture.expect, run.trace),
    programFailure: run.programFailure,
    networkMisses: run.networkMisses.map((miss) => ({ method: miss.method, url: miss.url })),
    seededRows,
  };
}

function mkdirDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true });
    return true;
  } catch {
    return false;
  }
}

/** Read a fixture from disk. */
export function loadFixture(path: string): CycleFixture {
  return parseFixture(readFileSync(path, "utf8"));
}
