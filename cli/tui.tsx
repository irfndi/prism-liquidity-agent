import { execFile } from "node:child_process";
import { createCliRenderer } from "@opentui/core";
import { render, useKeyboard } from "@opentui/solid";
import { createSignal, onCleanup } from "solid-js";
import { extractStatusJson, parseWatchStatus, type WatchStatus } from "./watch.js";

/**
 * `prism tui` — full-screen dashboard on the same TUI stack as OpenCode's
 * own TUI (github.com/anomalyco/opencode → @opentui/core + @opentui/solid
 * + solid-js), instead of a forked or hand-rolled terminal UI. Data comes
 * from the same `prism status --json` payload as `prism watch` (the
 * pipe/CI fallback) and the OpenCode TUI plugin (packages/opencode-prism).
 */

const GREEN = "#7ee787";
const RED = "#f85149";
const DIM = "#8b949e";

function fetchStatus(): Promise<WatchStatus | null> {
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

function signedUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(2)}`;
}

function PositionRow(props: { readonly pos: WatchStatus["positions"][number] }) {
  const pos = props.pos;
  return (
    <text>
      {"  "}
      {pos.poolName} ${pos.currentValueUsd.toFixed(2)}{" "}
      <span style={{ fg: pos.unrealizedPnlUsd >= 0 ? GREEN : RED }}>
        {signedUsd(pos.unrealizedPnlUsd)} ({pos.unrealizedPnlPct.toFixed(1)}%)
      </span>{" "}
      age {pos.age}
      {pos.outOfRange ? " OOR" : ""}
    </text>
  );
}

function DecisionRow(props: { readonly decision: WatchStatus["recentDecisions"][number] }) {
  const d = props.decision;
  const short = d.pool.length > 12 ? `${d.pool.slice(0, 6)}…${d.pool.slice(-4)}` : d.pool;
  return (
    <text>
      {"  "}
      {d.action} {short} — {Math.round(d.confidence * 100)}% —{" "}
      {d.executed ? "executed" : "not executed"}
    </text>
  );
}

function SummaryLine(props: { readonly status: WatchStatus | null }) {
  const status = props.status;
  const pnl = status?.totalUnrealizedPnlUsd ?? 0;
  return (
    <text>
      Unrealized:{" "}
      <span style={{ fg: pnl >= 0 ? GREEN : RED }}>
        {signedUsd(pnl)} ({(status?.totalUnrealizedPnlPct ?? 0).toFixed(1)}%)
      </span>{" "}
      · Open: {status?.positions.length ?? 0}
    </text>
  );
}

function App() {
  const [status, setStatus] = createSignal<WatchStatus | null>(null);
  const [loading, setLoading] = createSignal(true);
  const refresh = () => {
    void fetchStatus().then((next) => {
      setStatus(next);
      setLoading(false);
    });
  };
  refresh();
  const timer = setInterval(refresh, 5_000);
  onCleanup(() => clearInterval(timer));
  useKeyboard((key) => {
    if (key.name === "q" || key.name === "escape") process.exit(0);
    if (key.name === "r") refresh();
  });

  const current = () => status();
  const positions = () => current()?.positions ?? [];
  const decisions = () => (current()?.recentDecisions ?? []).slice(0, 5);
  return (
    <box flexDirection="column" padding={1}>
      <text fg={GREEN}>Prism{loading() ? " — loading…" : ""}</text>
      <text fg={DIM}>
        Engine: {current()?.running === true ? "running" : "stopped"} · DB:{" "}
        {current()?.dbPath ?? "?"}
      </text>
      <SummaryLine status={current()} />
      <text> </text>
      {positions().map((pos) => (
        <PositionRow pos={pos} />
      ))}
      {positions().length === 0 ? <text> No open positions.</text> : null}
      <text> </text>
      <text fg={DIM}>Recent decisions:</text>
      {decisions().map((d) => (
        <DecisionRow decision={d} />
      ))}
      {decisions().length === 0 ? <text> No recent decisions.</text> : null}
      <text> </text>
      <text fg={DIM}>r refresh · q quit</text>
    </box>
  );
}

/** Entry for `prism tui`. Refuses non-TTY stdio (pipes/CI use `prism watch`). */
export async function runTui(): Promise<void> {
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
    console.error(
      "prism tui needs an interactive terminal.\n" +
        "In pipes/CI use `prism watch` (same data, plain redraws), or run `prism tui` in a terminal.",
    );
    process.exit(1);
  }
  try {
    const renderer = await createCliRenderer({ exitOnCtrlC: true });
    await render(() => <App />, renderer);
    await renderer.closed;
  } catch (err) {
    // Bundle installs resolve the native OpenTUI package on demand; if it
    // is unavailable (offline, partial cache), degrade to prism watch
    // with the reason instead of a raw module-resolution stack.
    console.error(
      `prism tui unavailable: ${err instanceof Error ? err.message : String(err)}\n` +
        "Use `prism watch` (same data) or run from a source checkout with `bun install`.",
    );
    process.exit(1);
  }
  process.exit(0);
}
