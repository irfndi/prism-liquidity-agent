import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { execFile } from "node:child_process"
import { basename } from "node:path"
import { Show, createSignal, onCleanup } from "solid-js"

/**
 * Prism TUI plugin for OpenCode: renders `prism status --json --offline` (the
 * same unified read model as `prism watch` / `prism tui`) in a `/prism` route
 * plus a home-footer pill. Read-only by design — mutations stay in the CLI /
 * MCP / proposal flow. The parsing below is duplicated from cli/watch.ts
 * because this package is standalone (it must not import the app's bundle).
 */

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

interface PrismView {
  readonly running: boolean
  readonly instanceId: string
  readonly paperTrading: boolean
  readonly totalUnrealizedPnlUsd: number
  readonly realizedPnlUsd: number
  readonly netIfClosedUsd: number
  readonly openCount: number
  readonly safetyPaused: boolean
  readonly safetyPauseReason: string
  readonly pendingProposals: number
  readonly stale: boolean
  readonly lastCycleAt: string | null
  readonly positions: ReadonlyArray<{
    readonly label: string
    readonly currentValueUsd: number
    readonly unrealizedPnlUsd: number
    readonly unrealizedPnlPct: number
    readonly age: string
    readonly outOfRange: boolean
    readonly pendingClose: boolean
  }>
  readonly recentDecisions: ReadonlyArray<{
    readonly action: string
    readonly pool: string
    readonly confidence: number
    readonly executed: boolean
  }>
}

interface FetchState {
  readonly view: PrismView | null
  readonly staleSince: number | null
  readonly lastErrorAt: number | null
}

const INITIAL_FETCH_STATE: FetchState = { view: null, staleSince: null, lastErrorAt: null }

function applyFetch(
  previous: FetchState,
  next: PrismView | null,
  nowMs: number,
): FetchState {
  if (next !== null) return { view: next, staleSince: null, lastErrorAt: null }
  return {
    view: previous.view,
    staleSince: previous.staleSince ?? (previous.view !== null ? nowMs : null),
    lastErrorAt: nowMs,
  }
}

function isRecord<T>(value: T): value is { readonly [key: string]: JsonValue } & T {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]"
}

function readFiniteNumber<T>(value: T): number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return 0
  return Number.isFinite(value as number) ? (value as number) : 0
}

function readString<T>(value: T): string {
  if (Object.prototype.toString.call(value) !== "[object String]") return ""
  return value as string
}

function nestedRecord(value: { readonly [key: string]: JsonValue }, key: string) {
  const nested = value[key]
  return nested !== undefined && isRecord(nested) ? nested : null
}

function parseView(data: JsonValue): PrismView | null {
  if (!isRecord(data)) return null
  const portfolio = nestedRecord(data, "portfolio")
  const proposals = nestedRecord(data, "proposals")
  const autonomous = nestedRecord(data, "autonomous")
  const safetyPause = autonomous ? nestedRecord(autonomous, "safetyPause") : null
  const lastCycle = nestedRecord(data, "lastCycle")
  const rawPositions = Array.isArray(data["positions"]) ? data["positions"] : []
  const rawDecisions = Array.isArray(data["recentDecisions"]) ? data["recentDecisions"] : []
  return {
    running: data["running"] === true,
    instanceId: readString(data["instanceId"]),
    paperTrading: data["paperTrading"] !== false,
    totalUnrealizedPnlUsd: portfolio ? readFiniteNumber(portfolio["totalUnrealizedPnlUsd"]) : 0,
    realizedPnlUsd: readFiniteNumber(data["realizedPnlUsd"]),
    netIfClosedUsd: readFiniteNumber(data["netIfClosedUsd"]),
    openCount: rawPositions.length,
    safetyPaused: safetyPause !== null && safetyPause["active"] === true,
    safetyPauseReason: safetyPause !== null ? readString(safetyPause["reason"]) : "",
    pendingProposals: proposals ? readFiniteNumber(proposals["pending"]) : 0,
    stale:
      data["stale"] === true || (lastCycle !== null && lastCycle["stale"] === true),
    lastCycleAt: lastCycle !== null ? readString(lastCycle["timestamp"]) || null : null,
    positions: rawPositions.map((entry) => {
      if (!isRecord(entry)) {
        return {
          label: "",
          currentValueUsd: 0,
          unrealizedPnlUsd: 0,
          unrealizedPnlPct: 0,
          age: "",
          outOfRange: false,
          pendingClose: false,
        }
      }
      return {
        label: readString(entry["poolName"]) || readString(entry["poolAddress"]),
        currentValueUsd: readFiniteNumber(entry["currentValueUsd"]),
        unrealizedPnlUsd: readFiniteNumber(entry["unrealizedPnlUsd"]),
        unrealizedPnlPct: readFiniteNumber(entry["unrealizedPnlPct"]),
        age: readString(entry["age"]),
        outOfRange: entry["outOfRangeSince"] !== null && entry["outOfRangeSince"] !== undefined,
        pendingClose: entry["pendingClose"] === true,
      }
    }),
    recentDecisions: rawDecisions.map((entry) => {
      if (!isRecord(entry)) return { action: "", pool: "", confidence: 0, executed: false }
      return {
        action: readString(entry["action"]),
        pool: readString(entry["pool"]),
        confidence: readFiniteNumber(entry["confidence"]),
        executed: entry["executed"] === true,
      }
    }),
  }
}

function signedUsd(value: number): string {
  return `${value >= 0 ? "+" : "-"}$${Math.abs(value).toFixed(2)}`
}

/** Resolve the Prism invocation, handling compiled-binary argv quirks. */
export function prismInvocation(args: ReadonlyArray<string>): {
  readonly command: string
  readonly argv: ReadonlyArray<string>
} {
  const explicit = process.env.PRISM_BIN?.trim()
  if (explicit !== undefined && explicit.length > 0) {
    return { command: explicit, argv: args }
  }
  const execBase = basename(process.execPath).toLowerCase()
  const bunMain =
    (globalThis as { readonly Bun?: { readonly main?: string } }).Bun?.main ?? ""
  // Running inside a compiled Prism binary (`/$bunfs/...` or a prism-named
  // executable): the binary is process.execPath and takes args directly —
  // never prepend process.argv[1] (it can be the binary itself or absent).
  if (
    execBase.includes("prism") ||
    bunMain.startsWith("/$bunfs/root/prism")
  ) {
    return { command: process.execPath, argv: args }
  }
  return { command: "prism", argv: args }
}

function fetchView(): Promise<PrismView | null> {
  const invocation = prismInvocation(["status", "--json", "--offline"])
  return new Promise((resolve) => {
    execFile(
      invocation.command,
      [...invocation.argv],
      { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(null)
          return
        }
        const start = stdout.indexOf("{\n")
        const end = stdout.lastIndexOf("}")
        if (start === -1 || end <= start) {
          resolve(null)
          return
        }
        try {
          resolve(parseView(JSON.parse(stdout.slice(start, end + 1)) as JsonValue))
        } catch {
          resolve(null)
        }
      },
    )
  })
}

function summaryLine(view: PrismView | null): string {
  if (view === null) return "PRISM unavailable"
  const alerts = [
    view.safetyPaused ? "PAUSED" : null,
    view.pendingProposals > 0 ? `${view.pendingProposals} proposals` : null,
  ].filter((value): value is string => value !== null)
  return `PRISM ${signedUsd(view.totalUnrealizedPnlUsd)} · ${view.openCount} open${alerts.length > 0 ? ` · ${alerts.join(" · ")}` : ""}`
}

function Pill() {
  const [state, setState] = createSignal<FetchState>(INITIAL_FETCH_STATE)
  let inFlight = false
  const refresh = () => {
    if (inFlight) return
    inFlight = true
    void fetchView()
      .then((view) => setState((prev) => applyFetch(prev, view, Date.now())))
      .finally(() => {
        inFlight = false
      })
  }
  refresh()
  const timer = setInterval(refresh, 30_000)
  onCleanup(() => clearInterval(timer))
  const label = () => {
    const staleAge =
      state().staleSince === null
        ? null
        : Math.max(0, Math.round((Date.now() - (state().staleSince ?? Date.now())) / 1000))
    const base = summaryLine(state().view)
    return staleAge === null ? base : `${base} · STALE ${staleAge}s`
  }
  return <text>{label()}</text>
}

function Dashboard() {
  const context = usePlugin()
  const [state, setState] = createSignal<FetchState>(INITIAL_FETCH_STATE)
  const [loading, setLoading] = createSignal(true)
  let inFlight = false
  const refresh = () => {
    if (inFlight) return
    inFlight = true
    setLoading(true)
    void fetchView()
      .then((view) => setState((prev) => applyFetch(prev, view, Date.now())))
      .finally(() => {
        inFlight = false
        setLoading(false)
      })
  }
  refresh()
  const timer = setInterval(refresh, 15_000)
  onCleanup(() => clearInterval(timer))
  context.keymap.layer(() => ({
    commands: [
      {
        id: "prism.refresh",
        title: "Prism: refresh",
        bind: "r",
        run: () => refresh(),
      },
    ],
  }))

  const current = () => state().view
  const staleAgeSec = () => {
    const since = state().staleSince
    return since === null ? null : Math.max(0, Math.round((Date.now() - since) / 1000))
  }
  return (
    <box flexDirection="column" padding={1}>
      <text fg={context.theme.text.base}>
        Prism dashboard — {loading() ? "loading…" : "r to refresh"} ·{" "}
        {current() === null ? "no snapshot" : `${current()?.instanceId} · ${current()?.paperTrading === false ? "LIVE" : "PAPER"}`}
      </text>
      {state().staleSince !== null ? (
        <text>
          STALE: poll failing for {staleAgeSec()}s — showing last good snapshot (retrying)
        </text>
      ) : null}
      {current()?.safetyPaused === true ? (
        <text>
          ⚠ SAFETY PAUSE ACTIVE: {current()?.safetyPauseReason || "unknown reason"} — inspect then
          `prism resume`
        </text>
      ) : null}
      {(current()?.pendingProposals ?? 0) > 0 ? (
        <text>
          ⚠ Pending proposals: {current()?.pendingProposals} — run `prism proposals`
        </text>
      ) : null}
      {current()?.stale === true ? (
        <text>⚠ Engine heartbeat stale (last cycle {current()?.lastCycleAt ?? "never"})</text>
      ) : null}
      <Show when={current()}>
        <text>
          Engine: {current()?.running === true ? "running" : "stopped"} · Unrealized:{" "}
          {signedUsd(current()?.totalUnrealizedPnlUsd ?? 0)} · Realized:{" "}
          {signedUsd(current()?.realizedPnlUsd ?? 0)} · Net if closed:{" "}
          {signedUsd(current()?.netIfClosedUsd ?? 0)} · Open: {current()?.openCount ?? 0}
        </text>
      </Show>
      <text> </text>
      {current() === null && !loading() ? (
        <text> Status payload unavailable — waiting for the engine DB to respond.</text>
      ) : (
        <>
          {(current()?.positions ?? []).map((pos) => (
            <text>
              {"  "}
              {pos.label} ${pos.currentValueUsd.toFixed(2)} {signedUsd(pos.unrealizedPnlUsd)} (
              {pos.unrealizedPnlPct.toFixed(1)}%) age {pos.age}
              {pos.outOfRange ? " OOR" : ""}
              {pos.pendingClose ? " PENDING CLOSE" : ""}
            </text>
          ))}
          {(current()?.positions ?? []).length === 0 ? <text>  No open positions.</text> : null}
          <text> </text>
          <text>Recent decisions:</text>
          {(current()?.recentDecisions ?? []).slice(0, 5).map((d) => {
            const short = d.pool.length > 12 ? `${d.pool.slice(0, 6)}…${d.pool.slice(-4)}` : d.pool
            return (
              <text>
                {"  "}
                {d.action} {short} — {Math.round(d.confidence * 100)}% —{" "}
                {d.executed ? "executed" : "not executed"}
              </text>
            )
          })}
          {(current()?.recentDecisions ?? []).length === 0 ? (
            <text>  No recent decisions.</text>
          ) : null}
        </>
      )}
    </box>
  )
}

export default Plugin.define({
  id: "prism.tui",
  setup(context) {
    const unregisterRoute = context.ui.router.register({
      name: "prism",
      render: () => <Dashboard />,
    })
    const unregisterSlot = context.ui.slot({
      append: "home.footer.status",
      render: () => <Pill />,
    })
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "prism.open",
          title: "Prism dashboard",
          group: "Prism",
          palette: true,
          slash: { name: "prism", aliases: ["status"] },
          suggested: true,
          run: () => {
            context.ui.router.navigate({ type: "plugin", name: "prism" })
          },
        },
        {
          id: "prism.toast",
          title: "Prism status summary",
          group: "Prism",
          palette: true,
          slash: { name: "prism-status" },
          run: async () => {
            const view = await fetchView()
            context.ui.toast.show({ message: summaryLine(view) })
          },
        },
      ],
    }))
    return () => {
      unregisterRoute()
      unregisterSlot()
    }
  },
})
