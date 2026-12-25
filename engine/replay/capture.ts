/**
 * Capture: run one cycle with recording boundaries and write the fixture.
 *
 * The capture is deliberately paper-only. A live cycle would send transactions,
 * and a fixture whose "input surface" included real fills could not be replayed
 * without re-executing them; paper cycles write only to SQLite, which the seed
 * reproduces exactly.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AppConfig } from "../config-service.js";
import { recordingBoundary, type BoundarySink } from "./boundary.js";
import {
  CYCLE_FIXTURE_FORMAT,
  CYCLE_FIXTURE_VERSION,
  findCredentialText,
  redactConfig,
  serializeFixture,
  type CycleFixture,
  type NetworkRecording,
} from "./cycle-fixture.js";
import { runOneCycle } from "./cycle-run.js";
import { rpcUrlFilter } from "./network.js";
import { rpcHosts, withTimeout } from "./replay.js";
import { BOUNDARY_SERVICE_NAMES, type BoundaryServices } from "./layer.js";
import { dumpSeed } from "./seed.js";

export interface CaptureArgs {
  readonly config: AppConfig;
  /** Database the cycle should start from (copied; never written to). */
  readonly sourceDbPath: string;
  /** Directory that holds the throwaway cycle database. */
  readonly workDir: string;
  /** Live (or synthetic) boundary services the cycle will call. */
  readonly boundary: BoundaryServices;
  readonly prismVersion: string;
  /** Override the frozen instant (defaults to capture time). */
  readonly frozenAtMs?: number;
  readonly timeoutMs?: number;
}

export interface CaptureResult {
  readonly fixture: CycleFixture;
  readonly text: string;
  readonly decisions: number;
}

function recordedBoundary(boundary: BoundaryServices, sink: BoundarySink): BoundaryServices {
  return {
    adapter: recordingBoundary(BOUNDARY_SERVICE_NAMES.adapter, boundary.adapter, sink),
    datapi: recordingBoundary(BOUNDARY_SERVICE_NAMES.datapi, boundary.datapi, sink),
    gecko: recordingBoundary(BOUNDARY_SERVICE_NAMES.gecko, boundary.gecko, sink),
    dexscreener: recordingBoundary(BOUNDARY_SERVICE_NAMES.dexscreener, boundary.dexscreener, sink),
    raydium: recordingBoundary(BOUNDARY_SERVICE_NAMES.raydium, boundary.raydium, sink),
    orca: recordingBoundary(BOUNDARY_SERVICE_NAMES.orca, boundary.orca, sink),
    dlmmPro: recordingBoundary(BOUNDARY_SERVICE_NAMES.dlmmPro, boundary.dlmmPro, sink),
    revenueConfig: recordingBoundary(
      BOUNDARY_SERVICE_NAMES.revenueConfig,
      boundary.revenueConfig,
      sink,
    ),
    alert: recordingBoundary(BOUNDARY_SERVICE_NAMES.alert, boundary.alert, sink),
    copySignals: recordingBoundary(BOUNDARY_SERVICE_NAMES.copySignals, boundary.copySignals, sink),
    blacklist: recordingBoundary(BOUNDARY_SERVICE_NAMES.blacklist, boundary.blacklist, sink),
  };
}

/**
 * Adapter methods that move money. A paper capture must never reach them: the
 * `paperModeExitLive` hybrid routes qualifying EXITs through the live executor,
 * and recording such a call would happily close a real position.
 */
const EXECUTION_METHODS: ReadonlyArray<string> = [
  "enterPosition",
  "exitPosition",
  "rebalancePosition",
  "claimFees",
  "claimRewards",
  "swapUSDCForToken",
  "swapUSDCForSOL",
];

/** Sidecar files SQLite may keep next to a database path. */
const SQLITE_SIDECARS: ReadonlyArray<string> = ["", "-wal", "-shm", "-journal"];

/**
 * The path a candidate file will really occupy, resolving symlinks on whatever
 * part of it already exists. A capture must compare real paths, not the strings
 * an operator typed: `--db ./profile.db --work .` looks distinct on paper and
 * deletes the profile on disk.
 */
function realishPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    // The target does not exist yet: resolve its directory, keep its name.
  }
  try {
    return join(realpathSync(dirname(absolute)), basename(absolute));
  } catch {
    return absolute;
  }
}

/**
 * Refuse an output path that would overwrite the source database or one of its
 * SQLite sidecars. Capture is read-only against the profile it records, so a
 * collision is an operator error to report before anything is deleted or
 * written — never a path to silently accept.
 */
export function assertNoSourceCollision(
  sourceDbPath: string,
  candidatePath: string,
  what: string,
): void {
  const sourcePaths = SQLITE_SIDECARS.map((suffix) => realishPath(`${sourceDbPath}${suffix}`));
  const candidatePaths = SQLITE_SIDECARS.map((suffix) => realishPath(`${candidatePath}${suffix}`));
  if (candidatePaths.some((path) => sourcePaths.includes(path))) {
    throw new Error(
      `capture refuses ${what} ${candidatePath}: it aliases the source database ${sourceDbPath} (or one of its -wal/-shm/-journal sidecars), and a capture never overwrites the profile it records`,
    );
  }
}

/**
 * Copy the source database into the scratch file with SQLite's own backup, so
 * committed rows still sitting in the WAL journal are included and the copy is
 * a consistent point-in-time snapshot.
 */
function snapshotDatabase(sourcePath: string, targetPath: string): void {
  const source = new Database(sourcePath, { readonly: true });
  try {
    source.query("VACUUM INTO ?").run(targetPath);
  } finally {
    source.close();
  }
}

/** Capture one cycle into a fixture (and its serialized text). */
export async function captureCycle(args: CaptureArgs): Promise<CaptureResult> {
  if (args.config.paperTrading !== true) {
    throw new Error(
      "capture-cycle only records paper cycles: a live cycle's fills cannot be replayed offline",
    );
  }
  if (args.config.paperModeExitLive === true) {
    throw new Error(
      "capture-cycle refuses a paper profile with live exit routing (PAPER_MODE_EXIT_LIVE): its EXITs would close real positions and cannot be replayed offline",
    );
  }
  const cycleDbPath = join(args.workDir, "capture.db");
  // Before anything is deleted: the scratch database must not be the profile.
  assertNoSourceCollision(args.sourceDbPath, cycleDbPath, "scratch database");
  if (!existsSync(args.workDir)) mkdirSync(args.workDir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${cycleDbPath}${suffix}`, { force: true });
  if (existsSync(args.sourceDbPath)) snapshotDatabase(args.sourceDbPath, cycleDbPath);

  const seed = dumpSeed(cycleDbPath);
  const sink: BoundarySink = { recording: {}, forbidden: EXECUTION_METHODS };
  const network: NetworkRecording = {};
  const frozenAtMs = args.frozenAtMs ?? Date.now();

  const run = await runOneCycle(
    withTimeout(
      {
        config: args.config,
        dbPath: cycleDbPath,
        boundary: recordedBoundary(args.boundary, sink),
        frozenAtMs,
        misses: [],
        network: {
          mode: "record",
          recording: network,
          skipUrl: rpcUrlFilter(rpcHosts(args.config)),
        },
      },
      args.timeoutMs,
    ),
  );

  if (!run.completed) {
    throw new Error(
      `capture incomplete: the cycle never reported completion (timeout or startup failure) — refusing to write a fixture that describes a partial cycle${run.programFailure === null ? "" : `\nprogram exit: ${run.programFailure}`}`,
    );
  }

  const { config, redactions } = redactConfig(args.config);
  const fixture: CycleFixture = {
    format: CYCLE_FIXTURE_FORMAT,
    version: CYCLE_FIXTURE_VERSION,
    prismVersion: args.prismVersion,
    frozenAtMs,
    redactions,
    config,
    seed,
    boundary: sink.recording,
    network,
    expect: run.trace,
  };

  const secrets = findCredentialText(fixture);
  if (secrets.length > 0) {
    throw new Error(
      `Refusing to write a fixture that still contains credential-shaped text: ${secrets.join(", ")}`,
    );
  }

  return {
    fixture,
    text: serializeFixture(fixture, "pretty"),
    decisions: run.trace.decisions.length,
  };
}
