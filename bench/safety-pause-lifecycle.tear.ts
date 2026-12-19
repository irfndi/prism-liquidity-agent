import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
  safetyPauseBlockReason,
  settlementOverduePauseAction,
  shouldAutoResolveCoreDataPause,
  shouldAutoResolveDailyDrawdownPause,
  shouldAutoResolveExecutionFailuresPause,
  shouldTriggerSafetyPause,
  type SafetyPauseReason,
} from "../engine/autonomous-runtime.js";
import type { ActionType, AutonomousTokenMode } from "../engine/types.js";

type Mode = Exclude<AutonomousTokenMode, "off">;

interface PauseRecord {
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly reason: SafetyPauseReason;
  readonly triggeredAt: number;
  readonly resolvedAt: number | null;
}

type Act =
  | { op: "setMode"; mode: Mode }
  | { op: "setDrawdown"; pct: number }
  | { op: "setSolDrawdown"; enabled: boolean; pct: number | null }
  | { op: "setCoreData"; failures: number; poolsScanned: number }
  | { op: "setExecFailures"; failures: number; max: number }
  | { op: "setSettlementStuck"; ageMs: number }
  | { op: "setDayRollover"; rolledOver: boolean }
  | { op: "cycle" }
  | { op: "attempt"; action: ActionType };

type Reply = { op: Act["op"] };

interface LastCycle {
  readonly trigger: SafetyPauseReason | null;
  readonly resolved: boolean;
  readonly resolvedReason: SafetyPauseReason | null;
  readonly armed: SafetyPauseReason | null;
}

interface LastAttempt {
  readonly action: ActionType;
  readonly blocked: boolean;
  readonly reason: string | null;
  readonly modeAtAttempt: Mode;
  readonly pauseActiveAtAttempt: boolean;
}

interface AppState {
  mode: Mode;
  now: number;
  pause: PauseRecord | null;
  drawdownPct: number;
  maxDailyDrawdownPct: number;
  solDrawdownEnabled: boolean;
  solDrawdownPct: number | null;
  maxSolDailyDrawdownPct: number;
  dayRolledOver: boolean;
  consecutiveCoreDataFailures: number;
  poolsScannedThisCycle: number;
  consecutiveExecutionFailures: number;
  maxConsecutiveExecutionFailures: number;
  oldestSettlementAgeMs: number;
  settlementMaxPendingMs: number;
  lastCycle: LastCycle | null;
  lastAttempt: LastAttempt | null;
}

interface Snap {
  readonly mode: Mode;
  readonly pause: PauseRecord | null;
  readonly lastCycle: LastCycle | null;
  readonly lastAttempt: LastAttempt | null;
}

function resolveActivePause(app: AppState): boolean {
  const active = app.pause;
  if (active === null || active.resolvedAt !== null) return false;
  switch (active.reason) {
    case "daily_drawdown":
      return shouldAutoResolveDailyDrawdownPause({
        mode: app.mode,
        dailyDrawdownPct: app.drawdownPct,
        maxDailyDrawdownPct: app.maxDailyDrawdownPct,
        dayRolledOver: app.dayRolledOver,
        solDailyDrawdownPct: app.solDrawdownPct,
        maxSolDailyDrawdownPct: app.maxSolDailyDrawdownPct,
        solDailyDrawdownEnabled: app.solDrawdownEnabled,
      });
    case "core_data_unavailable":
      return shouldAutoResolveCoreDataPause({
        mode: app.mode,
        consecutiveCoreDataFailures: app.consecutiveCoreDataFailures,
        poolsScannedThisCycle: app.poolsScannedThisCycle,
      });
    case "execution_failures":
      return shouldAutoResolveExecutionFailuresPause({
        mode: app.mode,
        consecutiveExecutionFailures: app.consecutiveExecutionFailures,
        maxConsecutiveExecutionFailures: app.maxConsecutiveExecutionFailures,
      });
    case "settlement_overdue":
      return (
        settlementOverduePauseAction({
          oldestStuckAgeMs: app.oldestSettlementAgeMs,
          settlementMaxPendingMs: app.settlementMaxPendingMs,
          activePauseReason: active.reason,
          activePauseResolved: false,
        }).kind === "resolve"
      );
  }
}

function runCycle(app: AppState): Reply {
  let resolved = false;
  let resolvedReason: SafetyPauseReason | null = null;
  if (app.pause !== null && app.pause.resolvedAt === null && resolveActivePause(app)) {
    resolvedReason = app.pause.reason;
    app.pause = { ...app.pause, resolvedAt: app.now };
    resolved = true;
  }
  const trigger = shouldTriggerSafetyPause({
    dailyDrawdownPct: app.drawdownPct,
    maxDailyDrawdownPct: app.maxDailyDrawdownPct,
    solDailyDrawdownPct: app.solDrawdownPct,
    maxSolDailyDrawdownPct: app.maxSolDailyDrawdownPct,
    solDailyDrawdownEnabled: app.solDrawdownEnabled,
    consecutiveCoreDataFailures: app.consecutiveCoreDataFailures,
    consecutiveExecutionFailures: app.consecutiveExecutionFailures,
    maxConsecutiveExecutionFailures: app.maxConsecutiveExecutionFailures,
    oldestSettlementAgeMs: app.oldestSettlementAgeMs,
    settlementMaxPendingMs: app.settlementMaxPendingMs,
  });
  let armed: SafetyPauseReason | null = null;
  const pauseResolvedOrAbsent = app.pause === null || app.pause.resolvedAt !== null;
  // Production only forbids the SAME daily_drawdown pause from resolving and
  // re-arming in one pass. A different reason may still arm after resolution.
  const dailyResolvedThisPass = resolved && resolvedReason === "daily_drawdown";
  if (
    trigger !== null &&
    pauseResolvedOrAbsent &&
    !(dailyResolvedThisPass && trigger === "daily_drawdown")
  ) {
    app.pause = {
      walletAddress: "wallet-1",
      agentInstanceId: "primary",
      reason: trigger,
      triggeredAt: app.now,
      resolvedAt: null,
    };
    armed = trigger;
  }
  app.lastCycle = { trigger, resolved, resolvedReason, armed };
  app.now += 1;
  return { op: "cycle" };
}

function attemptAction(app: AppState, action: ActionType): Reply {
  const reason = safetyPauseBlockReason(app.mode, app.pause, action);
  app.lastAttempt = {
    action,
    blocked: reason !== null,
    reason,
    modeAtAttempt: app.mode,
    pauseActiveAtAttempt: app.pause !== null && app.pause.resolvedAt === null,
  };
  return { op: "attempt" };
}

const pauseHost = host<AppState, Act, Reply, Snap>({
  open: () => ({
    mode: "canary",
    now: 1_000,
    pause: null,
    drawdownPct: 0,
    maxDailyDrawdownPct: 10,
    solDrawdownEnabled: false,
    solDrawdownPct: 0,
    maxSolDailyDrawdownPct: 10,
    dayRolledOver: false,
    consecutiveCoreDataFailures: 0,
    poolsScannedThisCycle: 1,
    consecutiveExecutionFailures: 0,
    maxConsecutiveExecutionFailures: 3,
    oldestSettlementAgeMs: 0,
    settlementMaxPendingMs: 60_000,
    lastCycle: null,
    lastAttempt: null,
  }),
  act: (app, action) => {
    switch (action.op) {
      case "setMode":
        app.mode = action.mode;
        return { op: "setMode" };
      case "setDrawdown":
        app.drawdownPct = action.pct;
        return { op: "setDrawdown" };
      case "setSolDrawdown":
        app.solDrawdownEnabled = action.enabled;
        app.solDrawdownPct = action.pct;
        return { op: "setSolDrawdown" };
      case "setCoreData":
        app.consecutiveCoreDataFailures = action.failures;
        app.poolsScannedThisCycle = action.poolsScanned;
        return { op: "setCoreData" };
      case "setExecFailures":
        app.consecutiveExecutionFailures = action.failures;
        app.maxConsecutiveExecutionFailures = action.max;
        return { op: "setExecFailures" };
      case "setSettlementStuck":
        app.oldestSettlementAgeMs = action.ageMs;
        return { op: "setSettlementStuck" };
      case "setDayRollover":
        app.dayRolledOver = action.rolledOver;
        return { op: "setDayRollover" };
      case "cycle":
        return runCycle(app);
      case "attempt":
        return attemptAction(app, action.action);
    }
  },
  observe: (app) => ({
    mode: app.mode,
    pause: app.pause,
    lastCycle: app.lastCycle,
    lastAttempt: app.lastAttempt,
  }),
});

function assertExitHoldNeverBlocked(snap: Snap): void {
  assert(
    safetyPauseBlockReason(snap.mode, snap.pause, "EXIT") === null,
    "exit-never-blocked-by-safety-pause",
    `mode=${snap.mode} pause=${JSON.stringify(snap.pause)}`,
  );
  assert(
    safetyPauseBlockReason(snap.mode, snap.pause, "HOLD") === null,
    "hold-never-blocked-by-safety-pause",
    `mode=${snap.mode} pause=${JSON.stringify(snap.pause)}`,
  );
}

function assertShadowModeInformational(snap: Snap): void {
  if (snap.mode !== "shadow") return;
  for (const action of ["ENTER", "REBALANCE", "EXIT", "HOLD"] as const) {
    assert(
      safetyPauseBlockReason(snap.mode, snap.pause, action) === null,
      "shadow-mode-pause-informational",
      `action=${action} pause=${JSON.stringify(snap.pause)}`,
    );
  }
}

function assertCycleLeavesConsistentPause(snap: Snap): void {
  const { lastCycle, pause } = snap;
  if (lastCycle === null) return;
  assert(
    !(lastCycle.resolvedReason === "daily_drawdown" && lastCycle.armed === "daily_drawdown"),
    "daily-resolve-and-rearm-never-same-cycle",
    `resolvedReason=${String(lastCycle.resolvedReason)} armed=${String(lastCycle.armed)}`,
  );
  if (lastCycle.armed !== null) {
    assert(
      pause !== null && pause.reason === lastCycle.armed && pause.resolvedAt === null,
      "armed-pause-is-active-with-trigger-reason",
      `armed=${lastCycle.armed} pause=${JSON.stringify(pause)}`,
    );
  }
  if (lastCycle.resolved && lastCycle.armed === null) {
    assert(
      pause !== null && pause.resolvedAt !== null,
      "resolved-cycle-leaves-pause-resolved",
      `pause=${JSON.stringify(pause)}`,
    );
  }
}

function assertLastAttemptInvariant(attempt: LastAttempt | null): void {
  if (attempt === null) return;
  if (attempt.action === "EXIT" || attempt.action === "HOLD") {
    assert(
      !attempt.blocked,
      "exit-hold-attempt-not-blocked",
      `mode=${attempt.modeAtAttempt} action=${attempt.action} reasoned=${String(attempt.reason)}`,
    );
    return;
  }
  const isNewCapital = attempt.action === "ENTER" || attempt.action === "REBALANCE";
  if (attempt.modeAtAttempt !== "shadow" && attempt.pauseActiveAtAttempt && isNewCapital) {
    assert(
      attempt.blocked,
      "active-pause-blocks-new-capital-actions",
      `mode=${attempt.modeAtAttempt} action=${attempt.action} reason=${String(attempt.reason)}`,
    );
  }
}

export default test<Act, undefined, { pause: typeof pauseHost }>({
  id: "safety-pause-lifecycle-modes-and-exit-invariance",
  description:
    "safety pauses arm/auto-resolve per mode while EXIT/HOLD are never blocked and shadow mode never blocks",
  maxSteps: 8,
  hosts: { pause: pauseHost },
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "setMode", mode: "live" }, 2),
      choice<Act>({ op: "setMode", mode: "canary" }, 2),
      choice<Act>({ op: "setMode", mode: "shadow" }, 2),
      choice<Act>({ op: "setDrawdown", pct: 15 }, 2),
      choice<Act>({ op: "setDrawdown", pct: 0 }, 2),
      choice<Act>({ op: "setSolDrawdown", enabled: true, pct: 15 }, 2),
      choice<Act>({ op: "setSolDrawdown", enabled: true, pct: null }, 2),
      choice<Act>({ op: "setCoreData", failures: 2, poolsScanned: 0 }, 2),
      choice<Act>({ op: "setCoreData", failures: 0, poolsScanned: 3 }, 2),
      choice<Act>({ op: "setExecFailures", failures: 3, max: 3 }, 2),
      choice<Act>({ op: "setExecFailures", failures: 0, max: 3 }, 2),
      choice<Act>({ op: "setSettlementStuck", ageMs: 120_000 }, 2),
      choice<Act>({ op: "setSettlementStuck", ageMs: 0 }, 2),
      choice<Act>({ op: "setDayRollover", rolledOver: true }, 1),
      choice<Act>({ op: "cycle" }, 5),
      choice<Act>({ op: "attempt", action: "ENTER" }, 2),
      choice<Act>({ op: "attempt", action: "REBALANCE" }, 2),
      choice<Act>({ op: "attempt", action: "EXIT" }, 2),
      choice<Act>({ op: "attempt", action: "HOLD" }, 2),
    ];
  },
  act(w, action) {
    w.hosts.pause.send(action);
  },
  check(w) {
    const snap = w.snapshots.pause;
    assertExitHoldNeverBlocked(snap);
    assertShadowModeInformational(snap);
    assertCycleLeavesConsistentPause(snap);
    assertLastAttemptInvariant(snap.lastAttempt);
  },
});
