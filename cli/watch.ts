import { Command } from "commander";
import { execFile } from "node:child_process";
import type { JsonValue } from "../engine/services.js";

/**
 * `prism watch` — a dependency-free live dashboard for any terminal.
 *
 * OpenCode users get the richer version as a TUI plugin
 * (packages/opencode-prism: `/prism` route + footer pill); every other
 * harness/terminal uses this. Both render the same `prism status --json`
 * payload this command re-fetches on an interval by spawning itself, so
 * the dashboard never needs the engine's in-memory state or a lock.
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
  readonly totalUnrealizedPnlUsd: number;
  readonly totalUnrealizedPnlPct: number;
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
    };
  }
  return {
    poolName: readString(value["poolName"]) || readString(value["poolAddress"]),
    currentValueUsd: readFiniteNumber(value["currentValueUsd"]),
    unrealizedPnlUsd: readFiniteNumber(value["unrealizedPnlUsd"]),
    unrealizedPnlPct: readFiniteNumber(value["unrealizedPnlPct"]),
    age: readString(value["age"]),
    outOfRange: value["outOfRangeSince"] !== null && value["outOfRangeSince"] !== undefined,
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

/** Decode a `prism status --json` payload into the watch domain type. */
export function parseWatchStatus(data: JsonValue): WatchStatus | null {
  if (!isRecord(data)) return null;
  const portfolio = isRecord(data["portfolio"]) ? data["portfolio"] : null;
  const positions = Array.isArray(data["positions"]) ? data["positions"] : [];
  const recentDecisions = Array.isArray(data["recentDecisions"]) ? data["recentDecisions"] : [];
  return {
    running: data["running"] === true,
    dbPath: readString(data["dbPath"]),
    totalUnrealizedPnlUsd: portfolio ? readFiniteNumber(portfolio["totalUnrealizedPnlUsd"]) : 0,
    totalUnrealizedPnlPct: portfolio ? readFiniteNumber(portfolio["totalUnrealizedPnlPct"]) : 0,
    positions: positions.map(parsePosition),
    recentDecisions: recentDecisions.map(parseDecision),
  };
}

/** Extract the status JSON object from child stdout (log lines may precede it). */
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

function signedUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(2)}`;
}

function pct(value: number): string {
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}%`;
}

function positionLines(positions: ReadonlyArray<WatchPosition>, color: boolean): string[] {
  if (positions.length === 0) return ["  No open positions."];
  return positions.map((pos) => {
    const tint = !color ? "" : pos.unrealizedPnlUsd >= 0 ? "\x1b[32m" : "\x1b[31m";
    const reset = color ? "\x1b[0m" : "";
    const oor = pos.outOfRange ? "  OOR" : "";
    return `  ${pos.poolName}  $${pos.currentValueUsd.toFixed(2)}  ${tint}${signedUsd(pos.unrealizedPnlUsd)} (${pct(pos.unrealizedPnlPct)})${reset}  age ${pos.age}${oor}`;
  });
}

function decisionLines(decisions: ReadonlyArray<WatchDecision>): string[] {
  if (decisions.length === 0) return ["  No recent decisions."];
  return decisions.slice(0, 5).map((d) => {
    const short = d.pool.length > 12 ? `${d.pool.slice(0, 6)}…${d.pool.slice(-4)}` : d.pool;
    return `  ${d.action} ${short} — ${Math.round(d.confidence * 100)}% — ${d.executed ? "executed" : "not executed"}`;
  });
}

/**
 * Render one dashboard frame from a parsed status payload. Pure
 * (exported for tests); a null payload degrades to an explicit error
 * line instead of throwing.
 */
export function formatWatchDashboard(
  status: WatchStatus | null,
  opts: { readonly color: boolean; readonly intervalSec: number; readonly now: Date },
): string {
  const header = `Prism watch — ${opts.now.toISOString()} (refresh ${opts.intervalSec}s · Ctrl-C exits)`;
  if (status === null) {
    return [header, "", "Status payload unavailable (engine DB unreadable?). Retrying…"].join("\n");
  }
  const tint = opts.color ? "\x1b[32m" : "";
  const red = opts.color ? "\x1b[31m" : "";
  const reset = opts.color ? "\x1b[0m" : "";
  const pnlText = `${status.totalUnrealizedPnlUsd >= 0 ? tint : red}${signedUsd(status.totalUnrealizedPnlUsd)} (${pct(status.totalUnrealizedPnlPct)})${reset}`;
  return [
    header,
    `Engine: ${status.running ? "running" : "stopped"} · DB: ${status.dbPath}`,
    `Unrealized: ${pnlText} · Open positions: ${status.positions.length}`,
    "",
    "Positions:",
    ...positionLines(status.positions, opts.color),
    "",
    "Recent decisions:",
    ...decisionLines(status.recentDecisions),
  ].join("\n");
}

export function fetchWatchStatus(): Promise<WatchStatus | null> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [process.argv[1] ?? "", "status", "--json"],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        const json = extractStatusJson(stdout);
        resolve(json !== null ? parseWatchStatus(json) : null);
      },
    );
  });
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
    const color = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
    process.on("SIGINT", () => process.exit(0));
    for (;;) {
      const status = await fetchWatchStatus();
      const frame = formatWatchDashboard(status, { color, intervalSec, now: new Date() });
      process.stdout.write(`\x1b[2J\x1b[H${frame}\n`);
      await new Promise((resolve) => setTimeout(resolve, intervalSec * 1000));
    }
  });
