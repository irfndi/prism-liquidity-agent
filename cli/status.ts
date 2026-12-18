import { Command } from "commander";
import { Effect, Layer } from "effect";
import { DbLive } from "../engine/db-service.js";
import { DbService, AuditService, AdapterService } from "../engine/services.js";
import { AuditLive } from "../engine/audit-service.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { diagnoseEntryCapConflicts, formatEntryCapConflict } from "../engine/config-conflicts.js";
import {
  computeSummaryWithEquity,
  readCliSolPriceUsd,
  readCliWalletBalance,
  readPositionsWithPending,
  readShadowHedgeStates,
  toJsonOutput,
  type PortfolioSummary,
} from "./portfolio.js";
import { loadDailyEquityBaseline } from "../engine/autonomous-runtime.js";
import { computeCapitalEfficiency, type CapitalEfficiency } from "../engine/capital-efficiency.js";
import { drawdownPct } from "../engine/sol-equity.js";
import { isPaperParityProfile } from "../engine/execution-reality.js";
import {
  persistedSystemOneBreakerOpen,
  SYSTEMONE_BREAKER_STATE_METADATA_KEY,
} from "../engine/systemone-gate.js";
import {
  buildSystemOneStatusSummary,
  type SystemOneStatusSummary,
} from "../engine/systemone-report.js";
import { resolveSystemOneTarget } from "../engine/systemone-service.js";
import { createLogger } from "../engine/logger.js";
import { readLockfile, isProcessAlive, findRunningEngineProcess } from "./lockfile.js";
import { getPrismDbPath } from "../engine/paths.js";
import { resolveEffectivePubkey } from "./wallet.js";
import type { DecisionRecord } from "../engine/services.js";
import type { SafetyPauseRecord, SettlementJobRecord } from "../engine/types.js";

const logger = createLogger("status-cli");

/** Outcome of a per-mint lookup (price or decimals), three channels:
 *  ok (resolved), unavailable (typed transport/provider failure), unpriceable
 *  (defect or no resolvable value). Collapsing the first two would mislabel
 *  real stranded capital as worthless dust during the exact outage window an
 *  operator checks status. */
export type StrandedLookupState = "ok" | "unavailable" | "unpriceable";

/** Result of one per-mint price/decimals lookup channel. */
type StrandedLookup = { state: StrandedLookupState; value: number };

export type StrandedSettlementClassification =
  | { readonly kind: "stranded"; readonly valueUsd: number }
  | { readonly kind: "dust"; readonly valueUsd: number }
  | { readonly kind: "recovered" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unpriceable" };

/**
 * Expired-unresolved rows for the status report: broadcast (txSignature set)
 * but never priced and never finalized. A finalized row was already
 * reconciled by finalization, so listing it again double-reports it.
 */
export function isExpiredUnresolvedSettlement(
  settlement: Pick<SettlementJobRecord, "status" | "txSignature" | "outputUsd" | "finalizedAt">,
): boolean {
  return (
    settlement.status === "terminal" &&
    settlement.txSignature !== null &&
    settlement.outputUsd === null &&
    settlement.finalizedAt === null
  );
}

/**
 * Issue #183: classifies a typed `getTokenDecimals` failure. The adapter
 * raises the SAME typed error for an RPC outage and for a genuinely
 * unresolvable mint ("Cannot resolve decimals for mint X via Helius or
 * standard RPC" — adapter-service.ts) — only the message distinguishes the
 * two. Outage → Unavailable (retry later); unresolvable → Unpriceable
 * (permanent; a retry can never succeed). Exported for unit coverage.
 */
export function decimalsFailureState(cause: unknown): StrandedLookupState {
  return cause instanceof Error && cause.message.includes("Cannot resolve decimals")
    ? "unpriceable"
    : "unavailable";
}

/**
 * Issue #183: pure classification of a stranded terminal settlement against
 * the sweep's dust policy. A known zero wallet balance for the mint wins
 * first: the job is recovered/phantom and no capital is stranded. Priceable
 * value at/above `dustUsd` is real
 * stranded capital; below the cutoff it is dust (intentionally never
 * re-queued, excluded from the report); an unavailable lookup stays distinct
 * from a genuinely unpriceable token. Channel reality (adapter API): the
 * PRICE channel can never reach "unavailable" — fetchTokenPrices never fails
 * and unresolved mints are 0 — so a price-provider outage and a genuinely
 * unquotable mint both classify as Unpriceable (a truthful point-in-time
 * statement: no USD price resolved at query time; the next run re-checks).
 * The "unavailable" state is driven by the decimals/RPC lookup, which does
 * fail typed on outage (distinguished from the adapter's unresolvable-mint
 * error by message). Exported for direct unit coverage of the channel split
 * (the CLI harness cannot inject adapter failures).
 */
export function classifyStrandedSettlement(input: {
  readonly priceState: StrandedLookupState;
  readonly priceUsd: number;
  readonly decimalsState: StrandedLookupState;
  readonly decimals: number;
  readonly amountAtomic: string;
  readonly dustUsd: number;
  /**
   * Known wallet holding of the job mint, when the balance lookup succeeded.
   * A known ZERO holding means the terminal job is exhausted/phantom — no
   * capital is stranded (field forensic 2026-12-13: mis-minted jobs reported
   * $792 stranded for tokens the wallet did not hold). Null/absent = unknown
   * (no wallet, or the lookup failed) and the price classification stands.
   */
  readonly walletBalanceAtomic?: bigint | null | undefined;
}): StrandedSettlementClassification {
  if (input.walletBalanceAtomic === 0n) {
    return { kind: "recovered" };
  }
  if (input.priceState === "unavailable" || input.decimalsState === "unavailable") {
    return { kind: "unavailable" };
  }
  if (input.priceState === "unpriceable" || input.decimalsState === "unpriceable") {
    return { kind: "unpriceable" };
  }
  const amountNum = Number(input.amountAtomic);
  if (!Number.isFinite(amountNum)) {
    return { kind: "unpriceable" };
  }
  const valueUsd = (amountNum / 10 ** input.decimals) * input.priceUsd;
  return valueUsd >= input.dustUsd ? { kind: "stranded", valueUsd } : { kind: "dust", valueUsd };
}

export interface StatusJsonOutput {
  running: boolean;
  dbPath: string;
  timestamp: string;
  proposals: {
    mode: string;
    pending: number;
    approved: number;
  };
  systemOne: SystemOneStatusSummary;
  portfolio: PortfolioSummary;
  /** Deployed/idle capital and slot utilization for the active book. */
  capitalEfficiency: CapitalEfficiency;
  /**
   * SOL-denominated equity/drawdown twin (null fields = unknown: no live
   * SOL price at query time, or no SOL baseline seeded for today).
   */
  solEquity: SolEquityStatusView;
  /** W3-FIDELITY paper-profile banner (live-parity vs idealized sandbox). */
  paperFidelity: {
    isParity: boolean;
    mode: "live-parity" | "idealized-sandbox";
    banner: string;
  };
  positions: ReturnType<typeof toJsonOutput>["positions"];
  recentDecisions: Array<{
    timestamp: string;
    action: string;
    pool: string;
    confidence: number;
    reasoning: string;
    executed: boolean;
    paperTrading: boolean;
  }>;
  diagnostics: Array<{
    code: string;
    message: string;
    recommendations: ReadonlyArray<string>;
  }>;
  autonomous: {
    mode: "off" | "shadow" | "canary" | "live";
    walletAddress: string | null;
    agentInstanceId: string;
    candidates: Array<{
      id: string;
      state: string;
      poolAddress: string;
      tokenMint: string;
      healthyScanCount: number;
      updatedAt: string;
    }>;
    operations: Array<{
      id: string;
      candidateId: string | null;
      positionId: string | null;
      type: string;
      status: string;
      poolAddress: string;
      tokenMint: string;
      txSignature: string | null;
      error: string | null;
      updatedAt: string;
    }>;
    settlements: Array<{
      id: string;
      positionId: string;
      status: string;
      poolAddress: string;
      tokenMint: string;
      attempts: number;
      nextRetryAt: string | null;
      expiresAt: string;
      txSignature: string | null;
      error: string | null;
    }>;
    safetyPause: {
      active: boolean;
      reason: string;
      triggeredAt: string;
      resolvedAt: string | null;
    } | null;
  };
}

function buildProgram(): Layer.Layer<
  DbService | AuditService | ConfigService | AdapterService,
  Error,
  never
> {
  const dbPath = process.env.SQLITE_DB_PATH ?? getPrismDbPath();
  const dbLayer = DbLive(dbPath);
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  const configLayer = ConfigLive;
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(configLayer, dbLayer));
  return Layer.mergeAll(dbLayer, auditLayer, configLayer, adapterLayer);
}

/** Decide the "running" flag from all three liveness signals. */
function isEngineRunning(
  lock: ReturnType<typeof readLockfile>,
  runningProcess: ReturnType<typeof findRunningEngineProcess>,
  hasDb: boolean,
  lastActivityAt: number,
  scanIntervalMs: number,
): boolean {
  return (
    (lock !== null && isProcessAlive(lock.pid)) ||
    runningProcess !== null ||
    (hasDb && Date.now() - lastActivityAt < scanIntervalMs * 2)
  );
}
/** Wallet address for status display: null when resolution reported an error. */
function resolveStatusWalletAddress(
  effectiveWallet: ReturnType<typeof resolveEffectivePubkey>,
): string | null {
  if (effectiveWallet?.error) return null;
  return effectiveWallet?.pubkey ?? null;
}

/** Most recent decision timestamp, or 0 when there are no decisions. */
function lastDecisionTimestamp(recentAudit: ReadonlyArray<DecisionRecord>): number {
  const latest = recentAudit[0];
  if (latest === undefined) return 0;
  return latest.timestamp;
}

/** Portfolio section of the human status output (database through autonomy). */
function systemOneStatusLines(systemOne: SystemOneStatusSummary): ReadonlyArray<string> {
  if (!systemOne.enabled) return [];
  const breaker =
    systemOne.breakerOpen === null ? "unknown" : systemOne.breakerOpen ? "open" : "closed";
  return [
    `  System One:  ${systemOne.provider}/${systemOne.model} — callsToday=${systemOne.callsToday} spendToday=$${systemOne.estimatedSpendUsd.toFixed(4)} breaker=${breaker}`,
  ];
}

function buildPortfolioStatusLines(
  dbPath: string,
  activeCount: number,
  pendingCloseCount: number,
  summary: PortfolioSummary,
  proposalMode: string,
  autonomousMode: string,
  walletAddress: string | null,
): ReadonlyArray<string> {
  const pnlText = `${summary.totalUnrealizedPnlUsd >= 0 ? "+" : ""}$${summary.totalUnrealizedPnlUsd.toFixed(2)} (${summary.totalUnrealizedPnlPct.toFixed(2)}%)`;
  const agentStatus = `proposals: ${proposalMode} (see prism proposals)`;
  return [
    `  Database:    ${dbPath}`,
    `  Positions:   ${activeCount} active`,
    ...(pendingCloseCount > 0
      ? [`  Pending EXIT: ${pendingCloseCount} (chain verification, still counted as exposure)`]
      : []),
    `  Deposited:   $${summary.totalDepositedUsd.toFixed(2)}`,
    `  Current:     $${summary.totalCurrentValueUsd.toFixed(2)}`,
    ...(summary.walletKnown
      ? [`  Wallet:      $${(summary.walletBalanceUsd ?? 0).toFixed(2)}`]
      : []),
    `  Equity:      $${summary.totalEquityUsd.toFixed(2)}`,
    `  Fees:        $${summary.totalFeesClaimedUsd.toFixed(2)}`,
    ...(summary.totalRewardsClaimedUsd > 0
      ? [`  Rewards:     $${summary.totalRewardsClaimedUsd.toFixed(2)}`]
      : []),
    `  Unrealized:  ${pnlText}`,
    `  ${agentStatus}`,
    `  Autonomous:  ${autonomousMode} (${walletAddress ?? "paper"})`,
  ];
}

/** Wallet-resolution error line for the human status output. */
function walletErrorStatusLines(
  effectiveWallet: ReturnType<typeof resolveEffectivePubkey>,
): ReadonlyArray<string> {
  if (!effectiveWallet?.error) return [];
  return [`  Wallet error: ${effectiveWallet.error}`];
}

/** Compact pool/mint tag shared by the terminal-settlement lines. */
function formatTerminalMint(settlement: SettlementJobRecord): string {
  return `${(settlement.poolAddress || "?").slice(0, 8)}/${settlement.tokenMint.slice(0, 8)}`;
}

/** Overdue-settlement line for the human status output. */
function overdueStatusLines(
  settlements: ReadonlyArray<SettlementJobRecord>,
): ReadonlyArray<string> {
  if (settlements.length === 0) return [];
  return [
    `  Overdue:     ${settlements.length} settlement(s) past the max-pending window and not final (${settlements
      .slice(0, 3)
      .map(
        (settlement) =>
          `${settlement.id.slice(0, 8)} ${((Date.now() - settlement.createdAt) / 3_600_000).toFixed(1)}h`,
      )
      .join(", ")}) — monitor for recovery`,
  ];
}

/** Stranded-capital line for the human status output. */
function strandedStatusLines(
  entries: ReadonlyArray<{ readonly settlement: SettlementJobRecord; readonly valueUsd: number }>,
): ReadonlyArray<string> {
  if (entries.length === 0) return [];
  return [
    `  Stranded:    ${entries.length} terminal settlement(s) with unspent balance (${entries
      .map((entry) => `${formatTerminalMint(entry.settlement)} ($${entry.valueUsd.toFixed(2)})`)
      .join(", ")}) — see --json for details`,
  ];
}

/** Recovered (zero wallet balance) terminal line for the human status output. */
function recoveredStatusLines(
  entries: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>,
): ReadonlyArray<string> {
  if (entries.length === 0) return [];
  return [
    `  Recovered:   ${entries.length} terminal settlement(s) against a zero wallet balance — exhausted/phantom jobs, excluded from stranded capital (${entries
      .map((entry) => formatTerminalMint(entry.settlement))
      .join(", ")})`,
  ];
}

/** Unpriceable-terminal line for the human status output. */
function unpriceableStatusLines(
  entries: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>,
): ReadonlyArray<string> {
  if (entries.length === 0) return [];
  return [
    `  Unpriceable: ${entries.length} terminal settlement(s) with no USD price resolved at query time — cannot value, left in wallet (${entries
      .map((entry) => formatTerminalMint(entry.settlement))
      .join(", ")})`,
  ];
}

/** Expired-unresolved (broadcast, no priced output) terminal line. */
function expiredUnresolvedStatusLines(
  entries: ReadonlyArray<SettlementJobRecord>,
): ReadonlyArray<string> {
  if (entries.length === 0) return [];
  return [
    `  Expired unresolved: ${entries.length} terminal settlement(s) with a broadcast signature but no priced output (${entries
      .map((entry) => formatTerminalMint(entry))
      .join(", ")}) — operator reconciliation required`,
  ];
}

/** Lookup-unreachable terminal line for the human status output. */
function unavailableStatusLines(
  entries: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>,
): ReadonlyArray<string> {
  if (entries.length === 0) return [];
  return [
    `  Unavailable: ${entries.length} terminal settlement(s) — price/decimals lookup unreachable, value unknown (${entries
      .map((entry) => formatTerminalMint(entry.settlement))
      .join(", ")}) — retry later`,
  ];
}

/** Safety-pause state text for the human status output. */
function formatSafetyPauseStatus(safetyPause: SafetyPauseRecord | null): string {
  if (safetyPause === null) return "none";
  return safetyPause.resolvedAt === null
    ? `ACTIVE (${safetyPause.reason})`
    : `resolved (${safetyPause.reason})`;
}

/** SOL-denominated equity/drawdown view for status output (null = unknown). */
export interface SolEquityStatusView {
  readonly priceUsd: number | null;
  readonly equitySol: number | null;
  readonly baselineDay: string | null;
  readonly baselineSol: number | null;
  readonly dailyDrawdownPctSol: number | null;
  readonly gateEnabled: boolean;
  readonly maxDailyDrawdownPctSol: number;
}

/**
 * Build the SOL status view: today's persisted SOL baseline (a stale-day
 * baseline is not comparable and reads as unknown) vs current SOL equity.
 */
export function buildSolEquityView(input: {
  readonly solPriceUsd: number | null;
  readonly totalEquitySol: number | null | undefined;
  readonly walletKnown?: boolean | undefined;
  readonly baselineDay: string;
  readonly baselineSol: number | null | undefined;
  readonly todayUtc: string;
  readonly gateEnabled: boolean | undefined;
  readonly maxDailyDrawdownPctSol: number | undefined;
}): SolEquityStatusView {
  const isToday = input.baselineDay === input.todayUtc;
  const baselineSol = isToday ? (input.baselineSol ?? null) : null;
  const equitySol = input.totalEquitySol ?? null;
  // The persisted baseline includes the liquid wallet; comparing it against
  // positions-only equity (wallet read failed) would fabricate a huge
  // drawdown. Keep the equity display, but daily drawdown stays unknown.
  const drawdownEquitySol = input.walletKnown === false ? null : equitySol;
  return {
    priceUsd: input.solPriceUsd,
    equitySol,
    baselineDay: isToday ? input.baselineDay : null,
    baselineSol,
    dailyDrawdownPctSol: drawdownPct(baselineSol, drawdownEquitySol),
    gateEnabled: input.gateEnabled === true,
    maxDailyDrawdownPctSol: input.maxDailyDrawdownPctSol ?? 0,
  };
}

/** Human status lines for the SOL view (empty when nothing is known). */
export function solDailyStatusLinesFor(view: SolEquityStatusView): string[] {
  const lines: string[] = [];
  if (view.equitySol !== null) {
    lines.push(
      `  Equity (SOL): ${view.equitySol.toFixed(4)} SOL @ $${(view.priceUsd ?? 0).toFixed(2)}`,
    );
  }
  if (view.dailyDrawdownPctSol !== null) {
    lines.push(
      `  Daily SOL drawdown: ${view.dailyDrawdownPctSol.toFixed(2)}%${view.gateEnabled ? ` (gate ${view.maxDailyDrawdownPctSol}%)` : " (telemetry only)"}`,
    );
  }
  return lines;
}

function formatCapitalEfficiencyStatusLine(efficiency: CapitalEfficiency): string {
  const pct = (value: number | null): string => (value === null ? "n/a" : `${value.toFixed(1)}%`);
  const idle = efficiency.idleCashUsd === null ? "n/a" : `$${efficiency.idleCashUsd.toFixed(2)}`;
  const largest =
    efficiency.largestPositionSharePct === null
      ? "n/a"
      : `${efficiency.largestPositionSharePct.toFixed(1)}%`;
  return (
    `  Capital:     deployed $${efficiency.deployedUsd.toFixed(2)} (${pct(efficiency.deploymentPct)}), ` +
    `idle cash ${idle}, slots ${efficiency.slotsUsed}/${efficiency.slotsMax} (${pct(efficiency.slotUtilizationPct)}), ` +
    `largest position ${largest}`
  );
}

export const statusCommand = new Command("status")
  .description("Show current agent status for humans and agent runtimes")
  .option("-j, --json", "Output as JSON for agent consumption")
  .option("-m, --message", "Output a short markdown summary for messaging apps")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism status                 # Human-readable status summary
  $ prism status --json          # JSON output for agents / skills
  $ prism status --message       # Markdown summary for Telegram/Discord/Slack/WhatsApp

The status command reads from the local SQLite database and is safe to call
from agent skills or cron jobs. It does not require the engine to be running.
When terminal settlements with unspent balance exist, classifying them
(Stranded vs dust vs unpriceable) performs price/decimals lookups against the
network; with no stranded settlements it is fully offline.`,
  )
  .action(async (opts: { json?: boolean; message?: boolean }) => {
    try {
      const program = buildProgram();
      await Effect.runPromise(
        // oxlint-disable-next-line complexity -- status report assembly across DB, portfolio, autonomy, System One.
        Effect.gen(function* () {
          const db = yield* DbService;
          const audit = yield* AuditService;
          const config = yield* ConfigService;

          const positions = yield* readPositionsWithPending(db);
          const recentAudit = yield* audit.getRecentDecisions(10);
          const walletBalanceUsd = yield* readCliWalletBalance();
          const solPriceUsd = yield* readCliSolPriceUsd();
          const summary = computeSummaryWithEquity(positions, walletBalanceUsd, solPriceUsd);
          const equityForEntryCap = config.paperTrading
            ? config.paperPortfolioUsd
            : summary.walletKnown
              ? summary.totalEquityUsd
              : undefined;
          const entryCapConflicts = diagnoseEntryCapConflicts({
            entrySizeFloorUsd: config.entrySizeFloorUsd,
            minEntrySizeUsd: config.minEntrySizeUsd,
            minEntrySizePct: config.minEntrySizePct,
            maxOpenPositions: config.maxOpenPositions,
            maxEntrySizeUsd: config.maxEntrySizeUsd,
            maxEntrySizePct: config.maxEntrySizePct,
            maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
            equityUsd: equityForEntryCap,
            hotWindowEnabled: config.hotWindowEnabled,
            hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
            hotWindowMinSharePct: config.hotWindowMinSharePct,
            hotWindowMaxSharePct: config.hotWindowMaxSharePct,
            hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
            hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
            launchScanEnabled: config.launchScanEnabled,
            launchExecutionEnabled: config.launchExecutionEnabled,
            launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
            mintAuthorityRunnerEnabled: config.marketScanAllowMintAuthorityRunner,
            mintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
          });
          const effectiveWallet = resolveEffectivePubkey();
          const walletAddress = resolveStatusWalletAddress(effectiveWallet);
          const autonomousWalletAddress = walletAddress ?? "paper";
          const autonomous = {
            candidates: yield* db.listTokenCandidates(
              autonomousWalletAddress,
              config.agentInstanceId,
            ),
            operations: yield* db.listExecutionOperations(
              autonomousWalletAddress,
              config.agentInstanceId,
            ),
            settlements: yield* db.listSettlementJobs(
              autonomousWalletAddress,
              config.agentInstanceId,
            ),
            safetyPause: yield* db.getSafetyPause(autonomousWalletAddress, config.agentInstanceId),
          };

          // SOL-denominated daily view: today's persisted SOL baseline (when
          // the engine seeded one) vs current SOL equity at the live price.
          // A stale-day baseline is not comparable and reads as unknown.
          const solBaseline = yield* loadDailyEquityBaseline(db, {
            walletAddress: autonomousWalletAddress,
            agentInstanceId: config.agentInstanceId,
          });
          const solEquityView = buildSolEquityView({
            solPriceUsd,
            totalEquitySol: summary.totalEquitySol,
            walletKnown: summary.walletKnown,
            baselineDay: solBaseline.day,
            baselineSol: solBaseline.equitySol,
            todayUtc: new Date().toISOString().slice(0, 10),
            gateEnabled: config.solDailyDrawdownEnabled,
            maxDailyDrawdownPctSol: config.maxSolDailyDrawdownPct,
          });
          const solDailyStatusLines = solDailyStatusLinesFor(solEquityView);
          const paperFidelity = isPaperParityProfile(config);

          yield* db.pruneProposals(Date.now(), config.agentProposalStaleMs);
          const queuedProposals = yield* db.listProposals({
            statuses: ["pending", "approved"],
          });
          const pendingProposals = queuedProposals.filter((p) => p.status === "pending").length;
          const approvedProposals = queuedProposals.filter((p) => p.status === "approved").length;

          const activePositions = positions.filter((p) => p.paperExitedAt === null);
          const pendingClosePositions = activePositions.filter(
            (position) => position.closePendingVerificationAt != null,
          );
          const capitalEfficiency = computeCapitalEfficiency({
            positions: activePositions,
            totalEquityUsd: summary.totalEquityUsd,
            walletBalanceUsd: summary.walletBalanceUsd,
            walletKnown: summary.walletKnown,
            slotsMax: config.maxOpenPositions,
          });

          function loadSnapshotPrices(): Effect.Effect<Map<string, number>> {
            return Effect.gen(function* () {
              const prices = new Map<string, number>();
              for (const pos of activePositions) {
                const price = yield* db
                  .getLatestSnapshotPrice(pos.poolAddress)
                  .pipe(Effect.catch(() => Effect.succeed(null)));
                if (price != null) prices.set(pos.poolAddress, price);
              }
              return prices;
            });
          }
          const prices = yield* loadSnapshotPrices();
          const shadowHedgeByPositionId = yield* readShadowHedgeStates(db, activePositions);
          const dbPath = process.env.SQLITE_DB_PATH ?? getPrismDbPath();
          const systemOneTarget = resolveSystemOneTarget(config);
          const systemOneDayStart = Math.floor(Date.now() / 86_400_000) * 86_400_000;
          const systemOneStats = db.getSystemOneDailyStats
            ? yield* db
                .getSystemOneDailyStats(systemOneDayStart)
                .pipe(Effect.catch(() => Effect.succeed({ calls: 0, estimatedSpendUsd: 0 })))
            : { calls: 0, estimatedSpendUsd: 0 };
          const persistedBreakerRaw =
            db.getMetadata != null
              ? yield* db
                  .getMetadata(SYSTEMONE_BREAKER_STATE_METADATA_KEY)
                  .pipe(Effect.catch(() => Effect.succeed(null)))
              : null;
          const systemOne = buildSystemOneStatusSummary({
            enabled: config.systemOneEnabled === true,
            provider: systemOneTarget.provider,
            model: systemOneTarget.model,
            callsToday: systemOneStats.calls,
            estimatedSpendUsd: systemOneStats.estimatedSpendUsd,
            breakerOpen: persistedSystemOneBreakerOpen(persistedBreakerRaw, Date.now()),
          });

          const hasDb = positions.length > 0 || recentAudit.length > 0;
          const lastActivityAt = lastDecisionTimestamp(recentAudit);
          const lock = readLockfile();
          const runningProcess = findRunningEngineProcess();
          const running = isEngineRunning(
            lock,
            runningProcess,
            hasDb,
            lastActivityAt,
            config.scanIntervalMs,
          );

          function buildStatusJson(runningFlag: boolean): StatusJsonOutput {
            const json: StatusJsonOutput = {
              running: runningFlag,
              dbPath,
              timestamp: new Date().toISOString(),
              proposals: {
                mode: config.agentProposalMode,
                pending: pendingProposals,
                approved: approvedProposals,
              },
              systemOne,
              portfolio: summary,
              capitalEfficiency,
              solEquity: solEquityView,
              paperFidelity: {
                isParity: paperFidelity.isParity,
                mode: paperFidelity.mode,
                banner: paperFidelity.banner,
              },
              positions: toJsonOutput(activePositions, prices, null, null, shadowHedgeByPositionId)
                .positions,
              recentDecisions: recentAudit.slice(0, 10).map((d) => ({
                timestamp: new Date(d.timestamp).toISOString(),
                action: d.action,
                pool: d.poolAddress,
                confidence: d.confidence,
                reasoning: d.reasoning,
                executed: d.executed,
                paperTrading: d.paperTrading,
              })),
              diagnostics: entryCapConflicts.map((conflict) => ({
                code: conflict.code,
                message: conflict.message,
                recommendations: conflict.recommendations,
              })),
              autonomous: {
                mode: config.autonomousTokenMode,
                walletAddress,
                agentInstanceId: config.agentInstanceId,
                candidates: autonomous.candidates.map((candidate) => ({
                  id: candidate.id,
                  state: candidate.state,
                  poolAddress: candidate.poolAddress,
                  tokenMint: candidate.tokenMint,
                  healthyScanCount: candidate.healthyScanCount,
                  updatedAt: new Date(candidate.updatedAt).toISOString(),
                })),
                operations: autonomous.operations.map((operation) => ({
                  id: operation.id,
                  candidateId: operation.candidateId,
                  positionId: operation.positionId,
                  type: operation.operationType,
                  status: operation.status,
                  poolAddress: operation.poolAddress,
                  tokenMint: operation.tokenMint,
                  txSignature: operation.txSignature,
                  error: operation.error,
                  updatedAt: new Date(operation.updatedAt).toISOString(),
                })),
                settlements: autonomous.settlements.map((settlement) => ({
                  id: settlement.id,
                  positionId: settlement.positionId,
                  status: settlement.status,
                  poolAddress: settlement.poolAddress,
                  tokenMint: settlement.tokenMint,
                  amountAtomic: settlement.amountAtomic,
                  confirmedOutputAtomic: settlement.confirmedOutputAtomic,
                  attempts: settlement.attempts,
                  nextRetryAt:
                    settlement.nextRetryAt === null
                      ? null
                      : new Date(settlement.nextRetryAt).toISOString(),
                  expiresAt: new Date(settlement.expiresAt).toISOString(),
                  createdAt: new Date(settlement.createdAt).toISOString(),
                  txSignature: settlement.txSignature,
                  error: settlement.error,
                })),
                safetyPause:
                  autonomous.safetyPause === null
                    ? null
                    : {
                        active: autonomous.safetyPause.resolvedAt === null,
                        reason: autonomous.safetyPause.reason,
                        triggeredAt: new Date(autonomous.safetyPause.triggeredAt).toISOString(),
                        resolvedAt:
                          autonomous.safetyPause.resolvedAt === null
                            ? null
                            : new Date(autonomous.safetyPause.resolvedAt).toISOString(),
                      },
              },
            };
            return json;
          }

          if (opts.json) {
            console.log(JSON.stringify(buildStatusJson(running), null, 2));
            return;
          }

          function buildMessageSummary(): string {
            const pnlEmoji = summary.totalUnrealizedPnlUsd >= 0 ? "🟢" : "🔴";
            const positionLines =
              activePositions.length === 0
                ? ["No open positions."]
                : activePositions.map((p) => {
                    const pnl = p.currentValueUsd - p.depositedUsd;
                    const emoji = pnl >= 0 ? "🟢" : "🔴";
                    return `${emoji} ${p.tokenXSymbol}/${p.tokenYSymbol}: $${p.currentValueUsd.toFixed(2)} (${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)})`;
                  });
            const decisionLines =
              recentAudit.length === 0
                ? ["No recent decisions."]
                : recentAudit.slice(0, 3).map((d) => {
                    const pool = `${d.poolAddress.slice(0, 6)}...${d.poolAddress.slice(-4)}`;
                    return `• ${d.action} ${pool} — ${(d.confidence * 100).toFixed(0)}% confidence`;
                  });
            const lines = [
              "🔺 *Prism Status*",
              "",
              `Positions: ${activePositions.length - pendingClosePositions.length} active + ${pendingClosePositions.length} pending close`,
              `Deposited: $${summary.totalDepositedUsd.toFixed(2)}`,
              `Current:   $${summary.totalCurrentValueUsd.toFixed(2)}`,
              ...(summary.walletKnown
                ? [`Wallet:    $${(summary.walletBalanceUsd ?? 0).toFixed(2)}`]
                : []),
              `Equity:    $${summary.totalEquityUsd.toFixed(2)}`,
              ...(capitalEfficiency.deploymentPct !== null
                ? [
                    `Deployed:  ${capitalEfficiency.deploymentPct.toFixed(1)}% (${capitalEfficiency.slotsUsed}/${capitalEfficiency.slotsMax} slots)`,
                  ]
                : []),
              `Fees:      $${summary.totalFeesClaimedUsd.toFixed(2)}`,
              ...(summary.totalRewardsClaimedUsd > 0
                ? [`Rewards:   $${summary.totalRewardsClaimedUsd.toFixed(2)}`]
                : []),
              `Unrealized: ${pnlEmoji} $${summary.totalUnrealizedPnlUsd.toFixed(2)} (${summary.totalUnrealizedPnlPct.toFixed(2)}%)`,
              "",
              "*Open positions*",
              ...positionLines,
              "",
              "*Recent decisions*",
              ...decisionLines,
            ];
            if (entryCapConflicts.length > 0) {
              lines.push("", `⚠️ ${formatEntryCapConflict(entryCapConflicts[0]!)}`);
            }
            if (config.agentProposalMode === "supervised") {
              lines.push("", "Proposals: supervised (prism proposals)");
            }
            return lines.join("\n");
          }

          if (opts.message) {
            console.log(buildMessageSummary());
            return;
          }

          const adapter = yield* AdapterService;

          // Issue #166: surface terminal settlements whose swap never
          // recovered the token so stranded capital stays visible until
          // the orphan sweep re-queues it. A terminal record is historical
          // only when a CONFIRMED settlement for the same mint is newer than
          // it (the sweep sold the token) — a terminal record NEWER than any
          // confirmed one is a recurring stranding and must stay visible.
          function collectNewestConfirmedAt(): Map<string, number> {
            const newestConfirmedAt = new Map<string, number>();
            for (const settlement of autonomous.settlements) {
              if (settlement.status !== "confirmed") continue;
              const previous = newestConfirmedAt.get(settlement.tokenMint);
              if (previous === undefined || settlement.createdAt > previous) {
                newestConfirmedAt.set(settlement.tokenMint, settlement.createdAt);
              }
            }
            return newestConfirmedAt;
          }
          const newestConfirmedAt = collectNewestConfirmedAt();
          const strandedCandidates = autonomous.settlements.filter(
            (settlement) =>
              settlement.status === "terminal" &&
              settlement.confirmedOutputAtomic === null &&
              (newestConfirmedAt.get(settlement.tokenMint) ?? -1) < settlement.createdAt,
          );

          // Issue #183: classify against the sweep's dust policy. Prices are
          // batched into ONE call (all candidates known upfront); decimals
          // run with bounded concurrency so a stranded-token burst cannot
          // fire unbounded parallel RPC. Classification is three-way:
          // - stranded — priceable value at/above SETTLEMENT_DUST_USD (the
          //   sweep deliberately re-queues nothing here; real capital).
          // - dust — priceable value below the cutoff (intentionally never
          //   re-queued; excluded from the report).
          // - unpriceable — no resolvable price/decimals (genuinely
          //   unquotable mint, or a malformed/defective lookup): cannot be
          //   valued, surfaced on its own line.
          // - unavailable — the decimals/RPC lookup failed with an outage
          //   error: distinct from unpriceable so an outage never mislabels
          //   real stranded capital as worthless dust.
          const candidateMints = [...new Set(strandedCandidates.map((s) => s.tokenMint))];

          // Wallet-holding channel: a terminal job whose mint balance is 0
          // holds no stranded capital (recovered/phantom — field forensic
          // 2026-12-13). Per-mint balance reads, NOT the aggregate snapshot:
          // that one degrades to an empty map when SPL enumeration fails,
          // which would phantom every mint. Only with a wallet; a failed
          // read stays UNKNOWN (absent from the map) and the price
          // classification below stands unchanged.
          function lookupWalletBalances(
            mints: ReadonlyArray<string>,
          ): Effect.Effect<Map<string, bigint>> {
            if (!adapter.hasWallet() || mints.length === 0) {
              return Effect.succeed(new Map<string, bigint>());
            }
            return Effect.all(
              mints.map((mint) =>
                adapter.getTokenBalance(mint).pipe(
                  Effect.map((balance) => ({ mint, balance })),
                  Effect.catchCause(() => Effect.succeed(null)),
                ),
              ),
              { concurrency: 4 },
            ).pipe(
              Effect.map((results) => {
                const balances = new Map<string, bigint>();
                for (const result of results) {
                  if (result !== null) balances.set(result.mint, result.balance);
                }
                return balances;
              }),
            );
          }
          const walletBalanceLookup = yield* lookupWalletBalances(candidateMints);
          // Known-zero mints classify as recovered without price/decimals work.
          const priceableMints = candidateMints.filter(
            (mint) => walletBalanceLookup.get(mint) !== 0n,
          );

          // Price channel: fetchTokenPrices NEVER fails — every source
          // (Helius/Jupiter/CoinGecko) catches its own errors and returns {},
          // and unresolved mints come back as price 0 — so a total
          // price-provider outage is INDISTINGUISHABLE from a genuinely
          // unquotable mint at this API and classifies as Unpriceable (the
          // label is factual: no USD price resolved at query time). Only a
          // DEFECT (sync throw from a malformed mint) is caught here, with a
          // per-mint fallback so one bad mint cannot label every candidate.
          // useFallback: false — the default serves the hardcoded fallback
          // prices (SOL at $165, USDC/USDT/... at $1) as if measured during
          // a total outage, which would report stranded capital at
          // FABRICATED values (the wallet-reconciliation path avoids them
          // for the same reason).
          function lookupStrandedPrices(
            mints: ReadonlyArray<string>,
          ): Effect.Effect<Map<string, StrandedLookup>> {
            const resolvePriceForMint = (mint: string) =>
              adapter.getTokenPrices([mint], { useFallback: false }).pipe(
                Effect.map((p) => {
                  const price = p[mint] ?? 0;
                  return {
                    mint,
                    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                    state: (price > 0 ? "ok" : "unpriceable") as StrandedLookupState,
                    value: price,
                  };
                }),
                Effect.catchCause(() =>
                  Effect.succeed({ mint, state: "unpriceable" as const, value: 0 }),
                ),
              );
            return adapter.getTokenPrices(mints, { useFallback: false }).pipe(
              Effect.map((fetched) => {
                const entries = mints.map((mint) => {
                  const price = fetched[mint] ?? 0;
                  return [
                    mint,
                    {
                      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
                      state: (price > 0 ? "ok" : "unpriceable") as StrandedLookupState,
                      value: price,
                    },
                  ] as const;
                });
                return new Map(entries);
              }),
              // Batch defect: one malformed mint must not label every candidate
              // Unpriceable — fall back to per-mint fetches, deduplicated (one
              // fetch per unique mint, not per settlement).
              Effect.catchCause(() =>
                Effect.all(mints.map(resolvePriceForMint), { concurrency: 4 }).pipe(
                  Effect.map((results) => new Map(results.map((r) => [r.mint, r]))),
                ),
              ),
            );
          }
          const priceLookup = yield* lookupStrandedPrices(priceableMints);

          // Decimals channel: getTokenDecimals DOES fail typed, and the error
          // message distinguishes an RPC outage (→ Unavailable) from the
          // adapter's "Cannot resolve decimals for mint X" unresolvable case
          // (→ Unpriceable — a retry can never succeed). Deduplicated per
          // unique mint, bounded concurrency.
          function lookupStrandedDecimals(
            mints: ReadonlyArray<string>,
          ): Effect.Effect<Map<string, StrandedLookup>> {
            return Effect.gen(function* () {
              const decimalsLookup = new Map<string, StrandedLookup>();
              yield* Effect.all(
                mints
                  .filter((mint) => priceLookup.get(mint)?.state === "ok")
                  .map((mint) =>
                    adapter.getTokenDecimals(mint).pipe(
                      Effect.map((decimals) => {
                        const state: StrandedLookupState = decimals > 0 ? "ok" : "unpriceable";
                        return { mint, state, value: decimals };
                      }),
                      Effect.catch((err) =>
                        Effect.succeed({
                          mint,
                          state: decimalsFailureState(err),
                          value: 0,
                        }),
                      ),
                      Effect.catchCause(() =>
                        Effect.succeed({ mint, state: "unpriceable" as const, value: 0 }),
                      ),
                    ),
                  ),
                { concurrency: 4 },
              ).pipe(
                Effect.map((results) => {
                  for (const r of results) decimalsLookup.set(r.mint, r);
                  return results;
                }),
              );
              return decimalsLookup;
            });
          }
          const decimalsLookup = yield* lookupStrandedDecimals(
            priceableMints.filter((mint) => priceLookup.get(mint)?.state === "ok"),
          );

          function classifySettlement(settlement: (typeof autonomous.settlements)[number]) {
            const price = priceLookup.get(settlement.tokenMint) ?? {
              state: "unpriceable" as const,
              value: 0,
            };
            const decimals = decimalsLookup.get(settlement.tokenMint) ?? {
              state: "unpriceable" as const,
              value: 0,
            };
            return {
              settlement,
              ...classifyStrandedSettlement({
                priceState: price.state,
                priceUsd: price.value,
                decimalsState: decimals.state,
                decimals: decimals.value,
                amountAtomic: settlement.amountAtomic,
                dustUsd: config.settlementDustUsd,
                walletBalanceAtomic: walletBalanceLookup.get(settlement.tokenMint) ?? null,
              }),
            };
          }
          const strandedClassification = strandedCandidates.map(classifySettlement);
          const strandedSettlements = strandedClassification.filter(
            (entry): entry is typeof entry & { valueUsd: number } => entry.kind === "stranded",
          );
          const unpriceableStranded = strandedClassification.filter(
            (entry) => entry.kind === "unpriceable",
          );
          const unavailableStranded = strandedClassification.filter(
            (entry) => entry.kind === "unavailable",
          );
          const recoveredStranded = strandedClassification.filter(
            (entry) => entry.kind === "recovered",
          );

          // Issue #196: settlements progressing per policy (retryable with a
          // scheduled nextRetryAt) no longer latch settlement_overdue — but a
          // job past the max-pending window that is not final still deserves
          // operator visibility, so surface it on its own line (monitor, not
          // halt). No nextRetryAt freshness requirement: with the deliberately
          // fast early backoff, a retry stamped at cycle start can already be
          // in the past when status samples mid-cycle — the line must show
          // the storm, not hide it. Oldest first so the longest-running
          // stalls are the ones identified.
          const staleRetryingSettlements = autonomous.settlements
            .filter(
              (settlement) =>
                settlement.status !== "confirmed" &&
                settlement.status !== "terminal" &&
                Date.now() - settlement.createdAt > config.settlementMaxPendingMs,
            )
            .sort((a, b) => a.createdAt - b.createdAt);
          // Broadcast settlements that expired without priced output
          // evidence: terminal, so they never latch the pause — but the
          // swap's proceeds are unaccounted until an operator reconciles
          // them from chain. Surfaced regardless of output sentinels.
          const expiredUnresolvedSettlements = autonomous.settlements
            .filter(isExpiredUnresolvedSettlement)
            .sort((a, b) => a.createdAt - b.createdAt);

          // Acceptance for issue #167: an active settlement_overdue pause
          // names the non-terminal jobs keeping it latched (oldest first).
          function buildLatchedByLines(): ReadonlyArray<string> {
            if (
              autonomous.safetyPause === null ||
              autonomous.safetyPause.resolvedAt !== null ||
              autonomous.safetyPause.reason !== "settlement_overdue"
            ) {
              return [];
            }
            const now = Date.now();
            const offenders = autonomous.settlements
              .filter((job) => job.status !== "confirmed" && job.status !== "terminal")
              .sort((a, b) => a.createdAt - b.createdAt)
              .slice(0, 3);
            if (offenders.length === 0) return [];
            return [
              `  Latched by: ${offenders
                .map(
                  (job) =>
                    `${job.id.slice(0, 8)}… ${job.status} ${((now - job.createdAt) / 3_600_000).toFixed(1)}h${job.error ? ` (${job.error})` : ""}`,
                )
                .join(", ")}`,
            ];
          }
          const latchedByLines = buildLatchedByLines();

          function buildHumanStatusOutput(): string {
            return [
              "Prism Status",
              "============",
              ...buildPortfolioStatusLines(
                dbPath,
                activePositions.length - pendingClosePositions.length,
                pendingClosePositions.length,
                summary,
                config.agentProposalMode,
                config.autonomousTokenMode,
                walletAddress,
              ),
              ...solDailyStatusLines,
              formatCapitalEfficiencyStatusLine(capitalEfficiency),
              ...(config.paperTrading ? [`  ${paperFidelity.banner}`] : []),
              ...systemOneStatusLines(systemOne),
              ...walletErrorStatusLines(effectiveWallet),
              ...entryCapConflicts.map(
                (conflict) => `  Entry cap:   WARNING — ${formatEntryCapConflict(conflict)}`,
              ),
              `  Candidates:  ${autonomous.candidates.length}`,
              `  Operations:  ${autonomous.operations.length}`,
              `  Settlements: ${autonomous.settlements.length}`,
              ...overdueStatusLines(staleRetryingSettlements),
              ...strandedStatusLines(strandedSettlements),
              ...recoveredStatusLines(recoveredStranded),
              ...unpriceableStatusLines(unpriceableStranded),
              ...unavailableStatusLines(unavailableStranded),
              ...expiredUnresolvedStatusLines(expiredUnresolvedSettlements),
              `  Safety pause: ${formatSafetyPauseStatus(autonomous.safetyPause)}`,
              ...latchedByLines,
              "",
              `  Recent decisions: ${recentAudit.length}`,
              ...recentAudit
                .slice(0, 5)
                .map(
                  (d) =>
                    `    ${d.action} ${d.poolAddress.slice(0, 16)}... (${d.confidence.toFixed(2)})`,
                ),
            ].join("\n");
          }

          console.log(buildHumanStatusOutput());
        }).pipe(Effect.provide(program)),
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Status command failed: ${message}`);
      console.error(`✗ Failed to load status: ${message}`);
      process.exit(1);
    }
  });
