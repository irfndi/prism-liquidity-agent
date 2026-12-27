import { Command } from "commander";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { ConfigService } from "../engine/config-service.js";
import { DbService, type JsonValue } from "../engine/services.js";
import { requireBloodFrame } from "../engine/blood-binary.js";
import { buildCliDbConfigLayer, resolveCliDbPath } from "./runtime.js";
import { buildStatusPayload } from "./status-payload.js";

/**
 * `prism watch` — a dependency-free live dashboard for any terminal.
 *
 * OpenCode users get the richer version as a TUI plugin
 * (packages/opencode-prism: `/prism` route + footer pill); every other
 * harness/terminal uses this. Both render the same `prism status --json`
 * payload (DB-only `--offline` read model) that this command reads in-process
 * through the shared status read model on an interval, so the dashboard never
 * needs the engine's in-memory state or a lock — and never spawns a child
 * CLI process per refresh.
 */

interface UnknownRecord {
  readonly [key: string]: JsonValue;
}

export interface WatchPosition {
  readonly poolName: string;
  readonly currentValueUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly age: string;
  readonly outOfRange: boolean;
  readonly pendingClose: boolean;
}

export interface WatchDecision {
  readonly action: string;
  readonly pool: string;
  readonly confidence: number;
  readonly executed: boolean;
}

/** Named domain view of the `prism status --json` payload (parsed once at the boundary). */
export interface WatchStatus {
  readonly running: boolean;
  readonly dbPath: string;
  readonly instanceId: string;
  readonly paperTrading: boolean;
  readonly totalUnrealizedPnlUsd: number;
  readonly totalUnrealizedPnlPct: number;
  readonly realizedPnlUsd: number;
  readonly netIfClosedUsd: number;
  readonly safetyPaused: boolean;
  readonly safetyPauseReason: string;
  readonly pendingProposals: number;
  readonly approvedProposals: number;
  readonly pendingSettlements: number;
  readonly lastCycleAt: string | null;
  readonly stale: boolean;
  readonly positions: ReadonlyArray<WatchPosition>;
  readonly recentDecisions: ReadonlyArray<WatchDecision>;
}

function isRecord<T>(value: T): value is UnknownRecord & T {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

function readFiniteNumber<T>(value: T): number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return 0;
  // SAFETY: The preceding runtime branch establishes the asserted primitive type.
  const number = value as number;
  return Number.isFinite(number) ? number : 0;
}

function readString<T>(value: T): string {
  if (Object.prototype.toString.call(value) !== "[object String]") return "";
  // SAFETY: The preceding runtime branch establishes the asserted primitive type.
  return value as string;
}

function parsePosition(value: JsonValue): WatchPosition {
  if (!isRecord(value)) {
    return {
      poolName: "",
      currentValueUsd: 0,
      unrealizedPnlUsd: 0,
      unrealizedPnlPct: 0,
      age: "",
      outOfRange: false,
      pendingClose: false,
    };
  }
  return {
    poolName: readString(value["poolName"]) || readString(value["poolAddress"]),
    currentValueUsd: readFiniteNumber(value["currentValueUsd"]),
    unrealizedPnlUsd: readFiniteNumber(value["unrealizedPnlUsd"]),
    unrealizedPnlPct: readFiniteNumber(value["unrealizedPnlPct"]),
    age: readString(value["age"]),
    outOfRange: value["outOfRangeSince"] !== null && value["outOfRangeSince"] !== undefined,
    pendingClose: value["pendingClose"] === true,
  };
}

function parseDecision(value: JsonValue): WatchDecision {
  if (!isRecord(value)) return { action: "", pool: "", confidence: 0, executed: false };
  return {
    action: readString(value["action"]),
    pool: readString(value["pool"]),
    confidence: readFiniteNumber(value["confidence"]),
    executed: value["executed"] === true,
  };
}

function readNestedRecord(value: UnknownRecord, key: string): UnknownRecord | null {
  const nested = value[key];
  return nested !== undefined && isRecord(nested) ? nested : null;
}

interface SafetyPauseState {
  readonly paused: boolean;
  readonly reason: string;
}

function parseSafetyPauseState(autonomous: UnknownRecord | null): SafetyPauseState {
  if (autonomous === null) return { paused: false, reason: "" };
  const safetyPause = readNestedRecord(autonomous, "safetyPause");
  if (safetyPause === null) return { paused: false, reason: "" };
  return {
    paused: safetyPause["active"] === true,
    reason: readString(safetyPause["reason"]),
  };
}

interface ParsedProposalCounts {
  readonly pending: number;
  readonly approved: number;
}

function parseProposalCounts(proposals: UnknownRecord | null): ParsedProposalCounts {
  if (proposals === null) return { pending: 0, approved: 0 };
  return {
    pending: readFiniteNumber(proposals["pending"]),
    approved: readFiniteNumber(proposals["approved"]),
  };
}

interface ParsedCycleFlags {
  readonly lastCycleAt: string | null;
  readonly stale: boolean;
}

function parseCycleFlags(data: UnknownRecord, lastCycle: UnknownRecord | null): ParsedCycleFlags {
  const lastCycleAt = lastCycle === null ? null : readString(lastCycle["timestamp"]) || null;
  const cycleStale = lastCycle !== null && lastCycle["stale"] === true;
  return { lastCycleAt, stale: data["stale"] === true || cycleStale };
}

/** Decode a `prism status --json` payload into the watch domain type. */
export function parseWatchStatus(data: JsonValue): WatchStatus | null {
  if (!isRecord(data)) return null;
  const portfolio = readNestedRecord(data, "portfolio");
  const proposals = parseProposalCounts(readNestedRecord(data, "proposals"));
  const settlements = readNestedRecord(data, "settlements");
  const safetyPause = parseSafetyPauseState(readNestedRecord(data, "autonomous"));
  const cycle = parseCycleFlags(data, readNestedRecord(data, "lastCycle"));
  const positions = Array.isArray(data["positions"]) ? data["positions"] : [];
  const recentDecisions = Array.isArray(data["recentDecisions"]) ? data["recentDecisions"] : [];
  return {
    running: data["running"] === true,
    dbPath: readString(data["dbPath"]),
    instanceId: readString(data["instanceId"]),
    paperTrading: data["paperTrading"] !== false,
    totalUnrealizedPnlUsd: portfolio ? readFiniteNumber(portfolio["totalUnrealizedPnlUsd"]) : 0,
    totalUnrealizedPnlPct: portfolio ? readFiniteNumber(portfolio["totalUnrealizedPnlPct"]) : 0,
    realizedPnlUsd: readFiniteNumber(data["realizedPnlUsd"]),
    netIfClosedUsd: readFiniteNumber(data["netIfClosedUsd"]),
    safetyPaused: safetyPause.paused,
    safetyPauseReason: safetyPause.reason,
    pendingProposals: proposals.pending,
    approvedProposals: proposals.approved,
    pendingSettlements: settlements ? readFiniteNumber(settlements["pendingCount"]) : 0,
    lastCycleAt: cycle.lastCycleAt,
    stale: cycle.stale,
    positions: positions.map(parsePosition),
    recentDecisions: recentDecisions.map(parseDecision),
  };
}

/** Extract the status JSON object from child stdout (defensive against noise). */
export function extractStatusJson(text: string): JsonValue | null {
  const start = text.indexOf("{\n");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    // SAFETY: JSON.parse output is the JsonValue tree by construction; parseWatchStatus validates the fields before domain use.
    return JSON.parse(text.slice(start, end + 1)) as JsonValue;
  } catch {
    return null;
  }
}

export interface WatchState {
  /** Last good snapshot; never wiped by a transient poll error. */
  readonly status: WatchStatus | null;
  /** Timestamp of the first failure after the last good snapshot (null = fresh). */
  readonly staleSince: number | null;
  /** Timestamp of the most recent failed poll. */
  readonly lastErrorAt: number | null;
}

export const INITIAL_WATCH_STATE: WatchState = {
  status: null,
  staleSince: null,
  lastErrorAt: null,
};

/** Pure state transition: a failed poll keeps the last good snapshot + marks stale. */
export function applyWatchResult(
  previous: WatchState,
  next: WatchStatus | null,
  nowMs: number,
): WatchState {
  if (next !== null) {
    return { status: next, staleSince: null, lastErrorAt: null };
  }
  return {
    status: previous.status,
    staleSince: previous.staleSince ?? (previous.status !== null ? nowMs : null),
    lastErrorAt: nowMs,
  };
}

/**
 * One dashboard frame, rendered in Blood (`native/blood/watch_frame.blood`) from the
 * parsed status payload plus the render options. A null payload degrades to an
 * explicit retry line inside the frame instead of throwing or showing a fabricated
 * stopped/$0 frame. Missing or failing Blood binaries fail with an actionable message.
 */
export function renderWatchDashboard(
  status: WatchStatus | null,
  opts: {
    readonly color: boolean;
    readonly intervalSec: number;
    readonly now: Date;
    readonly stale?: boolean | undefined;
    readonly errorAgeSec?: number | null | undefined;
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism watch",
    "watch",
    JSON.stringify({
      status,
      opts: {
        color: opts.color,
        intervalSec: opts.intervalSec,
        nowMs: opts.now.getTime(),
        stale: opts.stale === true,
        errorAgeSec: opts.errorAgeSec ?? null,
      },
    }),
    "Run `prism status --json --offline` to read the same snapshot without the renderer.",
    env,
  );
}

export interface WatchStatusSource {
  /** Read one offline status frame from the shared read model (null = retry/stale). */
  read(): Promise<WatchStatus | null>;
  /** Release the shared DB handle. */
  close(): Promise<void>;
}

/**
 * In-process status source: builds the Db+Config layer once (kept across
 * refreshes) and reuses the exact `prism status --json --offline` payload
 * builder. Any read/layer failure resolves to null so callers keep the last
 * good frame; the next read recreates the runtime so a missing/unreadable DB
 * can recover once it becomes available.
 */
export function createWatchStatusSource(
  options: { readonly dbPath?: string; readonly decisionLimit?: number } = {},
): WatchStatusSource {
  const dbPath = options.dbPath ?? resolveCliDbPath();
  const decisionLimit = options.decisionLimit ?? 20;
  const makeRuntime = () => ManagedRuntime.make(buildCliDbConfigLayer(dbPath));
  let runtime: ReturnType<typeof makeRuntime> | null = null;
  const dropRuntime = async (): Promise<void> => {
    const current = runtime;
    runtime = null;
    if (current !== null) await current.dispose();
  };
  return {
    async read(): Promise<WatchStatus | null> {
      const current = (runtime ??= makeRuntime());
      try {
        const payload = await current.runPromise(
          Effect.gen(function* () {
            const db = yield* DbService;
            const config = yield* ConfigService;
            return yield* buildStatusPayload({ db, config, dbPath, decisionLimit });
          }),
        );
        // SAFETY: the payload is the plain DB/config read-model object; the JSON round-trip carries the same fields the spawned CLI printed.
        return parseWatchStatus(JSON.parse(JSON.stringify(payload)) as JsonValue);
      } catch {
        if (runtime === current) await dropRuntime().catch(() => undefined);
        else await current.dispose().catch(() => undefined);
        return null;
      }
    },
    async close(): Promise<void> {
      await dropRuntime().catch(() => undefined);
    },
  };
}

export const watchCommand = new Command("watch")
  .description("Live terminal dashboard (status refreshed on an interval)")
  .option("--interval <sec>", "Refresh interval in seconds (min 2, default 10)", "10")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism watch                 # dashboard, refresh every 10s
  $ prism watch --interval 30   # slower refresh

OpenCode users: the packages/opencode-prism TUI plugin renders the same
data inside OpenCode (/prism). Ctrl-C exits.`,
  )
  .action(async (opts: { interval?: string }) => {
    const parsed = Number.parseInt(opts.interval ?? "10", 10);
    const intervalSec = Number.isFinite(parsed) ? Math.max(2, parsed) : 10;
    const isTTY = process.stdout.isTTY === true;
    const color = isTTY && process.env.NO_COLOR === undefined;
    const source = createWatchStatusSource();
    process.on("SIGINT", () => {
      void source.close().finally(() => process.exit(0));
    });
    let state: WatchState = INITIAL_WATCH_STATE;
    let inFlight = false;

    const render = (): void => {
      const now = new Date();
      const stale = state.staleSince !== null;
      const errorAgeSec =
        stale && state.lastErrorAt !== null && state.staleSince !== null
          ? Math.max(0, Math.round((now.getTime() - state.staleSince) / 1000))
          : null;
      let frame: string;
      try {
        frame = renderWatchDashboard(state.status, {
          color,
          intervalSec,
          now,
          stale,
          errorAgeSec,
        });
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        void source.close();
        process.exit(1);
      }
      // ANSI cursor/clear sequences only on a real TTY; pipes get plain frames.
      process.stdout.write(isTTY ? `\x1b[2J\x1b[H${frame}\n` : `${frame}\n`);
    };

    const poll = async (): Promise<void> => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await source.read();
        state = applyWatchResult(state, next, Date.now());
      } finally {
        inFlight = false;
      }
      render();
    };

    await poll();
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000));
      await poll();
    }
  });
