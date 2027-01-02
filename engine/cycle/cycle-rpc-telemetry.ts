/**
 * The cycle's RPC-degradation telemetry and its closing log line.
 *
 * A decision recorded under a cycleId shares that cycle's RPC window, so the
 * counters here are what makes "decided on full data" distinguishable from
 * "decided during a degraded-RPC window" in the audit log: the heartbeat
 * (`cycle_health`) carries the counters, and the closing line repeats them next
 * to the cycleId the audit rows carry.
 */

import { createLogger } from "../logger.js";
import type { AgentCycle } from "../types.js";
import type { snapshotAndResetWireBytes } from "../wire-meter.js";
import { takeRpcDegradation } from "../cycle-health.js";
import type { RpcDegradationSnapshot } from "../cycle-health.js";
import { emitCompanionEvent } from "../companion-events.js";
import { avgTrackedPositionAgeMin } from "./position-reconcile.js";
import { terminalActionProvenanceSnapshot } from "../terminal-action-provenance.js";
import type { LiveProgramRuntime } from "./live-program-types.js";

const logger = createLogger("program");

/**
 * RPC degradation observed by the cycle whose health heartbeat was written
 * last. The heartbeat write consumes the counters, so the "Scan cycle complete"
 * line (logged later in the same teardown) reads this cache instead.
 */
let lastRpcDegradationForCycle: {
  readonly cycleId: string;
  readonly snapshot: RpcDegradationSnapshot;
} | null = null;

/** Consume this cycle's counters, keeping them for the closing log line. */
export function takeCycleRpcDegradation(cycleId: string): RpcDegradationSnapshot {
  const snapshot = takeRpcDegradation();
  lastRpcDegradationForCycle = { cycleId, snapshot };
  return snapshot;
}

/**
 * This cycle's RPC degradation counters — cached, and only trusted for the SAME
 * cycle, so a stale entry can never label a clean cycle as degraded.
 */
function rpcDegradationFor(cycleId: string): RpcDegradationSnapshot {
  if (lastRpcDegradationForCycle?.cycleId !== cycleId) {
    return { rpc429s: 0, failovers: 0, budgetExhausted: 0, degraded: false };
  }
  return lastRpcDegradationForCycle.snapshot;
}

type CycleTelemetryRuntime = Pick<
  LiveProgramRuntime,
  | "sessionEntriesExecuted"
  | "sessionExitsExecuted"
  | "trackedPositions"
  | "dailyDrawdownPctSol"
  | "effectiveSolPriceForEquity"
  | "dailyBaselineEquitySol"
>;

/** The cycle's closing log line, with its RPC degradation window. */
export function logCycleComplete(
  rt: CycleTelemetryRuntime,
  cycle: AgentCycle,
  wireSnapshot: ReturnType<typeof snapshotAndResetWireBytes>,
  completedAt: number,
): void {
  const rpcDegradation = rpcDegradationFor(cycle.cycleId);
  if (rpcDegradation.degraded) {
    logger.warn("RPC degraded window", {
      cycleId: cycle.cycleId,
      rpc429s: rpcDegradation.rpc429s,
      failovers: rpcDegradation.failovers,
      budgetExhausted: rpcDegradation.budgetExhausted,
    });
  }
  logger.info("Scan cycle complete", {
    cycleId: cycle.cycleId,
    // Flat (not nested) so block-oriented log readers keep parsing this line.
    rpcDegraded: rpcDegradation.degraded,
    rpc429s: rpcDegradation.rpc429s,
    rpcFailovers: rpcDegradation.failovers,
    rpcBudgetExhausted: rpcDegradation.budgetExhausted,
    scanned: cycle.poolsScanned,
    decided: cycle.poolsDecided,
    executed: cycle.poolsExecuted,
    failed: cycle.poolsFailed,
    budgetSkipped: cycle.poolsBudgetSkipped ?? 0,
    rpcReserveSkipped: cycle.poolsRpcReserveSkipped ?? 0,
    durationSec: ((completedAt - cycle.startedAt) / 1000).toFixed(1),
    rotation: {
      entriesExecuted: rt.sessionEntriesExecuted,
      exitsExecuted: rt.sessionExitsExecuted,
      avgPositionAgeMin: Number(
        avgTrackedPositionAgeMin(rt.trackedPositions, Date.now()).toFixed(1),
      ),
    },
    wireBytes: wireSnapshot.totals.totalBytes,
    wireRequests: wireSnapshot.totals.count,
    wireCredits: wireSnapshot.wireCredits,
    // SOL twin telemetry (null = unknown this cycle/day).
    dailyDrawdownPctSol: rt.dailyDrawdownPctSol,
    solPriceUsdForEquity: rt.effectiveSolPriceForEquity(),
    dailyBaselineEquitySol: rt.dailyBaselineEquitySol,
    // F11: terminal-action decision provenance (assembly verdicts by source).
    terminalActions: (() => {
      const snapshot = terminalActionProvenanceSnapshot();
      return {
        total: snapshot.total,
        byAction: snapshot.byAction,
        byAssembly: snapshot.byAssembly,
      };
    })(),
  });
  // Companion bots get the completed-cycle edge as a typed event. Structured
  // counters only (no wallet/agent identity, no reasoning text).
  emitCompanionEvent("scan.completed", {
    cycleId: cycle.cycleId,
    startedAt: new Date(cycle.startedAt).toISOString(),
    completedAt: new Date(completedAt).toISOString(),
    durationMs: Math.max(0, completedAt - cycle.startedAt),
    scanned: cycle.poolsScanned,
    decided: cycle.poolsDecided,
    executed: cycle.poolsExecuted,
    failed: cycle.poolsFailed,
    budgetSkipped: cycle.poolsBudgetSkipped ?? 0,
  });
}
