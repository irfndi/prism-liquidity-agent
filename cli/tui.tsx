import { createCliRenderer } from "@opentui/core";
import { render, useKeyboard } from "@opentui/solid";
import { createSignal, onCleanup } from "solid-js";
import {
  INITIAL_WATCH_STATE,
  applyWatchResult,
  fetchWatchStatus,
  type WatchState,
  type WatchStatus,
} from "./watch.js";

/**
 * `prism tui` — full-screen dashboard on the same TUI stack as OpenCode's
 * own TUI (github.com/anomalyco/opencode → @opentui/core + @opentui/solid
 * + solid-js), instead of a forked or hand-rolled terminal UI. Data comes
 * from the same `prism status --json --offline` payload as `prism watch`
 * (the pipe/CI fallback) and the OpenCode TUI plugin (packages/opencode-prism).
 * Transient poll errors keep the last good frame visible with a stale badge.
 */

const GREEN = "#7ee787";
const RED = "#f85149";
const YELLOW = "#d29922";
const DIM = "#8b949e";

function signedUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(2)}`;
}

interface SummaryFigures {
  readonly pnl: number;
  readonly pnlPct: number;
  readonly realized: number;
  readonly netIfClosed: number;
  readonly open: number;
}

const EMPTY_FIGURES: SummaryFigures = {
  pnl: 0,
  pnlPct: 0,
  realized: 0,
  netIfClosed: 0,
  open: 0,
};

function summaryFigures(status: WatchStatus | null): SummaryFigures {
  if (status === null) return EMPTY_FIGURES;
  return {
    pnl: status.totalUnrealizedPnlUsd,
    pnlPct: status.totalUnrealizedPnlPct,
    realized: status.realizedPnlUsd,
    netIfClosed: status.netIfClosedUsd,
    open: status.positions.length,
  };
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
      {pos.pendingClose ? " PENDING CLOSE" : ""}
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
  const figures = summaryFigures(props.status);
  const tint = figures.pnl >= 0 ? GREEN : RED;
  return (
    <text>
      Unrealized:{" "}
      <span style={{ fg: tint }}>
        {signedUsd(figures.pnl)} ({figures.pnlPct.toFixed(1)}%)
      </span>{" "}
      · Realized: {signedUsd(figures.realized)} · Net if closed: {signedUsd(figures.netIfClosed)} ·
      Open: {figures.open}
    </text>
  );
}

function StaleBanner(props: { readonly state: WatchState }) {
  const since = props.state.staleSince;
  if (since === null) return null;
  const age = Math.max(0, Math.round((Date.now() - since) / 1000));
  return (
    <text fg={YELLOW}>
      STALE: poll failing for {age}s — showing last good snapshot (retrying; r refresh)
    </text>
  );
}

function SafetyBanner(props: { readonly status: WatchStatus | null }) {
  if (props.status?.safetyPaused !== true) return null;
  const reason = props.status.safetyPauseReason || "unknown reason";
  return <text fg={RED}>⚠ SAFETY PAUSE ACTIVE: {reason} — inspect then `prism resume`</text>;
}

function PendingProposalBanner(props: { readonly status: WatchStatus | null }) {
  const pending = props.status?.pendingProposals ?? 0;
  if (pending <= 0) return null;
  const approved = props.status?.approvedProposals ?? 0;
  return (
    <text fg={YELLOW}>
      ⚠ Pending proposals: {pending} pending / {approved} approved — run `prism proposals`
    </text>
  );
}

function HeartbeatBanner(props: { readonly status: WatchStatus | null }) {
  if (props.status?.stale !== true) return null;
  return (
    <text fg={YELLOW}>
      ⚠ Engine heartbeat stale (last cycle {props.status.lastCycleAt ?? "never"})
    </text>
  );
}

function Header(props: { readonly loading: boolean; readonly status: WatchStatus | null }) {
  const mode = props.status?.paperTrading === false ? "LIVE" : "PAPER";
  const running = props.status?.running === true ? "running" : "stopped";
  return (
    <>
      <text fg={GREEN}>
        Prism{props.loading ? " — loading…" : ""} · {props.status?.instanceId ?? "no snapshot"} ·{" "}
        {mode}
      </text>
      <text fg={DIM}>
        Engine: {running} · DB: {props.status?.dbPath ?? "?"}
      </text>
    </>
  );
}

function PositionsPanel(props: { readonly status: WatchStatus | null }) {
  if (props.status === null) {
    return <text fg={DIM}>Status payload unavailable — waiting for the engine DB to respond.</text>;
  }
  const positions = props.status.positions;
  const decisions = props.status.recentDecisions.slice(0, 5);
  return (
    <>
      {positions.map((pos) => (
        <PositionRow pos={pos} />
      ))}
      {positions.length === 0 ? <text> No open positions.</text> : null}
      <text> </text>
      <text fg={DIM}>Recent decisions:</text>
      {decisions.map((d) => (
        <DecisionRow decision={d} />
      ))}
      {decisions.length === 0 ? <text> No recent decisions.</text> : null}
    </>
  );
}

function createWatchPolling() {
  const [state, setState] = createSignal<WatchState>(INITIAL_WATCH_STATE);
  const [loading, setLoading] = createSignal(true);
  let inFlight = false;
  const refresh = () => {
    if (inFlight) return;
    inFlight = true;
    void fetchWatchStatus()
      .then((next) => setState((prev) => applyWatchResult(prev, next, Date.now())))
      .finally(() => {
        inFlight = false;
        setLoading(false);
      });
  };
  return { state, loading, refresh };
}

function bindKeyboard(refresh: () => void): void {
  useKeyboard((key) => {
    if (key.name === "q" || key.name === "escape") process.exit(0);
    if (key.name === "r") refresh();
  });
}

function App() {
  const { state, loading, refresh } = createWatchPolling();
  refresh();
  const timer = setInterval(refresh, 5_000);
  onCleanup(() => clearInterval(timer));
  bindKeyboard(refresh);
  const current = () => state().status;
  return (
    <box flexDirection="column" padding={1}>
      <Header loading={loading()} status={current()} />
      <StaleBanner state={state()} />
      <SafetyBanner status={current()} />
      <PendingProposalBanner status={current()} />
      <HeartbeatBanner status={current()} />
      <SummaryLine status={current()} />
      <text> </text>
      <PositionsPanel status={current()} />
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
    console.error(
      `prism tui unavailable: ${err instanceof Error ? err.message : String(err)}\n` +
        "Use `prism watch` (same data) or run from a source checkout with `bun install`.",
    );
    process.exit(1);
  }
  process.exit(0);
}
