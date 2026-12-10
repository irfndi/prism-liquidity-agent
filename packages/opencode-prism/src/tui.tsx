import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { execFile } from "node:child_process"
import { createSignal, onCleanup } from "solid-js"

/**
 * Prism TUI plugin for OpenCode: renders `prism status --json` (the same
 * payload as `prism watch`) in a `/prism` route plus a home-footer pill.
 * Read-only by design — mutations stay in the CLI / MCP / proposal flow.
 * The parsing below is duplicated from cli/watch.ts because this package
 * is standalone (it must not import the app's bundle).
 */

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue }

interface PrismView {
  readonly running: boolean
  readonly totalUnrealizedPnlUsd: number
  readonly openCount: number
  readonly safetyPaused: boolean
  readonly positions: ReadonlyArray<{
    readonly label: string
    readonly currentValueUsd: number
    readonly unrealizedPnlUsd: number
    readonly unrealizedPnlPct: number
    readonly age: string
    readonly outOfRange: boolean
  }>
  readonly recentDecisions: ReadonlyArray<{
    readonly action: string
    readonly pool: string
    readonly confidence: number
    readonly executed: boolean
  }>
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

function parseView(data: JsonValue): PrismView | null {
  if (!isRecord(data)) return null
  const portfolio = isRecord(data["portfolio"]) ? data["portfolio"] : null
  const rawPositions = Array.isArray(data["positions"]) ? data["positions"] : []
  const rawDecisions = Array.isArray(data["recentDecisions"]) ? data["recentDecisions"] : []
  const autonomous = isRecord(data["autonomous"]) ? data["autonomous"] : null
  const safetyPause = autonomous && isRecord(autonomous["safetyPause"]) ? autonomous["safetyPause"] : null
  return {
    running: data["running"] === true,
    totalUnrealizedPnlUsd: portfolio ? readFiniteNumber(portfolio["totalUnrealizedPnlUsd"]) : 0,
    openCount: rawPositions.length,
    safetyPaused: safetyPause !== null && safetyPause["active"] === true,
    positions: rawPositions.map((entry) => {
      if (!isRecord(entry)) {
        return { label: "", currentValueUsd: 0, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, age: "", outOfRange: false }
      }
      return {
        label: readString(entry["poolName"]) || readString(entry["poolAddress"]),
        currentValueUsd: readFiniteNumber(entry["currentValueUsd"]),
        unrealizedPnlUsd: readFiniteNumber(entry["unrealizedPnlUsd"]),
        unrealizedPnlPct: readFiniteNumber(entry["unrealizedPnlPct"]),
        age: readString(entry["age"]),
        outOfRange: entry["outOfRangeSince"] !== null && entry["outOfRangeSince"] !== undefined,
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

function prismBin(): string {
  return process.env.PRISM_BIN ?? "prism"
}

function fetchView(): Promise<PrismView | null> {
  return new Promise((resolve) => {
    execFile(
      prismBin(),
      ["status", "--json"],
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
  return `PRISM ${signedUsd(view.totalUnrealizedPnlUsd)} · ${view.openCount} open${view.safetyPaused ? " · PAUSED" : ""}`
}

function Pill() {
  const [label, setLabel] = createSignal("PRISM …")
  const refresh = () => {
    void fetchView().then((view) => setLabel(summaryLine(view)))
  }
  refresh()
  const timer = setInterval(refresh, 30_000)
  onCleanup(() => clearInterval(timer))
  return <text>{label()}</text>
}

function Dashboard() {
  const context = usePlugin()
  const [view, setView] = createSignal<PrismView | null>(null)
  const [loading, setLoading] = createSignal(true)
  const refresh = () => {
    setLoading(true)
    void fetchView().then((next) => {
      setView(next)
      setLoading(false)
    })
  }
  refresh()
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

  const current = () => view()
  return (
    <box flexDirection="column" padding={1}>
      <text fg={context.theme.text.base}>Prism dashboard — {loading() ? "loading…" : "r to refresh"}</text>
      <text>
        Engine: {current()?.running === true ? "running" : "stopped"} · Unrealized:{" "}
        {signedUsd(current()?.totalUnrealizedPnlUsd ?? 0)} · Open: {current()?.openCount ?? 0}
        {current()?.safetyPaused === true ? " · SAFETY PAUSE" : ""}
      </text>
      <text> </text>
      {(current()?.positions ?? []).map((pos) => (
        <text>
          {"  "}
          {pos.label} ${pos.currentValueUsd.toFixed(2)} {signedUsd(pos.unrealizedPnlUsd)} (
          {pos.unrealizedPnlPct.toFixed(1)}%) age {pos.age}
          {pos.outOfRange ? " OOR" : ""}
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
            {d.action} {short} — {Math.round(d.confidence * 100)}% — {d.executed ? "executed" : "not executed"}
          </text>
        )
      })}
      {(current()?.recentDecisions ?? []).length === 0 ? <text>  No recent decisions.</text> : null}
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
