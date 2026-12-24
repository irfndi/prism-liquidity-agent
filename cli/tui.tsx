import { createCliRenderer } from "@opentui/core";
import { render, useKeyboard } from "@opentui/solid";
import { Show, createSignal, onCleanup } from "solid-js";
import {
  INITIAL_WATCH_STATE,
  applyWatchResult,
  fetchWatchStatus,
  type WatchState,
  type WatchStatus,
} from "./watch.js";
import { RENDERER_BLOOD, bloodBinaryPath, bloodFrame, requestedRenderer } from "./tui-blood.js";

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

/**
 * Rounds half-up at `digits` decimals over the value's shortest decimal text.
 *
 * Deliberately not `toFixed`: JS rounds the binary value, so 2.15 prints as 2.1 while
 * 2.25 prints as 2.3, and no second language reproduces that cheaply. The Blood renderer
 * (`native/blood/tui_frame.blood`) implements this same rule, so a golden frame is a
 * function of the value rather than of a runtime's float formatting.
 */
function fixed(value: number, digits: number): string {
  const negative = value < 0;
  const text = Math.abs(value).toString();
  if (text.includes("e"))
    return negative ? `-${Math.abs(value).toFixed(digits)}` : value.toFixed(digits);
  const [wholePart = "0", fracPart = ""] = text.split(".");
  const paddedFrac = `${fracPart}${"0".repeat(digits + 1)}`;
  const keep = paddedFrac.slice(0, digits);
  const nextDigit = paddedFrac.charAt(digits);
  const scaled = Number(`${wholePart}${keep}`) + (nextDigit >= "5" ? 1 : 0);
  const digitsText = String(scaled).padStart(digits + 1, "0");
  const whole = digits === 0 ? digitsText : digitsText.slice(0, digitsText.length - digits);
  const frac = digits === 0 ? "" : digitsText.slice(digitsText.length - digits);
  return `${negative ? "-" : ""}${whole}${digits === 0 ? "" : `.${frac}`}`;
}

function signedUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${fixed(Math.abs(value), 2)}`;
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
      {pos.poolName} ${fixed(pos.currentValueUsd, 2)}{" "}
      <span style={{ fg: pos.unrealizedPnlUsd >= 0 ? GREEN : RED }}>
        {signedUsd(pos.unrealizedPnlUsd)} ({fixed(pos.unrealizedPnlPct, 1)}%)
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
  // Read the changing prop INSIDE JSX expressions: a component-body read runs
  // once and would pin the first snapshot forever.
  const figures = () => summaryFigures(props.status);
  return (
    <text>
      Unrealized:{" "}
      <span style={{ fg: figures().pnl >= 0 ? GREEN : RED }}>
        {signedUsd(figures().pnl)} ({fixed(figures().pnlPct, 1)}%)
      </span>{" "}
      · Realized: {signedUsd(figures().realized)} · Net if closed:{" "}
      {signedUsd(figures().netIfClosed)} · Open: {figures().open}
    </text>
  );
}

function StaleBanner(props: { readonly state: WatchState }) {
  return (
    <Show when={props.state.staleSince}>
      {(since) => (
        <text fg={YELLOW}>
          STALE: poll failing for {Math.max(0, Math.round((Date.now() - since()) / 1000))}s —
          showing last good snapshot (retrying; r refresh)
        </text>
      )}
    </Show>
  );
}

function SafetyBanner(props: { readonly status: WatchStatus | null }) {
  return (
    <Show when={props.status?.safetyPaused === true}>
      <text fg={RED}>
        ⚠ SAFETY PAUSE ACTIVE: {props.status?.safetyPauseReason || "unknown reason"} — inspect then
        `prism resume`
      </text>
    </Show>
  );
}

function PendingProposalBanner(props: { readonly status: WatchStatus | null }) {
  return (
    <Show when={(props.status?.pendingProposals ?? 0) > 0}>
      <text fg={YELLOW}>
        ⚠ Pending proposals: {props.status?.pendingProposals ?? 0} pending /{" "}
        {props.status?.approvedProposals ?? 0} approved — run `prism proposals`
      </text>
    </Show>
  );
}

function HeartbeatBanner(props: { readonly status: WatchStatus | null }) {
  return (
    <Show when={props.status?.stale === true}>
      <text fg={YELLOW}>
        ⚠ Engine heartbeat stale (last cycle {props.status?.lastCycleAt ?? "never"})
      </text>
    </Show>
  );
}

function Header(props: { readonly loading: boolean; readonly status: WatchStatus | null }) {
  return (
    <>
      <text fg={GREEN}>
        Prism{props.loading ? " — loading…" : ""} · {props.status?.instanceId ?? "no snapshot"} ·{" "}
        {props.status?.paperTrading === false ? "LIVE" : "PAPER"}
      </text>
      <text fg={DIM}>
        Engine: {props.status?.running === true ? "running" : "stopped"} · DB:{" "}
        {props.status?.dbPath ?? "?"}
      </text>
    </>
  );
}

function PositionsPanel(props: { readonly status: WatchStatus | null }) {
  // Reactive conditional: the first successful poll must replace the
  // unavailable message, so the null branch cannot be a component-body return.
  return (
    <Show
      when={props.status}
      fallback={
        <text fg={DIM}>Status payload unavailable — waiting for the engine DB to respond.</text>
      }
    >
      {(status) => {
        const positions = () => status().positions;
        const decisions = () => status().recentDecisions.slice(0, 5);
        return (
          <>
            {positions().map((pos) => (
              <PositionRow pos={pos} />
            ))}
            <Show when={positions().length === 0}>
              <text> No open positions.</text>
            </Show>
            <text> </text>
            <text fg={DIM}>Recent decisions:</text>
            {decisions().map((d) => (
              <DecisionRow decision={d} />
            ))}
            <Show when={decisions().length === 0}>
              <text> No recent decisions.</text>
            </Show>
          </>
        );
      }}
    </Show>
  );
}

function createWatchPolling(initiallyLoaded = false) {
  const [state, setState] = createSignal<WatchState>(INITIAL_WATCH_STATE);
  const [loading, setLoading] = createSignal(!initiallyLoaded);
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

/**
 * The dashboard. Exported for the golden-frame harness (scripts/blood/tui-frame.ts):
 * passing `status` pins the frame to that snapshot and disables polling, so the same
 * component tree can be rendered headlessly at a fixed viewport and compared as text.
 * With no `status` (the `prism tui` path) it polls exactly as before.
 */
export function App(props: { readonly status?: WatchStatus } = {}) {
  const pinned = props.status;
  const { state: liveState, loading, refresh } = createWatchPolling(pinned !== undefined);
  if (pinned === undefined) {
    refresh();
    const timer = setInterval(refresh, 5_000);
    onCleanup(() => clearInterval(timer));
  }
  bindKeyboard(refresh);
  const state = (): WatchState =>
    pinned === undefined ? liveState() : { status: pinned, staleSince: null, lastErrorAt: null };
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

/**
 * The Blood-rendered dashboard: the same poll and keys as the Solid one, but the frame
 * is drawn by the Blood binary (a fixed 100x30 text frame, one spawn per refresh).
 * Returns false when the binary cannot produce a frame, so the caller keeps the
 * TypeScript dashboard instead of showing a blank screen.
 */
async function runBloodDashboard(binary: string): Promise<boolean> {
  const first = await fetchWatchStatus();
  const firstFrame = first === null ? null : bloodFrame(binary, first);
  if (firstFrame === null) return false;
  let frame: string | null = firstFrame;
  let inFlight = false;
  const quit = (): void => {
    process.stdout.write("\x1b[?1049l\x1b[?25h");
    process.exit(0);
  };
  const draw = (): void => {
    if (frame !== null) process.stdout.write(`\x1b[H${frame}\x1b[0m`);
  };
  const refresh = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      const status = await fetchWatchStatus();
      if (status !== null) frame = bloodFrame(binary, status) ?? frame;
    } finally {
      inFlight = false;
    }
    draw();
  };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  if (process.stdin.setRawMode !== undefined) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (chunk: Buffer) => {
    const key = chunk.toString("utf8");
    if (key === "q" || key === "\u0003" || key === "\u001b") quit();
    if (key === "r") void refresh();
  });
  process.stdout.write("\x1b[?1049h\x1b[?25l");
  draw();
  setInterval(() => void refresh(), 5_000);
  return true;
}

/** Entry for `prism tui`. Refuses non-TTY stdio (pipes/CI use `prism watch`). */
export async function runTui(renderer: string = requestedRenderer(undefined)): Promise<void> {
  if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
    console.error(
      "prism tui needs an interactive terminal.\n" +
        "In pipes/CI use `prism watch` (same data, plain redraws), or run `prism tui` in a terminal.",
    );
    process.exit(1);
  }
  if (renderer === RENDERER_BLOOD) {
    const binary = bloodBinaryPath();
    if (binary !== null && (await runBloodDashboard(binary))) return;
    console.error(
      binary === null
        ? "Blood renderer unavailable — using the default dashboard."
        : "Blood renderer failed — using the default dashboard.",
    );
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
