import { solDailyDrawdownBreached } from "../sol-equity.js";
import type {
  ActionType,
  AutonomousTokenMode,
  SafetyPauseRecord,
  SettlementJobRecord,
} from "../types.js";

/** Returns whether an action remains permitted while the wallet safety pause is active. */
export function isActionAllowedDuringSafetyPause(action: ActionType): boolean {
  return action === "EXIT" || action === "HOLD";
}

/**
 * Returns the reject reason when an active wallet safety pause should block
 * a decision, or null when the decision proceeds. The pause is informational
 * in `shadow` mode (no-send by design) — it never blocks a decision there.
 * EXIT/HOLD remain permitted while the pause is active.
 */
export function safetyPauseBlockReason(
  autonomousMode: AutonomousTokenMode | undefined,
  activeSafetyPause: SafetyPauseRecord | null,
  action: ActionType,
): string | null {
  if (autonomousMode === "shadow") return null;
  if (activeSafetyPause === null || activeSafetyPause.resolvedAt !== null) return null;
  if (isActionAllowedDuringSafetyPause(action)) return null;
  return `Wallet safety pause active: ${activeSafetyPause.reason}`;
}

export interface SafetyPauseThresholdInput {
  readonly dailyDrawdownPct: number;
  readonly maxDailyDrawdownPct: number;
  /**
   * SOL-denominated daily drawdown twin (optional; absent = legacy USD-only
   * behavior). A known SOL breach arms the same `daily_drawdown` pause; an
   * unknown SOL drawdown never arms (fail-closed quiet).
   */
  readonly solDailyDrawdownPct?: number | null | undefined;
  readonly maxSolDailyDrawdownPct?: number | undefined;
  readonly solDailyDrawdownEnabled?: boolean | undefined;
  readonly consecutiveCoreDataFailures: number;
  readonly consecutiveExecutionFailures: number;
  readonly maxConsecutiveExecutionFailures: number;
  readonly oldestSettlementAgeMs: number;
  readonly settlementMaxPendingMs: number;
}

export type SafetyPauseReason =
  | "daily_drawdown"
  | "core_data_unavailable"
  | "execution_failures"
  | "settlement_overdue";

/** Evaluates configured wallet safety thresholds in priority order. */
export function shouldTriggerSafetyPause(
  input: SafetyPauseThresholdInput,
): SafetyPauseReason | null {
  if (input.maxDailyDrawdownPct > 0 && input.dailyDrawdownPct >= input.maxDailyDrawdownPct) {
    return "daily_drawdown";
  }
  if (
    solDailyDrawdownBreached({
      enabled: input.solDailyDrawdownEnabled,
      drawdownPctSol: input.solDailyDrawdownPct,
      maxDrawdownPctSol: input.maxSolDailyDrawdownPct,
    })
  ) {
    return "daily_drawdown";
  }
  if (input.consecutiveCoreDataFailures >= CORE_DATA_PAUSE_FAILURE_THRESHOLD) {
    return "core_data_unavailable";
  }
  if (
    input.maxConsecutiveExecutionFailures > 0 &&
    input.consecutiveExecutionFailures >= input.maxConsecutiveExecutionFailures
  ) {
    return "execution_failures";
  }
  if (input.oldestSettlementAgeMs > input.settlementMaxPendingMs) {
    return "settlement_overdue";
  }
  return null;
}

export interface DailyDrawdownAutoResolveInput {
  readonly mode: AutonomousTokenMode;
  readonly dailyDrawdownPct: number;
  readonly maxDailyDrawdownPct: number;
  readonly dayRolledOver: boolean;
  /**
   * SOL-denominated twin (optional; absent = legacy USD-only resolution).
   * When the SOL gate is enabled and the SOL drawdown is known-breaching, the
   * latch holds even if the USD side recovered — resolution requires both
   * denominations clear. Unknown SOL drawdown also holds the latch while SOL
   * enforcement is enabled (unknown is not proof of recovery).
   */
  readonly solDailyDrawdownPct?: number | null | undefined;
  readonly maxSolDailyDrawdownPct?: number | undefined;
  readonly solDailyDrawdownEnabled?: boolean | undefined;
}

export interface CoreDataAutoResolveInput {
  readonly mode: AutonomousTokenMode;
  readonly consecutiveCoreDataFailures: number;
  /**
   * Pools scanned by the cycle whose counter is being evaluated. Zero means
   * the cycle produced NO data either way — a recovery is unproven, so a
   * latched pause must stay latched rather than clear on an empty scan set.
   */
  readonly poolsScannedThisCycle: number;
}

/**
 * Auto-resolution for a latched `core_data_unavailable` safety pause.
 *
 * The trigger (`shouldTriggerSafetyPause`) is session-local and resets after
 * any cycle where not every scanned pool failed, but the pause it armed was a
 * one-way latch with no resolver — so one all-pools-failed cycle (an RPC
 * outage, a rate-limit ban) blocked ENTER/REBALANCE until an operator ran
 * `prism resume`, exactly the failure mode issue #182 fixed for
 * `execution_failures`. Mirrors the same autonomy contract:
 *
 * - `shadow` — informational only, always auto-resolve.
 * - `canary` / `live` — auto-resolve once the counter drops below the trigger
 *   threshold (two consecutive all-pools-failed cycles) AND the cycle actually
 *   scanned pools, so an empty scan set ("no pools configured", or discovery
 *   returning nothing during an outage) cannot clear the latch without
 *   evidence that data came back. A fresh process starts at 0, so a restart
 *   alone clears it; the cycle-tail arm block re-arms on a real breach.
 *
 * Returns true when the caller should clear the active pause (`resolvedAt`).
 */
export function shouldAutoResolveCoreDataPause(input: CoreDataAutoResolveInput): boolean {
  switch (input.mode) {
    case "shadow":
      return true;
    case "canary":
    case "live":
    case "off":
      // `=== 0`, not `< threshold`: a counter of 1 means the previous cycle
      // still failed every pool, so the data has not come back yet and the
      // latch must hold. Only a fully clean cycle proves recovery.
      return input.consecutiveCoreDataFailures === 0 && input.poolsScannedThisCycle > 0;
    default:
      throw new Error(`Unhandled autonomous token mode: ${String(input.mode)}`);
  }
}

/** Consecutive all-pools-failed cycles that arm `core_data_unavailable`. */
export const CORE_DATA_PAUSE_FAILURE_THRESHOLD = 2;

export interface ExecutionFailuresAutoResolveInput {
  readonly mode: AutonomousTokenMode;
  readonly consecutiveExecutionFailures: number;
  readonly maxConsecutiveExecutionFailures: number;
}

/**
 * Issue #182: a cycle with no execution failures is a QUIET cycle — the
 * consecutive-failure counter decays to 0 (true consecutive semantics,
 * mirroring `consecutiveCoreDataFailures`). Without the decay the counter
 * only reset on a successful execution, so after a failure spike the stale
 * breach re-armed the pause in the same pass the resolver cleared it
 * (resolve → re-arm toggle every cycle, latch never stayed cleared).
 * Runs at the end of every cycle (including skipped/empty cycles) BEFORE
 * the arm block evaluates.
 */
export function decayExecutionFailureCounter(
  consecutiveExecutionFailures: number,
  executionFailuresThisCycle: number,
): number {
  return executionFailuresThisCycle === 0 ? 0 : consecutiveExecutionFailures;
}

/**
 * Auto-resolution for a latched `execution_failures` safety pause
 * (issue #182). The trigger is a session-local counter that resets on
 * restart, on every successful execution, and (via
 * decayExecutionFailureCounter) after every quiet cycle — but an armed
 * pause was a permanent one-way latch that only `prism resume` could
 * clear, so a single transient failure spike (rate limits, RPC blips, a
 * pre-fix batch of doomed entries) halted the agent forever, surviving
 * restarts (fresh counter) and fixed releases. Mirrors the issue #148
 * daily_drawdown autonomy contract:
 *
 * - `shadow` — informational only: the pause never blocks and never requires
 *   a manual resume, so always auto-resolve.
 * - `canary` / `live` — re-evaluate fresh every cycle: auto-resolve as soon
 *   as the current failure counter is below the configured threshold (a
 *   fresh process starts at 0, so a restart alone clears the latch; the
 *   quiet-cycle decay clears it mid-run). The trigger block re-arms the
 *   pause only when a cycle genuinely breaches again.
 *
 * A non-positive threshold means the breaker is off, so a leftover pause from
 * when it was enabled should not latch either.
 *
 * Returns true when the caller should clear the active pause (`resolvedAt`).
 */
export function shouldAutoResolveExecutionFailuresPause(
  input: ExecutionFailuresAutoResolveInput,
): boolean {
  if (input.maxConsecutiveExecutionFailures <= 0) return true;
  switch (input.mode) {
    case "shadow":
      return true;
    case "canary":
    case "live":
    case "off":
      return input.consecutiveExecutionFailures < input.maxConsecutiveExecutionFailures;
    default:
      throw new Error(`Unhandled autonomous token mode: ${String(input.mode)}`);
  }
}

/**
 * Mode-aware auto-resolution for a latched `daily_drawdown` safety pause
 * (issue #148). The daily equity baseline re-seeds every day, but nothing
 * ever re-evaluated an existing pause — only `prism resume` could clear it,
 * so the pause silently latched into new days. This mirrors the autonomy
 * contract:
 *
 * - `shadow` — same recovery proof as live: the pause never blocks, but it
 *   must not clear while the drawdown still breaches the threshold.
 * - `canary` — auto-clear only when the drawdown recovers below the
 *   threshold; rollover alone is not proof while still breached.
 * - `live` — re-evaluate fresh every cycle: auto-resolve when the drawdown no
 *   longer breaches the threshold (a fresh daily baseline after rollover
 *   normally drops the measured drawdown to ~0).
 *
 * A disabled threshold (`maxDailyDrawdownPct <= 0`) means the gate is off, so
 * a leftover pause from when it was enabled should not latch either.
 *
 * Returns true when the caller should clear the active pause (`resolvedAt`).
 */
function solDailyDrawdownEnforced(input: {
  readonly solDailyDrawdownEnabled?: boolean | undefined;
  readonly maxSolDailyDrawdownPct?: number | undefined;
}): boolean {
  return (
    input.solDailyDrawdownEnabled === true &&
    input.maxSolDailyDrawdownPct != null &&
    Number.isFinite(input.maxSolDailyDrawdownPct) &&
    input.maxSolDailyDrawdownPct > 0
  );
}

function solResolutionBlockedByUnknown(input: DailyDrawdownAutoResolveInput): boolean {
  return (
    solDailyDrawdownEnforced(input) &&
    (input.solDailyDrawdownPct == null || !Number.isFinite(input.solDailyDrawdownPct))
  );
}

function usdDailyDrawdownResolved(input: DailyDrawdownAutoResolveInput): boolean {
  switch (input.mode) {
    case "shadow":
      return input.dailyDrawdownPct < input.maxDailyDrawdownPct;
    case "canary":
      return input.dailyDrawdownPct < input.maxDailyDrawdownPct;
    case "live":
    case "off":
      return input.dailyDrawdownPct < input.maxDailyDrawdownPct;
    default:
      throw new Error(`Unhandled autonomous token mode: ${String(input.mode)}`);
  }
}

export function shouldAutoResolveDailyDrawdownPause(input: DailyDrawdownAutoResolveInput): boolean {
  const solBreached = solDailyDrawdownBreached({
    enabled: input.solDailyDrawdownEnabled,
    drawdownPctSol: input.solDailyDrawdownPct,
    maxDrawdownPctSol: input.maxSolDailyDrawdownPct,
  });
  // While SOL enforcement is on, an unknown SOL drawdown is not proof that the
  // SOL side recovered — hold the latch until a known SOL drawdown is below
  // its limit (USD alone must not clear it).
  if (solResolutionBlockedByUnknown(input)) return false;
  if (input.maxDailyDrawdownPct <= 0) return !solBreached;
  return usdDailyDrawdownResolved(input) && !solBreached;
}

/** Computes the bounded retry timestamp for a settlement attempt. */
export function nextSettlementRetryAt(now: number, attempts: number): number {
  const exponent = Math.max(0, Math.min(attempts - 1, 30));
  // Cap at 30 minutes (issue #196): a sustained Jupiter rate-limit ban can
  // outlast the old 5-minute cap, so capped retries re-429ed forever AND
  // added quote pressure to the ban. The exponential ramp still retries
  // normal blips quickly (1s, 2s, 4s, ...); only long-running failures space
  // out to the cap.
  return now + Math.min(2 ** exponent * 1_000, 1_800_000);
}

/**
 * Age in ms of the oldest STUCK settlement job. `confirmed` and `terminal`
 * are final states: a dead-end terminal job (e.g. a failed rollback) must not
 * keep the `settlement_overdue` safety pause latched forever after
 * `prism resume` (issue #167). A job with a FUTURE `nextRetryAt` is also
 * excluded (issue #196): it is progressing per policy — the engine has
 * scheduled its retry (e.g. a rate-limited 429 backing off) — so it is not
 * "overdue" and must not halt trading while the retry waits. Only jobs with
 * NO scheduled retry (null or past `nextRetryAt`) are genuinely stuck.
 * Returns 0 when no stuck jobs remain.
 */
export function oldestActiveSettlementAgeMs(
  jobs: ReadonlyArray<SettlementJobRecord>,
  now: number,
  settlementMaxPendingMs?: number,
): number {
  return jobs
    .filter((job) => job.status !== "confirmed" && job.status !== "terminal")
    .filter((job) => isStuckSettlementJob(job, now, settlementMaxPendingMs))
    .reduce((oldest, job) => Math.max(oldest, now - job.createdAt), 0);
}

/**
 * True when a job is genuinely stuck (worth an operator signal).
 *
 * A FUTURE `nextRetryAt` normally means "progressing per policy, do not
 * halt trading" (issue #196: a rate-limited 429 backs off). But a transient
 * failure never terminalizes (`retryableJob`), so a permanent 429 keeps
 * scheduling retries forever and the job is past its own `expires_at` — it
 * can no longer legitimately settle, yet it still blocks nothing and reports
 * nothing. Counting it as stuck is what restores the `settlement_overdue`
 * signal; the position it belongs to is already closed with a NULL realized
 * PnL, which is exactly the state an operator must see.
 *
 * A job still inside its window with a scheduled retry stays excused, so the
 * #196 backoff case is unaffected.
 */
function isStuckSettlementJob(
  job: SettlementJobRecord,
  now: number,
  settlementMaxPendingMs: number | undefined,
): boolean {
  const retryExcused = job.nextRetryAt === null || job.nextRetryAt <= now;
  if (retryExcused) return true;
  // Explicit window wins (lets the caller drop the `expires_at` proxy);
  // otherwise `expires_at` is the same bound the job already carries.
  const windowMs = settlementMaxPendingMs ?? Math.max(0, job.expiresAt - job.createdAt);
  return now - job.createdAt > windowMs;
}

export type SettlementOverduePauseAction =
  | { readonly kind: "arm" }
  | { readonly kind: "resolve" }
  | { readonly kind: "none" };

export interface SettlementOverduePauseInput {
  /** Oldest STUCK settlement age (oldestActiveSettlementAgeMs). */
  readonly oldestStuckAgeMs: number;
  readonly settlementMaxPendingMs: number;
  /** Reason of the current pause row (SafetyPauseRecord.reason), or null when no pause exists. */
  readonly activePauseReason: string | null;
  /** True when no pause row exists or the existing one is resolved. */
  readonly activePauseResolved: boolean;
}

/**
 * Issue #166/#196: the cycle-level arm/resolve decision for the
 * `settlement_overdue` safety pause, extracted pure for unit coverage.
 *
 * - ARM when a genuinely stuck job (no scheduled retry) is older than the
 *   max-pending window and no ACTIVE pause exists.
 * - RESOLVE when the active `settlement_overdue` pause's trigger condition is
 *   gone (no stuck job remains) — mid-run recovery, not just restart.
 * - NONE otherwise; in particular a still-latched settlement_overdue pause
 *   with a stuck job stays latched, and other pause reasons are handled by
 *   their own paths.
 */
export function settlementOverduePauseAction(
  input: SettlementOverduePauseInput,
): SettlementOverduePauseAction {
  if (input.oldestStuckAgeMs > input.settlementMaxPendingMs && input.activePauseResolved) {
    return { kind: "arm" };
  }
  if (
    input.activePauseReason === "settlement_overdue" &&
    !input.activePauseResolved &&
    input.oldestStuckAgeMs <= input.settlementMaxPendingMs
  ) {
    return { kind: "resolve" };
  }
  return { kind: "none" };
}
