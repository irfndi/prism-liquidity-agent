/**
 * Initial post-cycle state for the scan loop: radar/paper refresh timestamps,
 * session rotation counters, System One cycle hydration state, and the claim
 * poll cache. Split from post-cycle-maintenance.ts to keep that module under
 * the 2,000-line file-size ratchet.
 */

import * as Effect from "effect/Effect";
import type { LiveProgramRuntime } from "./live-program-types.js";

export function initPostCycleState(rt: LiveProgramRuntime): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    // ─── Launch-mode radar refresh ─────────────────────────────────────────
    // When LAUNCH_SCAN_ENABLED, re-runs the launch gate on
    // LAUNCH_SCAN_REFRESH_INTERVAL_MS (clamped to >= 10s): fetch the hot-pool
    // shortlist (sorted by 24h fee/TVL ratio desc), gate it by age / TVL band /
    // 1h volume / base fee / bin step / token safety, and log the top-K radar
    // (fee yield, 1h volume, age). Discovery + screening ONLY — v1 wires no
    // execution lane. Every failure path fails open and the default
    // (launchScanEnabled=false) path is behavior-identical.
    rt.lastLaunchScanAt = 0;
    // ─── Raydium read-only observability radar ─────────────────────────────
    // When RAYDIUM_RADAR_ENABLED=true, periodically fetch top Raydium pools and
    // persist normalized observations in the isolated `raydium_pool_snapshots`
    // table. This is OBSERVABILITY ONLY: it never touches marketScanPools,
    // launchScanPools, poolsToScan, trackedPositions, risk, or execution.
    rt.lastRaydiumRadarAt = 0;
    rt.lastRaydiumPaperRefreshAt = 0;
    rt.raydiumPaperRefreshInFlight = false;
    rt.lastOrcaPaperRefreshAt = 0;
    rt.orcaPaperRefreshInFlight = false;
    rt.lastDlmmProPaperRefreshAt = 0;
    rt.dlmmProPaperRefreshInFlight = false;
    // ─── Rotation metrics (session-scoped) ─────────────────────────────────
    // Counters since process start for the high-frequency-rotation profile:
    // ENTER/EXIT executions and the average age of tracked positions. Logged
    // at the end of every cycle so throughput is measurable, not guessed.
    rt.sessionEntriesExecuted = 0;
    rt.sessionExitsExecuted = 0;
    rt.systemOneGateHydration = {
      budgetHydrated: false,
      breakerRestored: false,
      verdictCacheHydrated: false,
    };
    rt.systemOneBatchQueue = null;
    // Issue #598: no settlement_overdue arm is unpersisted at startup — the
    // startup hydration already loaded the persisted pause row.
    rt.settlementPauseWritePending = false;
    rt.systemOneCycleEnteredPositions = new Map<
      string,
      { readonly positionId: string; readonly ladderPairId: string | null }
    >();
    rt.systemOneCycleCachedConsults = new Map();
    // ─── Periodic fee claiming ─────────────────────────────────────────────────

    // Negative claim-poll cache, PROGRAM-scoped (must outlive one claimAllFees
    // pass or stamps never suppress the next cycle's poll — the original
    // placement inside the gen recreated it every call and never worked).
    rt.claimPollNextAtMs = new Map<string, number>();
  });
}
