import { randomUUID } from "crypto";
import { Effect } from "effect";
import { SOL_MINT } from "./constants.js";
import { liveCloseCostsUsd } from "./fee-capture.js";
import { createLogger } from "./logger.js";
import {
  computeNetRealizedPnlUsd,
  computeRealizedPnlSol,
  hasMeasuredEntryOverhead,
} from "./pnl.js";
import { solDailyDrawdownBreached } from "./sol-equity.js";
import type { AdapterApi, DbApi, JsonValue, SwapQuote } from "./services.js";
import type {
  ActionType,
  AutonomousTokenMode,
  SafetyPauseRecord,
  SettlementJobRecord,
} from "./types.js";

const logger = createLogger("autonomous-runtime");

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
 * - `canary` — auto-clear at the day-boundary rollover, or as soon as the
 *   drawdown recovers below `MAX_DAILY_DRAWDOWN_PCT`.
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
      return input.dayRolledOver || input.dailyDrawdownPct < input.maxDailyDrawdownPct;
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

export interface SettlementProcessorInput {
  readonly adapter: AdapterApi;
  readonly db: DbApi;
  readonly jobs: ReadonlyArray<SettlementJobRecord>;
  readonly mode: AutonomousTokenMode;
  readonly now: number;
  readonly maxSwapSlippageBps: number;
  /**
   * Settlement sale-impact guard (AX-X): maximum tolerated quoted shortfall
   * vs the token leg's spot value, in percent (default config 5). A quote
   * shorting more than this sells only the largest probed prefix chunk
   * within the cap (down to a 1/8 dust floor) and leaves the remainder as a
   * fresh pending job. Absent = guard off (legacy callers keep the
   * single-sale behavior); the program always passes the validated config.
   */
  readonly settlementMaxImpactPct?: number;
  readonly settlementDustUsd?: number;
  /** Live close cost: per-transaction gas, USD (entry + exit = 2 txs). */
  readonly liveCloseTxCostUsd?: number;
  /** Live close cost: per-claim transaction cost, USD. */
  readonly liveClaimTxCostUsd?: number;
  /** SOL price (USD/SOL) at settlement finalize for the SOL-denominated
   *  realized twin (AX-R). Absent/0 → finalized SOL realized stays null. */
  readonly solPriceUsd?: number;
}

export interface DailyEquityBaselineScope {
  readonly walletAddress: string;
  readonly agentInstanceId: string;
}

export interface DailyEquityBaseline {
  readonly day: string;
  readonly equityUsd: number;
  /**
   * SOL-denominated twin of `equityUsd` (measured equity / live SOL price at
   * seed). Null/absent = unknown that day (no live SOL price or no SOL
   * realized sum at seed time) — never converted at the config fallback
   * price. Legacy persisted baselines load as null.
   */
  readonly equitySol?: number | null;
  /** Live SOL price (USD/SOL) at seed time; null/absent = unknown. */
  readonly solPriceUsd?: number | null;
}

/** Per-position USD contributions included in the baseline at seed time. */
export interface DailyBaselineSeedContributions {
  readonly day: string;
  readonly contributions: Readonly<Record<string, number>>;
}

/** Owner contract for the metadata keys of a scope's daily equity baseline. */
interface DailyBaselineKeys {
  readonly day: string;
  readonly equity: string;
  readonly equitySol: string;
  readonly solPriceUsd: string;
  readonly seedContributions: string;
}

function dailyBaselineKeys(scope: DailyEquityBaselineScope): DailyBaselineKeys {
  const prefix = `dailyBaseline:${encodeURIComponent(scope.walletAddress)}:${encodeURIComponent(scope.agentInstanceId)}`;
  return {
    day: `${prefix}:day`,
    equity: `${prefix}:equityUsd`,
    equitySol: `${prefix}:equitySol`,
    solPriceUsd: `${prefix}:solPriceUsd`,
    seedContributions: `${prefix}:seedContributions`,
  };
}

/** Parse a persisted SOL baseline figure; empty/invalid/non-positive = unknown. */
function parseBaselineSolFigure(raw: string | null, requirePositive: boolean): number | null {
  if (raw === null || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return requirePositive ? (value > 0 ? value : null) : value >= 0 ? value : null;
}

export function loadDailyEquityBaseline(
  db: Pick<DbApi, "getMetadata">,
  scope: DailyEquityBaselineScope,
): Effect.Effect<DailyEquityBaseline, never> {
  return Effect.gen(function* () {
    const keys = dailyBaselineKeys(scope);
    const day = yield* db.getMetadata(keys.day).pipe(Effect.catch(() => Effect.succeed(null)));
    const equity = yield* db
      .getMetadata(keys.equity)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const equityUsd = equity === null ? 0 : Number(equity);
    const equitySolRaw = yield* db
      .getMetadata(keys.equitySol)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const solPriceRaw = yield* db
      .getMetadata(keys.solPriceUsd)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return {
      day: day ?? "",
      equityUsd: Number.isFinite(equityUsd) && equityUsd >= 0 ? equityUsd : 0,
      equitySol: parseBaselineSolFigure(equitySolRaw, false),
      solPriceUsd: parseBaselineSolFigure(solPriceRaw, true),
    };
  });
}

interface PersistedSeedContributionEntry {
  readonly positionId: string;
  readonly usd: number;
}

interface RawSeedContributionEntry {
  readonly positionId?: unknown;
  readonly usd?: unknown;
}

interface RawSeedContributionsRecord {
  readonly day?: unknown;
  readonly entries?: unknown;
}

function parseSeedContributionEntry(
  item: RawSeedContributionEntry,
): PersistedSeedContributionEntry | null {
  const rawPositionId = item.positionId;
  const rawUsd = item.usd;
  if (Object.prototype.toString.call(rawPositionId) !== "[object String]") return null;
  if (Object.prototype.toString.call(rawUsd) !== "[object Number]") return null;
  // SAFETY: the [object String]/[object Number] guards above establish the primitive types.
  const positionId = rawPositionId as string;
  // SAFETY: the [object Number] guard above establishes a finite number after the checks below.
  const usd = rawUsd as number;
  if (!Number.isFinite(usd) || usd < 0) return null;
  return { positionId, usd };
}

function parseSeedContributions(raw: string | null): DailyBaselineSeedContributions | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: the [object Object] guard above establishes a plain object shape.
    const record = parsed as RawSeedContributionsRecord;
    if (Object.prototype.toString.call(record.day) !== "[object String]") return null;
    if (!Array.isArray(record.entries)) return null;
    // SAFETY: the [object String] guard above establishes a string day.
    const day = record.day as string;
    const contributions: Record<string, number> = {};
    for (const entry of record.entries) {
      if (Object.prototype.toString.call(entry) !== "[object Object]") continue;
      // SAFETY: the [object Object] guard above establishes a plain object shape.
      const parsedEntry = parseSeedContributionEntry(entry as RawSeedContributionEntry);
      if (parsedEntry !== null) contributions[parsedEntry.positionId] = parsedEntry.usd;
    }
    return { day, contributions };
  } catch {
    return null;
  }
}

export function loadDailyBaselineSeedContributions(
  db: Pick<DbApi, "getMetadata">,
  scope: DailyEquityBaselineScope,
): Effect.Effect<DailyBaselineSeedContributions | null, never> {
  const keys = dailyBaselineKeys(scope);
  return db.getMetadata(keys.seedContributions).pipe(
    Effect.map((raw) => parseSeedContributions(raw)),
    Effect.catch(() => Effect.succeed(null)),
  );
}

function serializeSeedContributions(seed: DailyBaselineSeedContributions): string {
  const entries: PersistedSeedContributionEntry[] = Object.entries(seed.contributions).map(
    ([positionId, usd]) => ({ positionId, usd }),
  );
  return JSON.stringify({ day: seed.day, entries });
}

export function persistDailyEquityBaseline(
  db: Pick<DbApi, "setMetadataBatch">,
  scope: DailyEquityBaselineScope,
  baseline: DailyEquityBaseline,
  seedContributions?: DailyBaselineSeedContributions,
): Effect.Effect<boolean, never> {
  const keys = dailyBaselineKeys(scope);
  const entries: Array<{ readonly key: string; readonly value: string }> = [
    { key: keys.day, value: baseline.day },
    { key: keys.equity, value: String(baseline.equityUsd) },
    // SOL twin is ALWAYS written (empty sentinel when unknown) so a previous
    // day's SOL baseline can never resurrect against a new day's USD
    // baseline after a rollover seed that could not price SOL.
    {
      key: keys.equitySol,
      value:
        baseline.equitySol != null && Number.isFinite(baseline.equitySol) && baseline.equitySol >= 0
          ? String(baseline.equitySol)
          : "",
    },
    {
      key: keys.solPriceUsd,
      value:
        baseline.solPriceUsd != null &&
        Number.isFinite(baseline.solPriceUsd) &&
        baseline.solPriceUsd > 0
          ? String(baseline.solPriceUsd)
          : "",
    },
  ];
  if (seedContributions !== undefined) {
    entries.push({
      key: keys.seedContributions,
      value: serializeSeedContributions(seedContributions),
    });
  }
  return db.setMetadataBatch(entries).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

export interface EmptyReapBaselineCorrection {
  readonly equityUsd: number;
  readonly adjusted: boolean;
}

/**
 * Baseline seed instant: the start of the baseline's UTC day, derived exactly
 * as the drawdown evaluator derives its day key (midnight UTC of that day).
 * Only a position whose timestamp predates this instant could have been in
 * the seeded equity.
 */
function baselineSeedInstantMs(baselineDay: string): number {
  return Date.parse(`${baselineDay}T00:00:00.000Z`);
}

function wasPresentAtBaselineSeed(positionTimestampMs: number, baselineDay: string): boolean {
  const seedMs = baselineSeedInstantMs(baselineDay);
  return (
    Number.isFinite(positionTimestampMs) && Number.isFinite(seedMs) && positionTimestampMs < seedMs
  );
}

/**
 * Excludes a reaped phantom mark from the daily drawdown baseline. A
 * zero-liquidity position's heuristic mark was seeded into the baseline at
 * rollover but never existed as wallet equity, so removing it at reap must
 * not register as drawdown. Applies ONLY to empty-reap closes on the
 * baseline's own UTC day for a position that predates the baseline seed
 * instant (start of that UTC day) — positions entered or adopted after the
 * seed were never in the seeded equity, so their marks must not be
 * subtracted (their funded closes still flow through realized PnL).
 * Funded closes keep the baseline untouched so genuine losses still count.
 * The entry-side zero-fill reap books no position row, so it never enters a
 * baseline and needs no correction.
 */
export function applyEmptyReapBaselineCorrection(input: {
  readonly baselineDay: string;
  readonly baselineEquityUsd: number;
  readonly reapDay: string;
  readonly reapMarkUsd: number;
  readonly isEmptyReap: boolean;
  readonly positionTimestampMs: number;
  /**
   * Seed-time contribution from persisted seed contributions. When present,
   * subtract this saved contribution instead of the latest reap mark (the
   * fallback mark may have changed during the day). The timestamp guard only
   * governs the legacy no-contribution fallback.
   */
  readonly seededContributionUsd?: number | undefined;
}): EmptyReapBaselineCorrection {
  const unchanged: EmptyReapBaselineCorrection = {
    equityUsd: input.baselineEquityUsd,
    adjusted: false,
  };
  if (!input.isEmptyReap || input.baselineDay !== input.reapDay) return unchanged;
  const hasSeededContribution = input.seededContributionUsd !== undefined;
  if (
    !hasSeededContribution &&
    !wasPresentAtBaselineSeed(input.positionTimestampMs, input.baselineDay)
  ) {
    return unchanged;
  }
  const mark = hasSeededContribution ? input.seededContributionUsd : input.reapMarkUsd;
  if (mark === undefined || !Number.isFinite(mark) || mark <= 0) return unchanged;
  const baseline = Number.isFinite(input.baselineEquityUsd)
    ? Math.max(input.baselineEquityUsd, 0)
    : 0;
  return { equityUsd: Math.max(baseline - mark, 0), adjusted: true };
}

function atomicUsd(amountAtomic: bigint, decimals: number, priceUsd: number): number {
  const scale = 10n ** BigInt(decimals);
  const whole = amountAtomic / scale;
  const remainder = amountAtomic % scale;
  return (Number(whole) + Number(remainder) / Number(scale)) * priceUsd;
}

/**
 * Issue #166: classifies a settlement failure as transient (retryable) vs
 * definitively terminal. HTTP 408/425/429/5xx from the quote/swap API and
 * network-level failures (timeouts, resets, DNS, aborts, unavailable price
 * reads) are transient by definition — a rate limit clears, a connection
 * recovers, a price feed returns. Anything else (insufficient funds, invalid
 * params, malformed payloads) will not fix itself by retrying.
 */
const TRANSIENT_HTTP_STATUS =
  /(?:failed|HTTP):?\s*(408|425|429|5\d{2})\b|HTTP\/\d(?:\.\d)?\s+(408|425|429|5\d{2})\b|status code (408|425|429|5\d{2})\b/i;
const TRANSIENT_NETWORK =
  /fetch failed|timeout|timed out|timedout|aborted|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|connection refused|connection reset|network error|too many requests|stale_quote|quote age \d+ms is invalid|circuit breaker (?:is )?open|all rpc provider circuits are open|no (?:eligible|available) rpc endpoint|all rpc endpoints (?:are )?(?:open|parked|unavailable)|sol price unavailable|token prices? unavailable|price read (?:failed|unavailable)/i;

/**
 * Nested `cause` messages. Effect wraps a rejected `tryPromise` in an
 * `UnknownError` whose own message is "An error occurred in Effect.tryPromise";
 * the network text (`fetch failed`, abort) lives only on the cause. Reading
 * the cause chain keeps that failure retryable instead of terminalizing an
 * unexpired settlement.
 */
function settlementCauseMessages<T>(error: T): string[] {
  const messages: string[] = [];
  let cause: unknown = error instanceof Error ? error.cause : undefined;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth += 1) {
    messages.push(cause.message);
    cause = cause.cause;
  }
  return messages;
}

export function isTransientSettlementError<T>(error: T): boolean {
  const primary = error instanceof Error ? error.message : String(error);
  const message = [primary, ...settlementCauseMessages(error)].join(" | ");
  // Anchored to HTTP-status context — a bare \b\d{3}\b would classify
  // deterministic messages like "need 500 lamports" as transient and retry
  // them forever instead of terminalizing.
  return TRANSIENT_HTTP_STATUS.test(message) || TRANSIENT_NETWORK.test(message);
}

function ambiguousPreparedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
  attempts: number,
  expired: boolean,
): SettlementJobRecord {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...job,
    status: expired ? "terminal" : "prepared",
    attempts,
    nextRetryAt: expired ? null : nextSettlementRetryAt(now, attempts),
    error: expired
      ? `${message} — reconciliation expired; terminal`
      : `${message} — reconciliation required (prepared settlement has no signature; not re-quoting)`,
    updatedAt: now,
  };
}

function terminalFailedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
  attempts: number,
): SettlementJobRecord {
  return {
    ...job,
    status: "terminal",
    attempts,
    nextRetryAt: null,
    error: error instanceof Error ? error.message : String(error),
    updatedAt: now,
  };
}

function transientFailedJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
  attempts: number,
  expired: boolean,
): SettlementJobRecord {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...job,
    status: expired ? "terminal" : "retryable",
    attempts,
    nextRetryAt: expired ? null : nextSettlementRetryAt(now, attempts),
    error: expired ? `${message} — expired during outage; terminal` : message,
    updatedAt: now,
  };
}

function retryableJob<T>(job: SettlementJobRecord, now: number, error: T): SettlementJobRecord {
  const attempts = job.attempts + 1;
  const expired = now >= job.expiresAt;
  // A `prepared` job with no signature is DURABLE AMBIGUOUS: a crash (or a
  // persist failure) may have happened between prepare and broadcast, so
  // re-quoting risks selling the same tokens twice. Never flip it back to
  // `retryable`; keep `prepared` (with backoff) until expiry terminalizes it
  // for operator reconciliation.
  if (job.status === "prepared" && job.txSignature === null) {
    return ambiguousPreparedJob(job, now, error, attempts, expired);
  }
  // Deterministic non-transient failures (insufficient funds, invalid params,
  // malformed payloads) will not fix themselves by retrying — terminalize them
  // cleanly instead of retrying/reviving forever. Transient failures (rate
  // limits, network blips) retry unbounded WITHIN the max-pending window;
  // expiry bounds every path.
  if (!isTransientSettlementError(error)) {
    return terminalFailedJob(job, now, error, attempts);
  }
  return transientFailedJob(job, now, error, attempts, expired);
}

function reconciliationJob<T>(
  job: SettlementJobRecord,
  now: number,
  error: T,
): SettlementJobRecord {
  // Like retryableJob/retainSubmittedSettlement, the max-pending window is a
  // hard bound: a broadcast whose output evidence never materializes must
  // terminalize at expiry instead of looping prepared forever (observed
  // live: one job at 3,004 attempts over 210h, permanently re-arming the
  // settlement_overdue pause). Terminal here means "unprovable in-window —
  // operator reconciles from chain", never a silent success.
  const expired = now >= job.expiresAt;
  const message = error instanceof Error ? error.message : String(error);
  return {
    ...job,
    status: expired ? "terminal" : "prepared",
    attempts: job.attempts + 1,
    nextRetryAt: null,
    error: expired ? `${message} — reconciliation expired; terminal` : message,
    updatedAt: now,
  };
}

/** Narrowed swap operations for the settlement fresh-submit path. */
interface SettlementSwapOps {
  readonly quoteSwap: NonNullable<AdapterApi["quoteSwap"]>;
  readonly prepareSwap: NonNullable<AdapterApi["prepareSwap"]>;
  readonly simulateSwap: NonNullable<AdapterApi["simulateSwap"]>;
  readonly submitSwap: NonNullable<AdapterApi["submitSwap"]>;
}

/**
 * Retains a broadcast settlement that reads `not_found` on chain.
 * A broadcast settlement recovered after a confirmation/RPC failure
 * can transiently read `not_found` before the original signature
 * becomes visible. Treating that like a definitive failure re-quotes
 * and resubmits the FULL token amount — if the first transaction
 * later lands (and the wallet has pre-existing balance), the tokens
 * are sold twice. Retain the submitted state with the signature so
 * the next retry re-queries the status instead of rearming
 * submission. Once the job's max-pending window is definitively
 * past, the transaction can no longer land: terminalize it like any
 * other unrecoverable settlement so it stops retrying.
 */
function retainSubmittedSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): SettlementJobRecord {
  const attempts = job.attempts + 1;
  const expired = input.now >= job.expiresAt;
  return {
    ...job,
    status: expired ? ("terminal" as const) : ("submitted" as const),
    attempts,
    nextRetryAt: expired ? null : nextSettlementRetryAt(input.now, attempts),
    error: expired
      ? "Swap signature not found until expiry — requires operator reconciliation"
      : job.error,
    updatedAt: input.now,
  };
}

/** Confirms a broadcast settlement from on-chain swap-output evidence. */
function confirmFromSwapEvidence(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  txSignature: string,
): Effect.Effect<SettlementJobRecord | null, Error> {
  const getOutput = input.adapter.getConfirmedSwapOutput;
  if (!getOutput) return Effect.succeed(null);
  return Effect.gen(function* () {
    const evidence = yield* getOutput(txSignature);
    if (!evidence || evidence.outputAtomic <= 0n) return null;
    const prices = yield* input.adapter.getTokenPrices([SOL_MINT]);
    const solPriceUsd = prices[SOL_MINT] ?? 0;
    if (!(solPriceUsd > 0)) {
      // Retain the observed output on the job: the proceeds are KNOWN even
      // while unpriceable, and a later retry (or the terminal record) must
      // not lose them. The execution fee is re-derivable from evidence.
      return reconciliationJob(
        { ...job, confirmedOutputAtomic: evidence.outputAtomic.toString() },
        input.now,
        new Error("Confirmed swap output found but SOL price unavailable for USD conversion"),
      );
    }
    return {
      ...job,
      status: "confirmed" as const,
      confirmedOutputAtomic: evidence.outputAtomic.toString(),
      outputUsd: atomicUsd(evidence.outputAtomic, 9, solPriceUsd),
      executionCostUsd: atomicUsd(evidence.feeAtomic, 9, solPriceUsd),
      nextRetryAt: null,
      error: null,
      updatedAt: input.now,
    };
  });
}

/** Confirms a finalized broadcast settlement, via stored fields or fresh evidence. */
function confirmBroadcastSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  txSignature: string,
): Effect.Effect<SettlementJobRecord, Error> {
  return Effect.gen(function* () {
    if (
      job.confirmedOutputAtomic !== null &&
      job.outputUsd !== null &&
      job.executionCostUsd !== null
    ) {
      return {
        ...job,
        status: "confirmed" as const,
        nextRetryAt: null,
        error: null,
        updatedAt: input.now,
      };
    }
    const confirmed = yield* confirmFromSwapEvidence(input, job, txSignature);
    if (confirmed) return confirmed;
    return reconciliationJob(
      job,
      input.now,
      new Error("Confirmed swap output evidence unavailable"),
    );
  });
}

/**
 * Resolves an already-broadcast settlement swap via its on-chain status.
 * Returns the updated job when the status is decisive, or null when a fresh
 * swap must be submitted (the transaction definitively failed on chain).
 */
function resolveBroadcastSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<SettlementJobRecord | null, Error> {
  if (!job.txSignature) return Effect.succeed(null);
  const getStatus = input.adapter.getSwapStatus;
  if (!getStatus) return Effect.succeed(null);
  return Effect.gen(function* () {
    const txSignature = job.txSignature;
    if (!txSignature) return null;
    const status = yield* getStatus(txSignature);
    if (status.state === "confirmed" || status.state === "finalized") {
      return yield* confirmBroadcastSettlement(input, job, txSignature);
    }
    if (status.state === "processed") {
      return {
        ...job,
        status: "submitted" as const,
        nextRetryAt: nextSettlementRetryAt(input.now, job.attempts + 1),
        updatedAt: input.now,
      };
    }
    if (status.state === "not_found") return retainSubmittedSettlement(input, job);
    // status.state === "failed": the transaction definitively failed on
    // chain — fall through and submit a fresh swap.
    return null;
  });
}

/**
 * Reconciles the sell amount with the LIVE wallet balance.
 * The job amount is fixed at creation, but a concurrent entry can consume
 * part of the wallet — quoting the stale amount makes the swap simulation
 * fail with insufficient balance. Clamps to what the wallet actually holds;
 * a failed balance read fails open (keeps the job amount — the simulation
 * still catches genuine insufficiency).
 */
function clampSettlementToWalletBalance(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
): Effect.Effect<bigint, never> {
  const reader =
    job.tokenMint === SOL_MINT ? input.adapter.getNativeSolBalance : input.adapter.getTokenBalance;
  // Guard for partial adapters (mirrors the sweep's optional-method
  // checks): a missing balance reader fails open — keep the job
  // amount; the simulation still catches genuine insufficiency.
  if (Object.prototype.toString.call(reader) !== "[object Function]") {
    return Effect.succeed(amountAtomic);
  }
  return reader.call(input.adapter, job.tokenMint).pipe(
    Effect.catch(() => Effect.succeed(null)),
    Effect.map((balance) => (balance === null || balance >= amountAtomic ? amountAtomic : balance)),
  );
}

/**
 * Dust settlement shortcut. Returns the dust-confirmed job when the amount
 * is below the sweep cutoff (or unpriceable inside a synthetic group),
 * or null when the job must proceed to the quote path.
 */
function dustSettlementRecord(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  inputDecimals: number,
  inputPriceUsd: number,
): SettlementJobRecord | null {
  const settlementDustUsd = input.settlementDustUsd ?? 0;
  // Priceable sub-dust stays put (pre-existing policy): the value is
  // known and below the sweep cutoff, so it is recorded as recovered.
  if (settlementDustUsd > 0 && inputPriceUsd > 0) {
    const inputUsd = atomicUsd(amountAtomic, inputDecimals, inputPriceUsd);
    if (inputUsd < settlementDustUsd) {
      return {
        ...job,
        status: "confirmed" as const,
        attempts: job.attempts + 1,
        nextRetryAt: null,
        confirmedOutputAtomic: amountAtomic.toString(),
        outputUsd: inputUsd,
        executionCostUsd: 0,
        error: "settlement dust skipped",
        updatedAt: input.now,
      };
    }
  }
  // Issue #183: the dust skip covers unpriceable tokens too (value
  // unknown ⇒ $0) — quoting an unquotable mint returns a definitive 400
  // (no route) and previously re-queued the job forever. Confirmed ONLY
  // for synthetic settlement groups (orphan:/rollback: — no position row
  // to finalize): a real position's sweep job (EXIT residues/rewards)
  // must not be dust-confirmed, because finalizing its group would book
  // a full PnL loss while the tokens still sit in the wallet.
  const syntheticSettlementGroup =
    job.positionId.startsWith("orphan:") || job.positionId.startsWith("rollback:");
  if (settlementDustUsd > 0 && syntheticSettlementGroup && inputPriceUsd <= 0) {
    return {
      ...job,
      status: "confirmed" as const,
      attempts: job.attempts + 1,
      nextRetryAt: null,
      confirmedOutputAtomic: amountAtomic.toString(),
      outputUsd: atomicUsd(amountAtomic, inputDecimals, inputPriceUsd),
      executionCostUsd: 0,
      error: "settlement dust skipped (no USD price)",
      updatedAt: input.now,
    };
  }
  return null;
}

/** Fresh-submit path prerequisites: all four generic swap operations must exist. */
function requireSettlementSwapOps(
  adapter: SettlementProcessorInput["adapter"],
): Effect.Effect<SettlementSwapOps, Error> {
  return Effect.gen(function* () {
    const ops: SettlementSwapOps | null =
      adapter.quoteSwap && adapter.prepareSwap && adapter.simulateSwap && adapter.submitSwap
        ? {
            quoteSwap: adapter.quoteSwap,
            prepareSwap: adapter.prepareSwap,
            simulateSwap: adapter.simulateSwap,
            submitSwap: adapter.submitSwap,
          }
        : null;
    if (!ops) {
      return yield* Effect.fail(new Error("Generic settlement swap operations unavailable"));
    }
    return ops;
  });
}

/** Jobs that need no further work: terminal rows, future-retry rows, and fully-recorded confirmed rows. */
function isSkippableSettlementJob(job: SettlementJobRecord, now: number): boolean {
  if (job.status === "terminal") return true;
  if (job.nextRetryAt !== null && job.nextRetryAt > now) return true;
  return (
    job.status === "confirmed" &&
    job.chunkRemainderAtomic == null &&
    job.confirmedOutputAtomic !== null &&
    job.outputUsd !== null &&
    job.executionCostUsd !== null
  );
}

/**
 * Retries queueing the remainder of a chunked sale whose first persist failed.
 * Until the remainder job is durably queued the parent job stays unconfirmed,
 * so the settlement group can never finalize partial proceeds and leave the
 * remainder to an unattributed orphan sweep.
 */
function retryPendingChunkRemainder(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<SettlementJobRecord, never> {
  return Effect.gen(function* () {
    const marker = job.chunkRemainderAtomic;
    if (marker === null || marker === undefined) return job;
    let remainderAtomic: bigint;
    try {
      remainderAtomic = BigInt(marker);
    } catch {
      return {
        ...job,
        status: "terminal" as const,
        nextRetryAt: null,
        chunkRemainderAtomic: null,
        error: `Invalid chunk remainder marker: ${String(marker)} — requires operator reconciliation`,
        updatedAt: input.now,
      };
    }
    const remainder = buildSettlementRemainderJob(job, remainderAtomic, input.now);
    const queued = yield* input.db.saveSettlementJob(remainder).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        logger.warn(
          "[settlement-impact-chunk] remainder persist retry failed; holding group unconfirmed",
          {
            jobId: job.id,
            remainderJobId: remainder.id,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return Effect.succeed(false);
      }),
    );
    if (!queued) {
      return {
        ...job,
        attempts: job.attempts + 1,
        nextRetryAt: nextSettlementRetryAt(input.now, job.attempts + 1),
        updatedAt: input.now,
      };
    }
    return {
      ...job,
      status: "confirmed" as const,
      nextRetryAt: null,
      chunkRemainderAtomic: null,
      error: null,
      updatedAt: input.now,
    };
  });
}

/** Terminal/exhausted and SOL fast-path results for the fresh-settlement path; null means continue to quoting. */
function earlySettlementResult(
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  now: number,
): SettlementJobRecord | null {
  if (amountAtomic <= 0n) {
    return {
      ...job,
      status: "terminal" as const,
      attempts: job.attempts + 1,
      nextRetryAt: null,
      error:
        "Settlement amount exhausted — wallet holds no balance of the mint (concurrent activity consumed it)",
      updatedAt: now,
    };
  }
  if (job.tokenMint === SOL_MINT) {
    return {
      ...job,
      status: "confirmed" as const,
      confirmedOutputAtomic: amountAtomic.toString(),
      outputUsd: atomicUsd(amountAtomic, 9, solPriceUsd),
      executionCostUsd: 0,
      attempts: job.attempts + 1,
      nextRetryAt: null,
      error: null,
      updatedAt: now,
    };
  }
  return null;
}

/** Builds the confirmed record from measured SOL balance-delta evidence. */
function buildConfirmedSettlement(
  job: SettlementJobRecord,
  amountAtomic: bigint,
  confirmedOutputAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
  signature: string,
  now: number,
): SettlementJobRecord {
  const outputUsd = atomicUsd(confirmedOutputAtomic, 9, solPriceUsd);
  const realizedInputUsd =
    inputPriceUsd > 0 ? atomicUsd(amountAtomic, inputDecimals, inputPriceUsd) : outputUsd;
  return {
    ...job,
    status: "confirmed" as const,
    attempts: job.attempts + 1,
    nextRetryAt: null,
    txSignature: signature,
    confirmedOutputAtomic: confirmedOutputAtomic.toString(),
    outputUsd,
    executionCostUsd: Math.max(0, realizedInputUsd - outputUsd),
    error: null,
    updatedAt: now,
  };
}

/**
 * Quoted shortfall of a settlement sale vs the input leg's spot value, as a
 * fraction (0.157 = the 2026-12-14 WEIGHTS field case: $29.73 spot quoted
 * $25.06). Jupiter's own `priceImpactBps` is NOT this number — the adapter
 * already caps reported impact at 100bps, yet the field sale shorted 15.7%
 * vs the token-price spot (Jupiter's route mid ≠ price-API spot on thin
 * books), so the guard compares quoted SOL out against spot directly.
 * An unpriceable leg (spot ≤ 0) or degenerate inputs read 0 — the guard is
 * blind there and the caller fails open to the plain full sale.
 */
export function settlementQuoteShortfallPct(input: {
  readonly amountAtomic: bigint;
  readonly decimals: number;
  readonly inputPriceUsd: number;
  readonly outAmountAtomic: bigint;
  readonly solPriceUsd: number;
}): number {
  if (!(input.inputPriceUsd > 0) || !(input.solPriceUsd > 0)) return 0;
  const spotUsd = atomicUsd(input.amountAtomic, input.decimals, input.inputPriceUsd);
  if (!(spotUsd > 0) || !Number.isFinite(spotUsd)) return 0;
  const quotedUsd = atomicUsd(input.outAmountAtomic, 9, input.solPriceUsd);
  if (!Number.isFinite(quotedUsd)) return 0;
  return Math.max(0, (spotUsd - quotedUsd) / spotUsd);
}

/** Probe divisors after the full quote: 1/2, 1/4, then the 1/8 dust floor. */
export const SETTLEMENT_IMPACT_PROBE_DIVISORS = [2, 4, 8] as const;

/** Dyadic probe chunk: floor-division of the sale amount (`amount / divisor`). */
export function settlementProbeChunk(amountAtomic: bigint, divisor: number): bigint {
  return amountAtomic / BigInt(divisor);
}

/** Re-queued remainder after a dyadic chunk; `chunk + remainder === amount`. */
export function settlementProbeRemainder(amountAtomic: bigint, chunkAtomic: bigint): bigint {
  return amountAtomic - chunkAtomic;
}

/** Guard threshold in percent, or null when the guard is off for this caller. */
function settlementImpactThresholdPct(input: SettlementProcessorInput): number | null {
  const raw = input.settlementMaxImpactPct;
  if (raw === undefined || !Number.isFinite(raw)) return null;
  return Math.min(100, Math.max(0, raw));
}

interface SettlementSaleProbe {
  readonly chunkAtomic: bigint;
  readonly quote: SwapQuote;
  readonly partial: boolean;
}

type QuoteAttempt = { readonly quote: SwapQuote } | { readonly error: Error };

function trySettlementQuote(
  ops: SettlementSwapOps,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  slippageBps: number,
): Effect.Effect<QuoteAttempt, never> {
  return ops
    .quoteSwap({ inputMint: job.tokenMint, outputMint: SOL_MINT, amountAtomic, slippageBps })
    .pipe(
      Effect.map((quote): QuoteAttempt => ({ quote })),
      Effect.catch((error): Effect.Effect<QuoteAttempt, never> =>
        Effect.succeed({ error: error instanceof Error ? error : new Error(String(error)) }),
      ),
    );
}

/**
 * Resolves WHICH amount of a settlement sale to submit this cycle. With the
 * guard on and a priceable spot leg: quote the full amount; while its
 * shortfall exceeds the cap, probe dyadic prefixes (½, ¼, ⅛ — at most three
 * extra quotes) and take the largest within the cap. A probe whose quote
 * FAILS (e.g. the adapter's reported-impact cap on the full size) counts as
 * breaching and steps down. If even the ⅛ floor breaches, its quote is used
 * anyway (dust floor: progress every cycle, bounded by the job expiry)
 * rather than stranding the tokens. When every quote fails, the last error
 * propagates (the caller maps it to the existing retryable semantics — a
 * pinned fail-closed on unquotable sizes, amounts untouched).
 */
/** A dyadic probe chunk is usable only when it strictly shrinks the sale. */
export function isUsableProbeChunk(
  chunkAtomic: bigint,
  amountAtomic: bigint,
  previous: bigint,
): boolean {
  return chunkAtomic > 0n && chunkAtomic < amountAtomic && chunkAtomic !== previous;
}

/**
 * Full-size resolution: the sale settles at full amount when the guard is
 * off, the spot leg is unpriceable (guard blind — fail open to today's
 * sale), or the full quote is within the cap. Returns null when a full
 * quote exists only as a breaching/failing attempt and dyadic probes must
 * run; `initialError` carries the full attempt's error for that path.
 */
interface FullSizeProbeResolution {
  readonly probe: SettlementSaleProbe | null;
  readonly initialError: Error | null;
  readonly mustFail: boolean;
}

function fullSizeSaleProbe(
  threshold: number | null,
  inputPriceUsd: number,
  amountAtomic: bigint,
  full: QuoteAttempt,
  shortfallOf: (chunkAtomic: bigint, quote: SwapQuote) => number,
  cap: number,
): FullSizeProbeResolution {
  if (threshold === null || threshold >= 100 || inputPriceUsd <= 0) {
    if ("error" in full) return { probe: null, initialError: full.error, mustFail: true };
    return {
      probe: { chunkAtomic: amountAtomic, quote: full.quote, partial: false },
      initialError: null,
      mustFail: false,
    };
  }
  if ("quote" in full && shortfallOf(amountAtomic, full.quote) <= cap) {
    return {
      probe: { chunkAtomic: amountAtomic, quote: full.quote, partial: false },
      initialError: null,
      mustFail: false,
    };
  }
  return {
    probe: null,
    initialError: "error" in full ? full.error : null,
    mustFail: false,
  };
}

/** Dyadic prefix probes (½, ¼, ⅛): largest within-cap chunk, else the
 *  smallest breaching-but-quotable probe as the dust floor, else fail. */
function dyadicSaleProbe(
  input: SettlementProcessorInput,
  ops: SettlementSwapOps,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  cap: number,
  initialError: Error | null,
  shortfallOf: (chunkAtomic: bigint, quote: SwapQuote) => number,
): Effect.Effect<SettlementSaleProbe, Error> {
  return Effect.gen(function* () {
    let lastError: Error | null = initialError;
    let floorProbe: SettlementSaleProbe | null = null;
    let previousChunk = amountAtomic;
    for (const divisor of SETTLEMENT_IMPACT_PROBE_DIVISORS) {
      const chunkAtomic = settlementProbeChunk(amountAtomic, divisor);
      if (!isUsableProbeChunk(chunkAtomic, amountAtomic, previousChunk)) continue;
      previousChunk = chunkAtomic;
      const attempt = yield* trySettlementQuote(ops, job, chunkAtomic, input.maxSwapSlippageBps);
      if ("error" in attempt) {
        lastError = attempt.error;
        continue;
      }
      if (shortfallOf(chunkAtomic, attempt.quote) <= cap) {
        return { chunkAtomic, quote: attempt.quote, partial: true };
      }
      // Breaching but quotable: remember the SMALLEST such probe as the
      // dust-floor sale (chunk and quote stay paired by construction).
      floorProbe = { chunkAtomic, quote: attempt.quote, partial: true };
    }
    if (floorProbe !== null) return floorProbe;
    return yield* Effect.fail(lastError ?? new Error("Settlement sale quote failed"));
  });
}

function resolveSettlementSaleChunk(
  input: SettlementProcessorInput,
  ops: SettlementSwapOps,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
): Effect.Effect<SettlementSaleProbe, Error> {
  return Effect.gen(function* () {
    const shortfallOf = (chunkAtomic: bigint, quote: SwapQuote): number =>
      settlementQuoteShortfallPct({
        amountAtomic: chunkAtomic,
        decimals: inputDecimals,
        inputPriceUsd,
        outAmountAtomic: quote.outAmountAtomic,
        solPriceUsd,
      });
    const threshold = settlementImpactThresholdPct(input);
    const full = yield* trySettlementQuote(ops, job, amountAtomic, input.maxSwapSlippageBps);
    const resolved = fullSizeSaleProbe(
      threshold,
      inputPriceUsd,
      amountAtomic,
      full,
      shortfallOf,
      (threshold ?? 0) / 100,
    );
    if (resolved.probe !== null) return resolved.probe;
    if (resolved.mustFail) {
      return yield* Effect.fail(resolved.initialError ?? new Error("Settlement sale quote failed"));
    }
    return yield* dyadicSaleProbe(
      input,
      ops,
      job,
      amountAtomic,
      (threshold ?? 0) / 100,
      resolved.initialError,
      shortfallOf,
    );
  });
}

/**
 * Builds the pending remainder job for a chunked impact-guarded sale. The id
 * is deterministic (`<jobId>:remainder`) so a retry after a partial
 * persistence failure upserts the same row instead of double-queuing.
 */
function buildSettlementRemainderJob(
  job: SettlementJobRecord,
  remainderAtomic: bigint,
  now: number,
): SettlementJobRecord {
  return {
    ...job,
    id: `${job.id}:remainder`,
    amountAtomic: remainderAtomic.toString(),
    status: "pending",
    attempts: job.attempts + 1,
    nextRetryAt: now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    chunkRemainderAtomic: null,
    error: "settlement impact chunk sold; remainder pending",
    updatedAt: now,
  };
}

/**
 * Queues the unsold remainder of a chunked impact-guarded sale as a fresh
 * pending job on the same position/expiry, to be re-probed next cycle. Saved
 * only AFTER the chunk's confirmed output delta is known, so a broadcast
 * failure path never double-queues amounts. Returns false when persistence
 * failed: the caller then keeps the parent job unconfirmed with the raw
 * remainder marker instead of finalizing a partial group.
 */
function queueSettlementChunkRemainder(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  sale: SettlementSaleProbe,
): Effect.Effect<boolean, never> {
  const remainderAtomic = settlementProbeRemainder(amountAtomic, sale.chunkAtomic);
  const remainder = buildSettlementRemainderJob(job, remainderAtomic, input.now);
  logger.info("[settlement-impact-chunk] partial sale within impact cap; remainder re-queued", {
    jobId: job.id,
    positionId: job.positionId,
    chunkAtomic: sale.chunkAtomic.toString(),
    remainderAtomic: remainderAtomic.toString(),
  });
  return input.db.saveSettlementJob(remainder).pipe(
    Effect.as(true),
    Effect.catch((error) => {
      logger.warn(
        "[settlement-impact-chunk] remainder persist failed; holding group unconfirmed for retry",
        {
          jobId: job.id,
          remainderJobId: remainder.id,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return Effect.succeed(false);
    }),
  );
}

/**
 * Fresh quote→simulate→submit path for one settlement job. Pre-submit failures
 * propagate as errors (the caller maps them to retryable); once the swap is
 * broadcast, failures map to reconciliation state carrying the signature.
 */
function quoteAndSubmitSettlement(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
  amountAtomic: bigint,
  solPriceUsd: number,
  inputDecimals: number,
  inputPriceUsd: number,
): Effect.Effect<SettlementJobRecord, Error> {
  return Effect.gen(function* () {
    const ops = yield* requireSettlementSwapOps(input.adapter);
    const sale = yield* resolveSettlementSaleChunk(
      input,
      ops,
      job,
      amountAtomic,
      solPriceUsd,
      inputDecimals,
      inputPriceUsd,
    );
    const quote = sale.quote;
    const prepared = yield* ops.prepareSwap(quote);
    yield* ops.simulateSwap(prepared);
    const nativeBefore = yield* input.adapter.getNativeSolBalance();
    yield* input.db.saveSettlementJob({
      ...job,
      status: "prepared",
      attempts: job.attempts + 1,
      confirmedOutputAtomic: null,
      outputUsd: null,
      executionCostUsd: null,
      updatedAt: input.now,
    });
    let submitted = false;
    let capturedSignature: string | null = null;
    let capturedConfirmedOutputAtomic = 0n;
    return yield* Effect.gen(function* () {
      const signature = yield* ops.submitSwap(prepared, (broadcastSignature) => {
        submitted = true;
        capturedSignature = broadcastSignature;
        return input.db.saveSettlementJob({
          ...job,
          status: "submitted",
          attempts: job.attempts + 1,
          nextRetryAt: nextSettlementRetryAt(input.now, job.attempts + 1),
          txSignature: broadcastSignature,
          updatedAt: input.now,
        });
      });
      submitted = true;
      capturedSignature = signature;
      const nativeAfter = yield* input.adapter.getNativeSolBalance();
      const confirmedOutputAtomic = nativeAfter > nativeBefore ? nativeAfter - nativeBefore : 0n;
      capturedConfirmedOutputAtomic = confirmedOutputAtomic;
      if (confirmedOutputAtomic <= 0n) {
        return yield* Effect.fail(new Error("Settlement output balance delta unavailable"));
      }
      const confirmed = buildConfirmedSettlement(
        job,
        sale.chunkAtomic,
        confirmedOutputAtomic,
        solPriceUsd,
        inputDecimals,
        inputPriceUsd,
        signature,
        input.now,
      );
      if (sale.partial && sale.chunkAtomic < amountAtomic) {
        const queued = yield* queueSettlementChunkRemainder(input, job, amountAtomic, sale);
        if (!queued) {
          return {
            ...confirmed,
            status: "retryable" as const,
            nextRetryAt: nextSettlementRetryAt(input.now, confirmed.attempts),
            chunkRemainderAtomic: settlementProbeRemainder(
              amountAtomic,
              sale.chunkAtomic,
            ).toString(),
            error: "settlement chunk remainder persist failed — group held unconfirmed for retry",
            updatedAt: input.now,
          };
        }
      }
      return confirmed;
    }).pipe(
      Effect.catch((error) =>
        submitted
          ? Effect.succeed(
              reconciliationJob(
                {
                  ...job,
                  txSignature: capturedSignature ?? job.txSignature,
                  confirmedOutputAtomic: capturedConfirmedOutputAtomic.toString(),
                },
                input.now,
                error,
              ),
            )
          : Effect.fail(error),
      ),
    );
  });
}

/** Processes one settlement job through broadcast-resolution or a fresh submit; null when persistence failed. */
function processOneSettlementJob(
  input: SettlementProcessorInput,
  job: SettlementJobRecord,
): Effect.Effect<SettlementJobRecord | null, never> {
  return Effect.gen(function* () {
    if (job.chunkRemainderAtomic != null && job.status !== "confirmed") {
      const retried = yield* retryPendingChunkRemainder(input, job);
      const persisted = yield* input.db.saveSettlementJob(retried).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      return persisted ? retried : null;
    }
    if (isSkippableSettlementJob(job, input.now)) return job;
    const result = yield* Effect.gen(function* () {
      const broadcast = yield* resolveBroadcastSettlement(input, job);
      if (broadcast) return broadcast;
      if (job.status === "prepared" && job.txSignature === null) {
        return yield* Effect.fail(
          new Error("Prepared settlement requires operator reconciliation"),
        );
      }
      let amountAtomic = BigInt(job.amountAtomic);
      const prices = yield* input.adapter.getTokenPrices([job.tokenMint, SOL_MINT]);
      const solPriceUsd = prices[SOL_MINT] ?? 0;
      if (!(solPriceUsd > 0)) return yield* Effect.fail(new Error("SOL price unavailable"));
      // Issue #201: reconcile the sell amount with the LIVE wallet balance.
      // The job amount is fixed at creation, but a concurrent entry can
      // consume part of the wallet (field evidence: an exit settlement
      // expecting 41.91 USDC while the wallet held 24.35 — quoting the
      // stale amount made the swap simulation fail with insufficient
      // balance 130 times, then terminal). Clamp to what the wallet
      // actually holds; a failed balance read fails open (keeps the job
      // amount — the simulation still catches genuine insufficiency).
      // When the wallet holds nothing of the mint, the funds were consumed
      // elsewhere — terminalize with a clear error instead of looping.
      amountAtomic = yield* clampSettlementToWalletBalance(input, job, amountAtomic);
      const early = earlySettlementResult(job, amountAtomic, solPriceUsd, input.now);
      if (early) return early;
      const inputDecimals = yield* input.adapter.getTokenDecimals(job.tokenMint);
      const inputPriceUsd = prices[job.tokenMint] ?? 0;
      const dust = dustSettlementRecord(input, job, amountAtomic, inputDecimals, inputPriceUsd);
      if (dust) return dust;
      return yield* quoteAndSubmitSettlement(
        input,
        job,
        amountAtomic,
        solPriceUsd,
        inputDecimals,
        inputPriceUsd,
      );
    }).pipe(Effect.catch((error) => Effect.succeed(retryableJob(job, input.now, error))));
    const persisted = yield* input.db.saveSettlementJob(result).pipe(
      Effect.as(true),
      Effect.catch((err) => {
        logger.warn(
          "[settlement-persist-failed] processed settlement job could not be persisted — job skipped this cycle",
          {
            jobId: result.id,
            status: result.status,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return Effect.succeed(false);
      }),
    );
    return persisted ? result : null;
  });
}

interface EffectiveRealizedPosition {
  readonly realizedPnlUsd: number | null;
  readonly positionPubKey: string | null;
  readonly entryOverheadUsd?: number | null | undefined;
  readonly realizedPnlSol?: number | null | undefined;
  readonly entrySolPriceUsd?: number | null | undefined;
  readonly settlementCloseSolProceedsUsd?: number | null | undefined;
  readonly settlementDirectLegProceedsUsd?: number | null | undefined;
  readonly settlementDirectLegAtomicsJson?: string | null | undefined;
}

/**
 * Issue #205: the exit's withdrawal-based realized PnL is authoritative once
 * resolved — never clobber it with a settlement-output-derived figure. The
 * settlement can be PARTIAL (observed: $24.38 sold of a $41.91 withdrawal
 * recomputed a correct +$0.78 exit into -$16.78). Only fill the NULL case
 * (exit pricing was unresolved) — and never when the null means UNKNOWN
 * ENTRY OVERHEAD: settlement output excludes the rent refund, so deriving
 * realized from it on an overhead-unknown row books a gross-of-rent figure
 * (the #243 defect through the settlement door). Unknown overhead stays
 * unknown.
 *
 * AX-X actualization narrows this: a FULLY priced group (every gate in
 * `settlementGroupRealizedUsd`) whose actual differs from the booked figure
 * by more than the audit epsilon REVISES it (see
 * `planSettlementActualization`) — booked spot pricing cannot see sale
 * slippage, so a fully confirmed sale is the truer figure. Revision still
 * requires the EXIT event's withdrawn value (the residual-cost identity
 * cannot be made exact without it) and a measured entry overhead.
 */
function effectiveSettlementRealized(
  position: EffectiveRealizedPosition,
  settlementRealizedPnlUsd: number | null,
): number | null {
  if (position.realizedPnlUsd !== null) return position.realizedPnlUsd;
  // Null settlement figure = the group did not fully price (e.g. a leg sold
  // for $0 output): both-legs-or-NULL, never fill from a partial group.
  if (settlementRealizedPnlUsd === null) return null;
  // A stored 0 overhead is legacy-unmeasured, not measured (see pnl.ts).
  const overheadUnknown =
    position.positionPubKey !== null && !hasMeasuredEntryOverhead(position.entryOverheadUsd);
  return overheadUnknown ? null : settlementRealizedPnlUsd;
}

/** Audit-identity epsilon (mirrors pnl-audit.ts): smaller diffs never revise. */
const SETTLEMENT_ACTUALIZATION_MIN_DELTA_USD = 0.05;

/** Position shape the actualization planner needs (a superset of the fill view). */
interface ActualizationPosition extends EffectiveRealizedPosition {
  readonly positionId: string;
  readonly depositedUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}

/** Planned settlement actualization handed to the db layer (see services.ts). */
interface SettlementActualizationPlan {
  readonly fromUsd: number;
  readonly toUsd: number;
  readonly fromSol: number | null;
  readonly toSol: number | null;
  readonly residualModeledCostsUsd: number;
  readonly negativeResidual: boolean;
}

/** One stored position event as the actualization planner reads it. */
interface StoredPositionEventView {
  readonly event: string;
  readonly valueUsd: number | null;
  readonly feesUsd: number | null;
  readonly metadata: string | null;
}

/** Withdrawn-net (EXIT value_usd) of the FIRST exit — mirrors the audit query. */
function firstExitWithdrawnNetUsd(events: ReadonlyArray<StoredPositionEventView>): number | null {
  const exit = events.find((event) => event.event === "EXIT");
  if (!exit || exit.valueUsd === null || !Number.isFinite(exit.valueUsd)) return null;
  return exit.valueUsd;
}

/** CLAIM kind of a stored event's metadata, or null when unreadable. */
function storedEventKind(metadata: string | null): string | null {
  if (metadata === null) return null;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: The preceding branch establishes a plain JSON object at this I/O boundary.
    const kind = (parsed as { readonly kind?: JsonValue }).kind;
    if (Object.prototype.toString.call(kind) !== "[object String]") return null;
    // SAFETY: The preceding branch establishes the asserted primitive type before this operation.
    return kind as string;
  } catch {
    return null;
  }
}

/** Exit-sweep fees credited AFTER realized (mirrors the audit's sweep sum). */
function sweepFeeUsdFromEvents(events: ReadonlyArray<StoredPositionEventView>): number {
  let total = 0;
  for (const event of events) {
    if (event.event !== "CLAIM" || storedEventKind(event.metadata) !== "exit_sweep") continue;
    if (event.feesUsd !== null && Number.isFinite(event.feesUsd)) total += event.feesUsd;
  }
  return total;
}

/** Priced exit-sweep rewards credited AFTER realized (inside the sale total, not prior fees). */
function sweepRewardUsdFromEvents(events: ReadonlyArray<StoredPositionEventView>): number {
  let total = 0;
  for (const event of events) {
    if (event.event !== "CLAIM" || storedEventKind(event.metadata) !== "exit_sweep_reward")
      continue;
    if (event.valueUsd !== null && Number.isFinite(event.valueUsd)) total += event.valueUsd;
  }
  return total;
}

interface PriorCumulatives {
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
}

/**
 * Split the post-sweep cumulatives back into their PRIOR values. The exit
 * sweeps are already inside the exit withdrawal / settlement sale proceeds,
 * and the ledger credits them into the cumulatives only after booking;
 * adding the full lifetime totals to sale-derived proceeds double-counts the
 * sweep. (The audit/actualization residual still subtracts the swept FEE
 * from fees — it rides inside withdrawnNetUsd — while swept REWARDS stay in
 * cumulativeRewardsClaimedUsd because withdrawnNetUsd excludes LM rewards.)
 */
function priorCumulativesFromEvents(
  position: {
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd: number;
  },
  events: ReadonlyArray<StoredPositionEventView>,
): PriorCumulatives {
  return {
    priorFeesUsd: Math.max(0, position.cumulativeFeesClaimedUsd - sweepFeeUsdFromEvents(events)),
    priorRewardsUsd: Math.max(
      0,
      position.cumulativeRewardsClaimedUsd - sweepRewardUsdFromEvents(events),
    ),
  };
}

/**
 * Residual modeled costs that make the audit identity exact for the actual:
 * `actual = withdrawnNet + priorFees + rewards − deposit − residual`.
 * Prior fees exclude the exit sweep (already inside the withdrawal and
 * credited into the cumulative only after realized was computed).
 */
function settlementActualizationResidualUsd(input: {
  readonly withdrawnNetUsd: number;
  readonly priorFeesUsd: number;
  readonly rewardsUsd: number;
  readonly depositedUsd: number;
  readonly actualRealizedUsd: number;
}): number {
  return (
    input.withdrawnNetUsd +
    input.priorFeesUsd +
    input.rewardsUsd -
    input.depositedUsd -
    input.actualRealizedUsd
  );
}

/**
 * Plan a revision of a booked realized from a fully priced settlement
 * group, or null when the booked figure stands (no group figure, small
 * diff, unknown overhead, or no EXIT withdrawal to anchor the identity).
 * Reads the position's events (fail-open to none) only when the diff
 * already clears the threshold.
 */
function planSettlementActualization(
  position: ActualizationPosition,
  settlementRealizedPnlUsd: number | null,
  exitSolPriceUsd: number | null | undefined,
  events: ReadonlyArray<StoredPositionEventView>,
  priorFeesUsd: number,
): SettlementActualizationPlan | null {
  const bookedUsd = position.realizedPnlUsd;
  if (bookedUsd === null || settlementRealizedPnlUsd === null) return null;
  if (Math.abs(settlementRealizedPnlUsd - bookedUsd) <= SETTLEMENT_ACTUALIZATION_MIN_DELTA_USD) {
    return null;
  }
  const overheadUnknown =
    position.positionPubKey !== null && !hasMeasuredEntryOverhead(position.entryOverheadUsd);
  if (overheadUnknown) return null;
  const withdrawnNetUsd = firstExitWithdrawnNetUsd(events);
  if (withdrawnNetUsd === null) return null;
  const residualModeledCostsUsd = settlementActualizationResidualUsd({
    withdrawnNetUsd,
    priorFeesUsd,
    rewardsUsd: position.cumulativeRewardsClaimedUsd,
    depositedUsd: position.depositedUsd,
    actualRealizedUsd: settlementRealizedPnlUsd,
  });
  if (!Number.isFinite(residualModeledCostsUsd)) return null;
  const toSol = computeRealizedPnlSol({
    proceedsUsd: settlementRealizedPnlUsd + position.depositedUsd,
    basisUsd: position.depositedUsd,
    entrySolPriceUsd: position.entrySolPriceUsd,
    exitSolPriceUsd,
  });
  // A negative residual means the sale beat the spot booking (price rose
  // between close and sale, or the spot leg underpriced): the actual is
  // still booked, but the fiction is flagged — never silently clamped.
  const negativeResidual = residualModeledCostsUsd < -SETTLEMENT_ACTUALIZATION_MIN_DELTA_USD;
  const plan: SettlementActualizationPlan = {
    fromUsd: bookedUsd,
    toUsd: settlementRealizedPnlUsd,
    fromSol: position.realizedPnlSol ?? null,
    toSol,
    residualModeledCostsUsd,
    negativeResidual,
  };
  if (negativeResidual) {
    logger.warn(
      "[settlement-actualized-negative-residual] actualized realized implies negative modeled costs — booked as-is, identity residual flagged",
      {
        position: position.positionId,
        fromUsd: plan.fromUsd,
        toUsd: plan.toUsd,
        residualModeledCostsUsd,
      },
    );
  } else {
    logger.info("[settlement-actualized] revising booked realized from confirmed sale proceeds", {
      position: position.positionId,
      fromUsd: plan.fromUsd,
      toUsd: plan.toUsd,
      residualModeledCostsUsd,
    });
  }
  return plan;
}

/** True when a job intended to sell a positive amount (unparseable = positive, fail-closed). */
function jobHasPositiveIntent(job: SettlementJobRecord): boolean {
  try {
    return BigInt(job.amountAtomic) > 0n;
  } catch {
    return true;
  }
}

/**
 * SOL-denominated realized PnL for a settlement finalize (AX-R). Follows the
 * SAME effective-source rule as USD: computed only for a settlement fill-in;
 * otherwise the exit-time SOL booking is preserved verbatim. Derive proceeds
 * from the effective USD result so both denominations share one identity.
 */
function settlementFinalizeRealizedPnlSol(input: {
  readonly position: EffectiveRealizedPosition & {
    readonly depositedUsd: number;
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd: number;
  };
  readonly effectiveRealizedPnlUsd: number | null;
  readonly exitSolPriceUsd: number | null | undefined;
}): number | null {
  const settlementIsSource =
    input.position.realizedPnlUsd === null && input.effectiveRealizedPnlUsd !== null;
  if (!settlementIsSource) return input.position.realizedPnlSol ?? null;
  return computeRealizedPnlSol({
    proceedsUsd: input.effectiveRealizedPnlUsd + input.position.depositedUsd,
    basisUsd: input.position.depositedUsd,
    entrySolPriceUsd: input.position.entrySolPriceUsd,
    exitSolPriceUsd: input.exitSolPriceUsd,
  });
}

/** A stored close SOL component counts as priced only when finite and non-negative. */
function isPricedCloseSolProceeds(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && value >= 0;
}

interface StoredDirectLegAtomicPart {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals?: number | undefined;
}

interface StoredDirectLegAtomics {
  readonly nativeSolAtomic: string;
  readonly legs: ReadonlyArray<StoredDirectLegAtomicPart>;
  readonly rewards: ReadonlyArray<StoredDirectLegAtomicPart>;
}

type JsonRecord = { readonly [key: string]: JsonValue };

function asJsonRecord(value: JsonValue): JsonRecord | null {
  if (Object.prototype.toString.call(value) !== "[object Object]") return null;
  // SAFETY: The tag check above establishes a plain JSON object before indexing.
  return value as JsonRecord;
}

function jsonString(value: JsonValue | undefined): string | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object String]") {
    return null;
  }
  // SAFETY: The tag check above establishes a JSON string value.
  return value as string;
}

function jsonNonNegativeInt(value: JsonValue | undefined): number | null {
  if (value === undefined || Object.prototype.toString.call(value) !== "[object Number]") {
    return null;
  }
  // SAFETY: The tag check above establishes a JSON number value.
  const number = value as number;
  if (!Number.isInteger(number) || number < 0 || number > 255) return null;
  return number;
}

function parseNonNegativeAtomicString(value: JsonValue | undefined): bigint | null {
  const text = jsonString(value);
  if (text === null) return null;
  try {
    const amount = BigInt(text);
    return amount >= 0n ? amount : null;
  } catch {
    return null;
  }
}

function parseStoredDirectLegPart(item: JsonValue): StoredDirectLegAtomicPart | null {
  const part = asJsonRecord(item);
  if (part === null) return null;
  const mint = jsonString(part.mint);
  const amountAtomic = jsonString(part.amountAtomic);
  if (mint === null || mint.length === 0 || amountAtomic === null) return null;
  if (parseNonNegativeAtomicString(part.amountAtomic) === null) return null;
  if (part.decimals === undefined || part.decimals === null) {
    return { mint, amountAtomic };
  }
  const decimals = jsonNonNegativeInt(part.decimals);
  if (decimals === null) return null;
  return { mint, amountAtomic, decimals };
}

function parseStoredDirectLegParts(
  value: JsonValue | undefined,
): ReadonlyArray<StoredDirectLegAtomicPart> | null {
  if (!Array.isArray(value)) return null;
  const parts: StoredDirectLegAtomicPart[] = [];
  for (const item of value) {
    const part = parseStoredDirectLegPart(item);
    if (part === null) return null;
    parts.push(part);
  }
  return parts;
}

function parseStoredDirectLegAtomics(
  json: string | null | undefined,
): StoredDirectLegAtomics | null {
  if (json == null || json === "") return null;
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const record = asJsonRecord(parsed);
  if (record === null) return null;
  if (parseNonNegativeAtomicString(record.nativeSolAtomic) === null) return null;
  const legs = parseStoredDirectLegParts(record.legs);
  const rewards = parseStoredDirectLegParts(record.rewards);
  if (legs === null || rewards === null) return null;
  const nativeSolAtomic = jsonString(record.nativeSolAtomic);
  if (nativeSolAtomic === null) return null;
  return { nativeSolAtomic, legs, rewards };
}

function usableDirectPrice(price: number | undefined): number | null {
  return price != null && Number.isFinite(price) && price > 0 ? price : null;
}

function resolveRepriceSolPrice(
  configuredSolPrice: number | undefined,
  fetchedSolPrice: number | undefined,
): number | null {
  return usableDirectPrice(configuredSolPrice) ?? usableDirectPrice(fetchedSolPrice) ?? null;
}

function resolvePartDecimals(
  input: SettlementProcessorInput,
  part: StoredDirectLegAtomicPart,
): Effect.Effect<number | null, never> {
  if (part.decimals !== undefined) return Effect.succeed(part.decimals);
  return input.adapter.getTokenDecimals(part.mint).pipe(
    Effect.map((decimals) =>
      Number.isInteger(decimals) && decimals >= 0 && decimals <= 255 ? decimals : null,
    ),
    Effect.catch(() => Effect.succeed(null)),
  );
}

function priceDirectAtomicPart(
  input: SettlementProcessorInput,
  part: StoredDirectLegAtomicPart,
  fetchedPrices: Readonly<Record<string, number>>,
): Effect.Effect<number | null, never> {
  const amount = parseNonNegativeAtomicString(part.amountAtomic);
  if (amount === null) return Effect.succeed(null);
  if (amount === 0n) return Effect.succeed(0);
  const price = usableDirectPrice(fetchedPrices[part.mint]);
  if (price === null) return Effect.succeed(null);
  return resolvePartDecimals(input, part).pipe(
    Effect.map((decimals) => {
      if (decimals === null) return null;
      const usd = atomicUsd(amount, decimals, price);
      return Number.isFinite(usd) && usd >= 0 ? usd : null;
    }),
  );
}

/**
 * Reprices a direct leg whose exit-time USD was unpriceable from persisted
 * atomics, or returns `undefined` when the existing direct-leg figure is
 * already priced/absent (no override). Fetches mint prices via the adapter;
 * any missing price/decimals yields null (both-legs-or-NULL), never partial.
 */
function repriceDirectLegFromAtomics(
  input: SettlementProcessorInput,
  position: EffectiveRealizedPosition,
): Effect.Effect<number | null | undefined, never> {
  if (isPricedCloseSolProceeds(position.settlementDirectLegProceedsUsd)) {
    return Effect.succeed(undefined);
  }
  const atomics = parseStoredDirectLegAtomics(position.settlementDirectLegAtomicsJson);
  if (atomics === null) return Effect.succeed(undefined);
  const parts = [...atomics.legs, ...atomics.rewards];
  const mints = [...new Set([SOL_MINT, ...parts.map((part) => part.mint)])];
  return Effect.gen(function* () {
    const fetched = yield* input.adapter
      .getTokenPrices(mints, { useFallback: false })
      .pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
    const solPrice = resolveRepriceSolPrice(input.solPriceUsd, fetched[SOL_MINT]);
    if (solPrice === null) return null;
    const nativeAtomic = parseNonNegativeAtomicString(atomics.nativeSolAtomic);
    if (nativeAtomic === null) return null;
    let total = nativeAtomic > 0n ? atomicUsd(nativeAtomic, 9, solPrice) : 0;
    for (const part of parts) {
      const partUsd = yield* priceDirectAtomicPart(input, part, fetched);
      if (partUsd === null) return null;
      total += partUsd;
    }
    return Number.isFinite(total) && total >= 0 ? total : null;
  });
}

/**
 * Direct-leg component of settlement proceeds: the v39 direct-leg total
 * (native SOL delta incl. rent refund + stablecoin legs) when present,
 * else the legacy v35 close-SOL leg. Null when neither is priced — the
 * group then stays NULL rather than fabricating the missing leg.
 */
function settlementDirectProceedsUsd(position: EffectiveRealizedPosition): number | null {
  const directLegUsd = position.settlementDirectLegProceedsUsd;
  if (directLegUsd != null) return isPricedCloseSolProceeds(directLegUsd) ? directLegUsd : null;
  const closeSolUsd = position.settlementCloseSolProceedsUsd;
  return isPricedCloseSolProceeds(closeSolUsd) ? (closeSolUsd ?? null) : null;
}

/** Every job's output and execution cost is finite, and positive-intent legs sold for positive output. */
function settlementJobsFullyPriced(
  jobs: ReadonlyArray<SettlementJobRecord & { outputUsd: number; executionCostUsd: number }>,
): boolean {
  return jobs.every(
    (job) =>
      Number.isFinite(job.outputUsd) &&
      Number.isFinite(job.executionCostUsd) &&
      (!jobHasPositiveIntent(job) || job.outputUsd > 0),
  );
}

/**
 * Settlement-derived realized PnL for a completed group, or null when any
 * component is unpriced. Job output is the post-swap SOL delta for non-SOL
 * legs; the close's direct legs are stored on the position and added once:
 * the v39 direct-leg total (native SOL delta incl. rent refund + stablecoin
 * legs) when present, else the legacy v35 direct SOL leg. The rent refund
 * inside the direct total is then removed with the measured entry overhead.
 * Settlement slippage already lives in `outputUsd` (the execution-cost terms
 * cancel), while gas, claims, and entry overhead debit proceeds. A priced
 * gross below the measured overhead stays null rather than booking the
 * floored remainder. Both-legs-or-NULL: a job that intended to sell a
 * positive amount but confirmed with $0/non-finite output valued that leg
 * at $0 — filling from the group total would book the missing leg as a loss,
 * and a missing direct-leg component likewise nulls the group.
 */
function settlementGroupRealizedUsd(input: {
  readonly position: EffectiveRealizedPosition & {
    readonly depositedUsd: number;
    readonly cumulativeFeesClaimedUsd: number;
    readonly cumulativeRewardsClaimedUsd: number;
  };
  /** Cumulative fees/rewards BEFORE the exit sweeps (sweeps are inside the sale proceeds). */
  readonly priorFeesUsd: number;
  readonly priorRewardsUsd: number;
  readonly jobs: ReadonlyArray<
    SettlementJobRecord & { outputUsd: number; executionCostUsd: number }
  >;
  readonly outputUsd: number;
  readonly executionCostUsd: number;
  readonly closeCostsUsd: number;
}): number | null {
  const directProceedsUsd = settlementDirectProceedsUsd(input.position);
  const directPriced = directProceedsUsd !== null;
  const settlementProceedsUsd = input.outputUsd + (directProceedsUsd ?? 0);
  const entryOverheadUsd = hasMeasuredEntryOverhead(input.position.entryOverheadUsd)
    ? (input.position.entryOverheadUsd ?? 0)
    : 0;
  const grossProceedsUsd = settlementProceedsUsd + input.executionCostUsd;
  const overheadCovered = entryOverheadUsd === 0 || grossProceedsUsd >= entryOverheadUsd;
  const realizedPnlUsd = computeNetRealizedPnlUsd({
    finalValueUsd: settlementProceedsUsd + input.executionCostUsd,
    cumulativeFeesClaimedUsd: input.priorFeesUsd,
    cumulativeRewardsClaimedUsd: input.priorRewardsUsd,
    costBasisUsd: input.position.depositedUsd,
    settlementCostUsd: input.executionCostUsd,
    executionCostUsd: input.closeCostsUsd + entryOverheadUsd,
  });
  const outputsFullyPriced =
    settlementJobsFullyPriced(input.jobs) && directPriced && overheadCovered;
  return outputsFullyPriced ? realizedPnlUsd : null;
}

type CompleteSettlementJob = SettlementJobRecord & {
  outputUsd: number;
  executionCostUsd: number;
};

/** Jobs with both money fields recorded, or null when any job is incomplete. */
function completeConfirmedJobs(
  jobs: ReadonlyArray<SettlementJobRecord>,
): ReadonlyArray<CompleteSettlementJob> | null {
  const completeJobs = jobs.filter(
    (job): job is CompleteSettlementJob => job.outputUsd !== null && job.executionCostUsd !== null,
  );
  return completeJobs.length === jobs.length ? completeJobs : null;
}

/** Effective realized figures for one group: actualization wins, else #205 fill/booked. */
function resolveFinalizeRealized(
  input: SettlementProcessorInput,
  position: ActualizationPosition,
  settlementRealizedPnlUsd: number | null,
  events: ReadonlyArray<StoredPositionEventView>,
  priorFeesUsd: number,
) {
  // AX-X actualization: a fully priced group reprices a booked figure
  // whose spot withdrawal never saw the sale slippage. Any other case
  // keeps the #205 rule (booked stands; settlement only fills NULL).
  const settlementActualization = planSettlementActualization(
    position,
    settlementRealizedPnlUsd,
    input.solPriceUsd ?? null,
    events,
    priorFeesUsd,
  );
  const effectiveRealizedPnlUsd = settlementActualization
    ? settlementActualization.toUsd
    : effectiveSettlementRealized(position, settlementRealizedPnlUsd);
  const realizedPnlSol = settlementActualization
    ? settlementActualization.toSol
    : settlementFinalizeRealizedPnlSol({
        position,
        effectiveRealizedPnlUsd,
        exitSolPriceUsd: input.solPriceUsd ?? null,
      });
  return { effectiveRealizedPnlUsd, realizedPnlSol, settlementActualization };
}

/**
 * True when a same-position settlement job exists in the DB outside this
 * processed group without being confirmed — e.g. an impact-chunk remainder
 * queued moments ago. Finalizing the processed subset would book a partial
 * sale as the whole group, so the group waits for the sibling. A failed
 * list read falls open to the processed-only view (legacy behavior).
 */
function hasUnconfirmedSettlementSibling(
  input: SettlementProcessorInput,
  jobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<boolean, never> {
  const first = jobs[0];
  if (!first) return Effect.succeed(false);
  const groupIds = new Set(jobs.map((job) => job.id));
  return input.db.listSettlementJobs(first.walletAddress, first.agentInstanceId).pipe(
    Effect.map((all) =>
      all.some(
        (job) =>
          job.positionId === first.positionId &&
          !groupIds.has(job.id) &&
          job.status !== "confirmed",
      ),
    ),
    Effect.catch(() => Effect.succeed(false)),
  );
}

function collectSettlementGroupJobs(
  input: SettlementProcessorInput,
  positionId: string,
  processedJobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    if (processedJobs.length === 0) return [];
    const first = processedJobs[0]!;
    // Include every durable job for this position (previously finalized jobs +
    // newly attributed orphan jobs) so re-actualization composes the full
    // proceeds picture instead of only the latest subset.
    const listed = yield* input.db
      .listSettlementJobs(first.walletAddress, first.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<SettlementJobRecord>>([])));
    const byId = new Map<string, SettlementJobRecord>();
    for (const job of [...listed, ...processedJobs]) {
      if (job.positionId === positionId) byId.set(job.id, job);
    }
    return [...byId.values()];
  });
}

function settlementGroupReady(jobs: ReadonlyArray<SettlementJobRecord>): boolean {
  if (jobs.length === 0) return false;
  if (jobs.every((job) => job.finalizedAt !== null)) return false;
  return !jobs.some((job) => job.status !== "confirmed" || job.chunkRemainderAtomic != null);
}

function loadSettlementEvents(
  input: SettlementProcessorInput,
  positionId: string,
): Effect.Effect<ReadonlyArray<StoredPositionEventView>, never> {
  return input.db
    .getPositionEventsByPosition(positionId)
    .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<StoredPositionEventView>>([])));
}

function closeCostsForSettlement(
  input: SettlementProcessorInput,
  positionAgeMs: number,
  depositedUsd: number,
): number {
  return liveCloseCostsUsd({
    positionSizeUsd: depositedUsd,
    ageDays: Math.max(positionAgeMs, 0) / 86_400_000,
    swapCostPct: 0,
    harvestCostUsd: input.liveClaimTxCostUsd ?? 0,
    txCostUsd: input.liveCloseTxCostUsd ?? 0,
  });
}

function buildFinalizeBase(
  input: SettlementProcessorInput,
  positionId: string,
  position: NonNullable<Effect.Success<ReturnType<DbApi["getPosition"]>>>,
  jobs: ReadonlyArray<SettlementJobRecord>,
  resolved: ReturnType<typeof resolveFinalizeRealized>,
  repricedDirectLegUsd: number | null | undefined,
) {
  const base = {
    positionId,
    realizedPnlUsd: resolved.effectiveRealizedPnlUsd,
    realizedPnlSol: resolved.realizedPnlSol,
    jobIds: jobs.map((job) => job.id),
    finalizedAt: input.now,
    signalSnapshotId: position.entrySignalSnapshotId,
  };
  return repricedDirectLegUsd === undefined
    ? base
    : { ...base, settlementDirectLegProceedsUsd: repricedDirectLegUsd };
}

function persistSettlementFinalize(
  input: SettlementProcessorInput,
  finalizeBase: ReturnType<typeof buildFinalizeBase>,
  actualization: ReturnType<typeof resolveFinalizeRealized>["settlementActualization"],
): Effect.Effect<void, never> {
  const write = actualization
    ? input.db.finalizeSettlementGroup({ ...finalizeBase, settlementActualization: actualization })
    : input.db.finalizeSettlementGroup(finalizeBase);
  return write.pipe(Effect.catch(() => Effect.void));
}

function finalizeSettlementPosition(
  input: SettlementProcessorInput,
  positionId: string,
  jobs: ReadonlyArray<SettlementJobRecord>,
  completeJobs: ReadonlyArray<CompleteSettlementJob>,
  position: NonNullable<Effect.Success<ReturnType<DbApi["getPosition"]>>>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const repricedDirectLegUsd = yield* repriceDirectLegFromAtomics(input, position);
    const effectivePosition =
      repricedDirectLegUsd === undefined
        ? position
        : { ...position, settlementDirectLegProceedsUsd: repricedDirectLegUsd };
    const events = yield* loadSettlementEvents(input, positionId);
    const { priorFeesUsd, priorRewardsUsd } = priorCumulativesFromEvents(position, events);
    const outputUsd = completeJobs.reduce((sum, job) => sum + job.outputUsd, 0);
    const executionCostUsd = completeJobs.reduce((sum, job) => sum + job.executionCostUsd, 0);
    const closeCostsUsd = closeCostsForSettlement(
      input,
      input.now - position.timestamp,
      position.depositedUsd,
    );
    const settlementRealizedPnlUsd = settlementGroupRealizedUsd({
      position: effectivePosition,
      priorFeesUsd,
      priorRewardsUsd,
      jobs: completeJobs,
      outputUsd,
      executionCostUsd,
      closeCostsUsd,
    });
    const resolved = resolveFinalizeRealized(
      input,
      effectivePosition,
      settlementRealizedPnlUsd,
      events,
      priorFeesUsd,
    );
    const finalizeBase = buildFinalizeBase(
      input,
      positionId,
      position,
      jobs,
      resolved,
      repricedDirectLegUsd,
    );
    yield* persistSettlementFinalize(input, finalizeBase, resolved.settlementActualization);
  });
}

/** Finalizes one position's settlement group when every job confirmed with money fields. */
function finalizeOneSettlementGroup(
  input: SettlementProcessorInput,
  positionId: string,
  processedJobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const jobs = yield* collectSettlementGroupJobs(input, positionId, processedJobs);
    if (!settlementGroupReady(jobs)) return;
    if (yield* hasUnconfirmedSettlementSibling(input, jobs)) return;
    const completeJobs = completeConfirmedJobs(jobs);
    if (completeJobs === null) return;
    const position = yield* input.db
      .getPosition(positionId)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    if (!position) return;
    yield* finalizeSettlementPosition(input, positionId, jobs, completeJobs, position);
  });
}

/** Finalizes positions whose every settlement job confirmed (settlement fills NULL realized; a fully priced group may actualize a booked figure — see planSettlementActualization). */
function finalizeSettlementGroups(
  input: SettlementProcessorInput,
  processed: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const byPosition = Map.groupBy(processed, (job) => job.positionId);
    for (const [positionId, jobs] of byPosition) {
      yield* finalizeOneSettlementGroup(input, positionId, jobs);
    }
  });
}

/** Processes due settlement jobs and finalizes positions whose settlements completed. */
export function processSettlementJobs(
  input: SettlementProcessorInput,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    if (input.mode === "off" || input.mode === "shadow") return input.jobs;
    const processed: SettlementJobRecord[] = [];
    for (const job of input.jobs) {
      const result = yield* processOneSettlementJob(input, job);
      if (result) processed.push(result);
    }
    yield* finalizeSettlementGroups(input, processed);
    return processed;
  });
}

export interface OrphanSettlementSweepInput {
  readonly adapter: AdapterApi;
  readonly db: DbApi;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly settlementMaxPendingMs: number;
  readonly settlementDustUsd: number;
  readonly now: number;
  /** Allowlisted stablecoins are direct cash (like SOL) and must not be sold by settlement jobs. */
  readonly stablecoinMints?: ReadonlySet<string> | undefined;
}

/**
 * Mints the tracked open book currently owns. `getAllPositions` has no wallet
 * filter and paper rows share the table, so `paper-*` rows are excluded — a
 * paper position's pool legs must not exempt a live wallet's stranded tokens.
 * The engine's model is one wallet per DB (portfolio/equity math already
 * assumes it), so remaining rows belong to the current wallet.
 *
 * A FAILED read returns null (backing UNKNOWN): the caller must defer the
 * orphan sweep rather than treat a SQLite failure as an empty book, which would
 * strip the exclusion and could turn an open position's token leg into a
 * spurious sell job. A successful empty read still permits normal recovery.
 */
export function loadPositionBackedMints(
  input: OrphanSettlementSweepInput,
): Effect.Effect<Set<string> | null, never> {
  return Effect.gen(function* () {
    const positionBackedMints = new Set<string>();
    const openPositions = yield* input.db.getAllPositions().pipe(
      Effect.map((rows) => ({ available: true as const, rows })),
      Effect.catch((error) => {
        logger.warn("Orphan settlement sweep deferred — open-position book unavailable", {
          error: error instanceof Error ? error.message : String(error),
        });
        return Effect.succeed({ available: false as const, rows: [] });
      }),
    );
    if (!openPositions.available) return null;
    for (const poolAddress of new Set(
      openPositions.rows
        .filter((position) => !position.positionId.startsWith("paper-"))
        .map((position) => position.poolAddress),
    )) {
      const state = yield* input.adapter
        .getPoolState(poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (state) {
        positionBackedMints.add(state.tokenX);
        positionBackedMints.add(state.tokenY);
      }
    }
    return positionBackedMints;
  });
}

/**
 * Latest terminal row per mint eligible for in-place revival (upsert on id,
 * so attempts carry over and backoff escalates across generations instead of
 * growing ~1 row per max-pending window). Terminal rows carrying a
 * txSignature are the operator-reconciliation bucket (swap signature never
 * became visible) — reviving them would re-poll a dead signature forever, so
 * only signature-less terminal rows are auto-revived.
 */
function terminalOrphanByMint(
  existingJobs: ReadonlyArray<SettlementJobRecord>,
): Map<string, SettlementJobRecord> {
  return new Map<string, SettlementJobRecord>(
    existingJobs
      .filter(
        (job) =>
          job.status === "terminal" &&
          job.confirmedOutputAtomic === null &&
          job.txSignature === null,
      )
      .map((job) => [job.tokenMint, job]),
  );
}

/** Dust check for the orphan sweep: unknown value counts as $0 (issue #183). */
function isOrphanDust(
  amountAtomic: bigint,
  decimals: number,
  priceUsd: number,
  settlementDustUsd: number,
): boolean {
  if (settlementDustUsd <= 0) return false;
  if (priceUsd <= 0) return true;
  return atomicUsd(amountAtomic, decimals, priceUsd) < settlementDustUsd;
}

/**
 * Direct-cash wallet mints are never swept into sell jobs: SOL (already native
 * cash) and allowlisted stablecoins (swapping $1 cash into SOL only burns
 * slippage). Mirrors program.ts positiveAttributions' direct-cash policy.
 */
function isDirectCashWalletMint(
  mint: string,
  stablecoinMints: ReadonlySet<string> | undefined,
): boolean {
  return mint === SOL_MINT || stablecoinMints?.has(mint) === true;
}

/**
 * Recently closed positions eligible for orphan-sweep attribution: a stranded
 * token balance matching one of the position's persisted pool-leg mints can
 * be attributed back to the originating close (and actualized) instead of
 * being silently dropped under `orphan:<uuid>`.
 */
export const ORPHAN_SETTLEMENT_ATTRIBUTION_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface OrphanAttributionPosition {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly positionPubKey: string | null;
  readonly closedAt: number | null;
  readonly tokenXMint?: string | null | undefined;
  readonly tokenYMint?: string | null | undefined;
}

export interface OrphanAttributionTarget {
  readonly positionId: string;
  readonly poolAddress: string;
}

/**
 * Unique closed-position match for an orphan-swept mint. Ambiguous matches
 * (multiple recently closed positions with the same leg mint) fail closed to
 * no attribution rather than guessing and double-crediting a position.
 */
export function matchOrphanMintToClosedPosition(
  closedPositions: ReadonlyArray<OrphanAttributionPosition>,
  mint: string,
  now: number,
  windowMs = ORPHAN_SETTLEMENT_ATTRIBUTION_WINDOW_MS,
): OrphanAttributionTarget | null {
  const matches = closedPositions.filter(
    (position) =>
      position.positionPubKey !== null &&
      !position.positionId.startsWith("paper-") &&
      position.closedAt !== null &&
      position.closedAt >= now - windowMs &&
      (position.tokenXMint === mint || position.tokenYMint === mint),
  );
  if (matches.length !== 1) return null;
  const match = matches[0]!;
  return { positionId: match.positionId, poolAddress: match.poolAddress };
}

/**
 * Builds the sweep job for one wallet holding, or null when it must stay put
 * (direct-cash SOL/stablecoin, empty, owned by an active job, position-backed
 * without stranded-terminal evidence, or dust). A stranded-terminal row is
 * revived in place, selling what the wallet actually holds now.
 */
function orphanHoldingSweepable(
  mint: string,
  holding: { readonly amountAtomic: bigint; readonly decimals: number },
  activeJobMints: ReadonlySet<string>,
  positionBackedMints: ReadonlySet<string>,
  terminalByMint: ReadonlyMap<string, SettlementJobRecord>,
  priceUsd: number,
  settlementDustUsd: number,
  stablecoinMints: ReadonlySet<string> | undefined,
): boolean {
  if (isDirectCashWalletMint(mint, stablecoinMints) || holding.amountAtomic <= 0n) return false;
  if (activeJobMints.has(mint)) return false;
  // A position-backed mint is still swept when a stranded-terminal job
  // exists for it (issue #201): the terminal job's unspent balance is
  // wallet-held excess the sweep must recover.
  if (positionBackedMints.has(mint) && !terminalByMint.has(mint)) return false;
  return !isOrphanDust(holding.amountAtomic, holding.decimals, priceUsd, settlementDustUsd);
}

/**
 * Revived amount = what the wallet holds, capped at what the terminal job was
 * ORIGINALLY authorized to sell. A revival hands the sale to the wallet-wide
 * orphan sweep; the balance clamp downstream checks availability, not
 * authorization, so an unbounded revival could sell wallet-held tokens that
 * back another open position (or belong to a different flow). Selling less
 * than the authorized amount is correct when a concurrent flow consumed part
 * of it; the remainder stays wallet-held for the next sweep generation.
 */
function revivedSettlementAmount(
  terminal: SettlementJobRecord,
  holding: { readonly amountAtomic: bigint },
): string {
  let authorized: bigint;
  try {
    authorized = BigInt(terminal.amountAtomic);
  } catch {
    return holding.amountAtomic.toString();
  }
  if (authorized <= 0n) return holding.amountAtomic.toString();
  return (holding.amountAtomic < authorized ? holding.amountAtomic : authorized).toString();
}

function reviveOrphanJob(
  terminal: SettlementJobRecord,
  holding: { readonly amountAtomic: bigint },
  now: number,
  settlementMaxPendingMs: number,
  attribution: OrphanAttributionTarget | null,
): SettlementJobRecord {
  const revived: SettlementJobRecord = {
    ...terminal,
    status: "pending",
    attempts: terminal.attempts + 1,
    // Sell what the wallet holds now, never more than this job was
    // authorized to sell (see revivedSettlementAmount).
    amountAtomic: revivedSettlementAmount(terminal, holding),
    // A revived terminal row reuses the retry schedule's exponential backoff
    // (attempts carries over), never `now`: a persistent deterministic
    // failure must not re-quote on every sweep.
    nextRetryAt: nextSettlementRetryAt(now, terminal.attempts + 1),
    expiresAt: now + settlementMaxPendingMs,
    // A revival is a new attempt generation with a fresh window. Keeping the
    // ORIGINAL createdAt would make the overdue check (`now - createdAt`)
    // report a brand-new job as hours stale and arm settlement_overdue for
    // work that just started. `attempts` still carries over, so backoff keeps
    // escalating across generations.
    createdAt: now,
    error: null,
    updatedAt: now,
  };
  return terminal.positionId.startsWith("orphan:") && attribution !== null
    ? {
        ...revived,
        positionId: attribution.positionId,
        poolAddress: attribution.poolAddress,
      }
    : revived;
}

function newOrphanJob(input: {
  readonly mint: string;
  readonly holding: { readonly amountAtomic: bigint };
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly settlementMaxPendingMs: number;
  readonly now: number;
  readonly attribution: OrphanAttributionTarget | null;
}): SettlementJobRecord {
  const id = randomUUID();
  return {
    id,
    walletAddress: input.walletAddress,
    agentInstanceId: input.agentInstanceId,
    positionId: input.attribution?.positionId ?? `orphan:${id}`,
    poolAddress: input.attribution?.poolAddress ?? "",
    tokenMint: input.mint,
    amountAtomic: input.holding.amountAtomic.toString(),
    destinationAsset: "SOL",
    status: "pending",
    attempts: 0,
    nextRetryAt: input.now,
    txSignature: null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    chunkRemainderAtomic: null,
    expiresAt: input.now + input.settlementMaxPendingMs,
    error: null,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

function nextOrphanSweepJob(
  mint: string,
  holding: { readonly amountAtomic: bigint; readonly decimals: number },
  activeJobMints: ReadonlySet<string>,
  positionBackedMints: ReadonlySet<string>,
  terminalByMint: ReadonlyMap<string, SettlementJobRecord>,
  priceUsd: number,
  walletAddress: string,
  agentInstanceId: string,
  settlementDustUsd: number,
  settlementMaxPendingMs: number,
  now: number,
  stablecoinMints: ReadonlySet<string> | undefined,
  attribution: OrphanAttributionTarget | null,
): SettlementJobRecord | null {
  const sweepable = orphanHoldingSweepable(
    mint,
    holding,
    activeJobMints,
    positionBackedMints,
    terminalByMint,
    priceUsd,
    settlementDustUsd,
    stablecoinMints,
  );
  if (!sweepable) return null;
  const terminal = terminalByMint.get(mint);
  if (terminal) {
    return reviveOrphanJob(terminal, holding, now, settlementMaxPendingMs, attribution);
  }
  return newOrphanJob({
    mint,
    holding,
    walletAddress,
    agentInstanceId,
    settlementMaxPendingMs,
    now,
    attribution,
  });
}

/**
 * Issue #166: a SOL-funded entry that fails after the swap leaves the bought
 * token stranded in the wallet with no position and no recovery path once its
 * rollback settlement died. Each cycle this compares wallet holdings against
 * the mints that are actually accounted for (position legs, active settlement
 * jobs) and re-enqueues a fresh sell-settlement job for everything else.
 * Dust below `settlementDustUsd` stays put; unpriceable tokens are treated as
 * dust too (value unknown ⇒ $0 for sweep purposes — issue #183: quoting an
 * unquotable mint 400s forever, so enqueuing them was an infinite retry loop)
 * and re-qualify automatically once a price resolves. Fail-open end to
 * end: a holdings read, pool-state fetch, or price fetch failure skips only
 * its own contribution and never blocks the cycle. RPC cost is gated —
 * position legs are only fetched when candidate mints actually exist, and
 * holdings come from the wallet balance's existing 30s cached snapshot.
 */
/**
 * Persists swept jobs and returns only the ones the database accepted.
 *
 * A job whose write failed must NOT be processed: the sale would move tokens
 * with no durable row, and the next sweep can only re-enqueue what the wallet
 * still holds — so a sold balance becomes an unaudited transfer that survives
 * only in chain history. Skipping leaves the balance untouched for a clean
 * retry on the next cycle.
 */
export function persistSweptSettlementJobs(
  db: Pick<DbApi, "saveSettlementJob">,
  jobs: ReadonlyArray<SettlementJobRecord>,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    const persisted: SettlementJobRecord[] = [];
    for (const job of jobs) {
      const saved = yield* db.saveSettlementJob(job).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (saved) {
        persisted.push(job);
        continue;
      }
      logger.warn("Settlement job not persisted — not processing, sweep retries next cycle", {
        jobId: job.id,
        mint: job.tokenMint,
      });
    }
    return persisted;
  });
}

/** How long after a broadcast a terminal job's mint stays reserved from orphan sweeping. */
const BROADCAST_LANDING_GRACE_MS = 600_000;

export function sweepOrphanSettlements(
  input: OrphanSettlementSweepInput,
): Effect.Effect<ReadonlyArray<SettlementJobRecord>, never> {
  return Effect.gen(function* () {
    if (!input.adapter.hasWallet()) return [];
    const holdings = yield* input.adapter
      .getWalletHoldings()
      .pipe(
        Effect.catch(() =>
          Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
        ),
      );
    const candidates = [...holdings.entries()].filter(
      ([mint, holding]) =>
        !isDirectCashWalletMint(mint, input.stablecoinMints) && holding.amountAtomic > 0n,
    );
    if (candidates.length === 0) return [];
    const existingJobs = yield* input.db
      .listSettlementJobs(input.walletAddress, input.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed([])));
    // Two distinct backing sources (issue #201): ACTIVE settlement jobs own
    // their mint outright (an in-flight job is handling it — never double
    // sell). POSITION legs do NOT reserve wallet-held balances of the same
    // mint — position liquidity lives in the position account, not the
    // wallet — so they only suppress the sweep when no stranded-terminal
    // evidence exists for the mint (a terminal job with unspent balance is
    // proof the wallet-held excess was never sold; it wins over position
    // backing so the sweep revives it with the live wallet amount).
    // Terminal rows carrying a txSignature reserve their mint only while
    // the broadcast could still land: a swap's recent blockhash expires
    // on-chain within ~90s of broadcast, so reservation is time-bounded by
    // BROADCAST_LANDING_GRACE_MS measured from the job's last update (its
    // terminalization attempt ≈ broadcast recency). Past the grace window
    // the tx provably cannot land and the #166 fresh-sale recovery proceeds;
    // inside it, a fresh competing sale could double-sell if the original
    // lands. Unresolved-broadcast visibility also lives in `prism status`'s
    // expired-unresolved line.
    const activeJobMints = new Set<string>(
      existingJobs
        .filter(
          (job) =>
            (job.status !== "terminal" && job.status !== "confirmed") ||
            (job.status === "terminal" &&
              job.txSignature !== null &&
              job.updatedAt >= input.now - BROADCAST_LANDING_GRACE_MS),
        )
        .map((job) => job.tokenMint),
    );
    const positionBackedMints = yield* loadPositionBackedMints(input);
    // Backing unknown: never turn an open position's token leg into a sell job.
    if (positionBackedMints === null) return [];
    const prices = yield* input.adapter.getTokenPrices(candidates.map(([mint]) => mint)).pipe(
      // Issue #183: a price-fetch failure must not be silent — every
      // holding would read price 0 and be skipped as dust for the cycle
      // (a quiet multi-cycle sweep stall is otherwise unobservable; the
      // processor path treats the same failure as retryable).
      Effect.catch((err) => {
        logger.warn(
          "Orphan sweep price fetch failed — unpriceable holdings treated as dust this cycle",
          {
            candidateCount: candidates.length,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        return Effect.succeed<Record<string, number>>({});
      }),
    );
    const terminalByMint = terminalOrphanByMint(existingJobs);
    const closedLedger = yield* input.db.getClosedPositions().pipe(
      Effect.map((rows) => ({ available: true as const, rows })),
      Effect.catch((error) => {
        logger.warn("Orphan settlement sweep deferred — closed-position ledger unavailable", {
          error: error instanceof Error ? error.message : String(error),
        });
        return Effect.succeed({ available: false as const, rows: [] });
      }),
    );
    if (!closedLedger.available) return [];
    const closedPositions = closedLedger.rows;
    const jobs: SettlementJobRecord[] = [];
    for (const [mint, holding] of holdings) {
      const attribution = matchOrphanMintToClosedPosition(closedPositions, mint, input.now);
      const swept = nextOrphanSweepJob(
        mint,
        holding,
        activeJobMints,
        positionBackedMints,
        terminalByMint,
        prices[mint] ?? 0,
        input.walletAddress,
        input.agentInstanceId,
        input.settlementDustUsd,
        input.settlementMaxPendingMs,
        input.now,
        input.stablecoinMints,
        attribution,
      );
      if (swept) jobs.push(swept);
    }
    return jobs;
  });
}
