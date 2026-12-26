import { Command } from "commander";
import * as Effect from "effect/Effect";
import { DbService, AdapterService, type AdapterApi, type DbApi } from "../engine/services.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import {
  type HarnessDiagnostic,
  type HarnessReadModel,
  type HarnessSafetyPauseView,
  type SolEquityStatusView,
} from "../engine/harness-read-model.js";
import { type CapitalEfficiency } from "../engine/capital-efficiency.js";
import { formatMarketStageStatusLines } from "../engine/market-stage-telemetry.js";
import { createLogger } from "../engine/logger.js";
import type { SettlementJobRecord } from "../engine/types.js";
import {
  buildStatusPayload,
  parseStatusLimit,
  type SystemOneStatusJson,
} from "./status-payload.js";
import { buildCliDbConfigLayer, resolveCliDbPath } from "./runtime.js";

export { buildSolEquityView } from "../engine/harness-read-model.js";
export type { SolEquityStatusView };
export type { StatusJsonOutput, SystemOneStatusJson } from "./status-payload.js";

interface EffectiveCliWallet {
  readonly pubkey: string;
  readonly source: "env" | "keystore";
  readonly error?: string;
}

/** Overall bound for the live wallet + SOL reads on the online status path. */
const LIVE_WALLET_READ_TIMEOUT_MS = 1_500;

interface LiveWalletSnapshot {
  /** null = FAILED/unknown (never a fabricated stale balance). */
  readonly walletBalanceUsd: number | null;
  readonly solPriceUsd: number | null;
}

/** Run the live wallet and SOL reads concurrently under one bounded timeout. */
export function readLiveWalletSnapshot<R>(
  walletRead: Effect.Effect<number | null, never, R>,
  solRead: Effect.Effect<number | null, never, R>,
  timeoutMs: number = LIVE_WALLET_READ_TIMEOUT_MS,
): Effect.Effect<LiveWalletSnapshot, never, R> {
  return Effect.all([walletRead, solRead], { concurrency: 2 }).pipe(
    Effect.timeout(timeoutMs),
    Effect.map(([walletBalanceUsd, solPriceUsd]) => ({ walletBalanceUsd, solPriceUsd })),
    Effect.catchCause(() => Effect.succeed({ walletBalanceUsd: null, solPriceUsd: null })),
  );
}

const logger = createLogger("status-cli");

/** Outcome of a per-mint lookup (price or decimals), three channels:
 *  ok (resolved), unavailable (typed transport/provider failure), unpriceable
 *  (defect or no resolvable value). Collapsing the first two would mislabel
 *  real stranded capital as worthless dust during the exact outage window an
 *  operator checks status. */
export type StrandedLookupState = "ok" | "unavailable" | "unpriceable";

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
export function decimalsFailureState(cause: Error | null | undefined): StrandedLookupState {
  return cause?.message.includes("Cannot resolve decimals") === true
    ? "unpriceable"
    : "unavailable";
}

function lookupStateForPositive(value: number): StrandedLookupState {
  return value > 0 ? "ok" : "unpriceable";
}

/**
 * Issue #183: pure classification of a stranded terminal settlement against
 * the sweep's dust policy. A known zero wallet balance for the mint wins
 * first: the job is recovered/phantom and no capital is stranded. Priceable
 * value at/above `dustUsd` is real stranded capital; below the cutoff it is
 * dust (intentionally never re-queued, excluded from the report); an
 * unavailable lookup stays distinct from a genuinely unpriceable token.
 */
export function classifyStrandedSettlement(input: {
  readonly priceState: StrandedLookupState;
  readonly priceUsd: number;
  readonly decimalsState: StrandedLookupState;
  readonly decimals: number;
  readonly amountAtomic: string;
  readonly dustUsd: number;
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

function systemOneStatusLines(systemOne: SystemOneStatusJson): ReadonlyArray<string> {
  if (!systemOne.enabled) return [];
  const breaker =
    systemOne.breakerOpen === null ? "unknown" : systemOne.breakerOpen ? "open" : "closed";
  return [
    `  System One:  ${systemOne.provider}/${systemOne.model} — callsToday=${systemOne.callsToday} spendToday=$${systemOne.estimatedSpendUsd.toFixed(4)} breaker=${breaker} localSkipsToday=${systemOne.localSkipsToday}`,
  ];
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

/** PR-3 deployment-plan brief lines (empty when the plan is unknown). */
export function capitalDeploymentStatusLines(efficiency: CapitalEfficiency): string[] {
  const plan = efficiency.deploymentPlan;
  if (plan === undefined || !plan.known) return [];
  const money = (value: number | null): string => (value === null ? "n/a" : `$${value.toFixed(2)}`);
  const pct =
    plan.structuralDeploymentPct === null ? "n/a" : `${plan.structuralDeploymentPct.toFixed(1)}%`;
  const lines = [
    `  Deployment plan: ticket cap ${money(plan.perTicketCapUsd)} via ${plan.bindingConstraint}, ` +
      `max ${money(plan.structuralMaxDeployedUsd)} deployed at full slots (${pct}), ` +
      `${money(plan.idleCashUnderCapsUsd)} idle under caps`,
  ];
  for (const warning of plan.warnings) {
    lines.push(`  Deployment:  WARNING — ${warning}`);
  }
  return lines;
}

function settlementStatusLine(summary: HarnessReadModel["settlements"]): string {
  if (summary.readFailed) return "unreadable (settlement state unknown)";
  const notional =
    summary.pendingNotionalUsd === null
      ? `n/a (${summary.pendingUnpricedCount} unpriced)`
      : `$${summary.pendingNotionalUsd.toFixed(2)}`;
  return `${summary.totalCount} (${summary.pendingCount} pending ≈ ${notional})`;
}

function formatSafetyPauseStatus(safetyPause: HarnessSafetyPauseView | null): string {
  if (safetyPause === null) return "none";
  return safetyPause.active ? `ACTIVE (${safetyPause.reason})` : `resolved (${safetyPause.reason})`;
}

function isEntryCapDiagnostic(diagnostic: HarnessDiagnostic): boolean {
  return (
    diagnostic.code !== "cycle-stale" &&
    diagnostic.code !== "safety-pause-active" &&
    diagnostic.code !== "safety-pause-unreadable" &&
    diagnostic.code !== "settlements-unreadable" &&
    diagnostic.code !== "positions-unreadable"
  );
}

function formatDiagnosticWarning(diagnostic: HarnessDiagnostic): string {
  const options = diagnostic.recommendations.map((item) => `${item} (needs user approval)`);
  return `${diagnostic.message} — options: ${options.join("; ")}`;
}

function statusPnlText(model: HarnessReadModel): string {
  const summary = model.portfolio;
  const sign = summary.totalUnrealizedPnlUsd >= 0 ? "+" : "";
  return `${sign}$${summary.totalUnrealizedPnlUsd.toFixed(2)} (${summary.totalUnrealizedPnlPct.toFixed(2)}%)`;
}

function epochRegressionAlertText(model: HarnessReadModel): string | null {
  const regression = model.currentEpochRegression;
  if (!regression.tripped) return null;
  const delta = Math.abs(regression.delta ?? 0);
  if (regression.metric === "winrate-drop") {
    return `win rate down ${delta.toFixed(1)}pp`;
  }
  if (regression.metric === "net-pnl-drop") {
    return `net PnL down $${delta.toFixed(2)}`;
  }
  return "regression";
}

function statusAlertLines(model: HarnessReadModel): string[] {
  const lines: string[] = [];
  if (model.safetyPause?.active === true) {
    lines.push(
      `  ⚠ SAFETY PAUSE ACTIVE: ${model.safetyPause.reason} (since ${model.safetyPause.triggeredAt})`,
    );
  }
  if (model.positionsReadFailed) {
    lines.push(
      "  ⚠ POSITIONS UNREADABLE: position ledger read failed — exposure/realized PnL unknown, do not assume a flat book",
    );
  }
  if (model.proposals.pending > 0) {
    lines.push(`  ⚠ Pending proposals: ${model.proposals.pending} (run 'prism proposals')`);
  }
  const pendingClose = model.positions.filter((p) => p.pendingClose).length;
  if (pendingClose > 0) {
    lines.push(`  Pending EXIT: ${pendingClose} (chain verification, still counted as exposure)`);
  }
  const regressionText = epochRegressionAlertText(model);
  if (regressionText !== null) {
    const regression = model.currentEpochRegression;
    lines.push(
      `  ⚠ EPOCH REGRESSION (${regression.epochType ?? "unknown"} epoch ${regression.epoch ?? "?"}): ${regressionText} — see 'prism report' or 'prism epoch-regression'`,
    );
  }
  return lines;
}

function statusCoreLines(model: HarnessReadModel): string[] {
  const summary = model.portfolio;
  const pendingCloseCount = model.positions.filter((p) => p.pendingClose).length;
  const activeCount = model.positions.length - pendingCloseCount;
  const mode = model.paperTrading ? "paper" : "live";
  const walletLine = summary.walletKnown
    ? [`  Wallet:      $${(summary.walletBalanceUsd ?? 0).toFixed(2)}`]
    : [];
  const rewardLine =
    summary.totalRewardsClaimedUsd > 0
      ? [`  Rewards:     $${summary.totalRewardsClaimedUsd.toFixed(2)}`]
      : [];
  const realizedSign = summary.realizedPnlUsd >= 0 ? "+" : "";
  const netSign = summary.netIfClosedUsd >= 0 ? "+" : "";
  return [
    `  Instance:    ${model.instanceId}`,
    `  Mode:        ${mode}`,
    `  Database:    ${model.dbPath}`,
    `  Positions:   ${model.positionsReadFailed ? `${activeCount} active (UNKNOWN — ledger read failed)` : `${activeCount} active`}`,
    `  Deposited:   $${summary.totalDepositedUsd.toFixed(2)}`,
    `  Current:     $${summary.totalCurrentValueUsd.toFixed(2)}`,
    ...walletLine,
    `  Equity:      $${summary.totalEquityUsd.toFixed(2)}`,
    `  Fees:        $${summary.totalFeesClaimedUsd.toFixed(2)}`,
    ...rewardLine,
    `  Unrealized:  ${statusPnlText(model)}`,
    `  Realized:    ${realizedSign}$${summary.realizedPnlUsd.toFixed(2)}`,
    `  Net if closed: ${netSign}$${summary.netIfClosedUsd.toFixed(2)} (estimate)`,
    `  Proposals:   ${model.proposals.mode} (${model.proposals.pending} pending, ${model.proposals.approved} approved)`,
    `  Autonomous:  ${model.autonomous.mode} (${model.autonomous.walletAddress ?? "paper"})`,
  ];
}

function statusDiagnosticLines(
  model: HarnessReadModel,
  systemOne: SystemOneStatusJson,
  effectiveWallet: EffectiveCliWallet | null,
): string[] {
  // A configured wallet whose SDK failed to load (or whose key will not decode)
  // is NOT a paper run: say so where the read model reports the paper scope
  // instead of staying silent. Skip it when the effective-key check above
  // already reported the same cause, so the line is not printed twice.
  const walletErrorLine = (): string[] => {
    const effective = effectiveWallet?.error?.replace(/\.$/, "").trim();
    const modeled = model.walletAddressError?.trim();
    if (modeled === undefined || modeled === null || modeled === effective) return [];
    return [`  Wallet error: ${modeled}`];
  };
  const walletLines = [
    ...(effectiveWallet?.error ? [`  Wallet error: ${effectiveWallet.error}`] : []),
    ...walletErrorLine(),
  ];
  const conflictLines = model.diagnostics
    .filter(isEntryCapDiagnostic)
    .map((conflict) => `  Entry cap:   WARNING — ${formatDiagnosticWarning(conflict)}`);
  const staleLine = model.stale
    ? [
        `  Heartbeat:   STALE (last cycle ${model.lastCycle.timestamp ?? "never"}; threshold ${Math.round(model.lastCycle.staleAfterMs / 1000)}s)`,
      ]
    : [];
  return [
    ...solDailyStatusLinesFor(model.solEquity),
    formatCapitalEfficiencyStatusLine(model.capitalEfficiency),
    ...capitalDeploymentStatusLines(model.capitalEfficiency),
    ...(model.paperTrading ? [`  ${model.paperFidelity.banner}`] : []),
    ...systemOneStatusLines(systemOne),
    ...formatMarketStageStatusLines(model.marketStage),
    ...walletLines,
    ...conflictLines,
    ...staleLine,
    `  Last cycle:  ${model.lastCycle.timestamp ?? "never"} · skipped ${model.lastCycle.budgetSkipped} · rpc429s ${model.lastCycle.rpc429s}` +
      ` · failovers ${model.lastCycle.rpcFailovers} · budget-refused ${model.lastCycle.rpcBudgetExhausted}` +
      (model.lastCycle.rpcDegraded ? " · RPC DEGRADED" : ""),
    `  Candidates:  ${model.autonomous.candidates.length}`,
    `  Operations:  ${model.autonomous.operations.length}`,
    `  Settlements: ${settlementStatusLine(model.settlements)}`,
    `  Safety pause: ${model.safetyPauseReadFailed ? "unknown (read failed)" : formatSafetyPauseStatus(model.safetyPause)}`,
  ];
}

function recentDecisionLines(model: HarnessReadModel): string[] {
  const lines = [`  Recent decisions: ${model.recentDecisions.length}`];
  for (const d of model.recentDecisions.slice(0, 5)) {
    lines.push(`    ${d.action} ${d.poolAddress.slice(0, 16)}... (${d.confidence.toFixed(2)})`);
  }
  return lines;
}

function buildBaseStatusLines(
  model: HarnessReadModel,
  systemOne: SystemOneStatusJson,
  effectiveWallet: EffectiveCliWallet | null,
): string[] {
  return [
    "Prism Status",
    "============",
    ...statusAlertLines(model),
    ...statusCoreLines(model),
    ...statusDiagnosticLines(model, systemOne, effectiveWallet),
    "",
    ...recentDecisionLines(model),
  ];
}

function messagePositionLines(active: HarnessReadModel["positions"]): string[] {
  if (active.length === 0) return ["No open positions."];
  return active.map((p) => {
    const pnl = p.unrealizedPnlUsd;
    const emoji = pnl >= 0 ? "🟢" : "🔴";
    const sign = pnl >= 0 ? "+" : "";
    return `${emoji} ${p.poolName}: $${p.currentValueUsd.toFixed(2)} (${sign}$${pnl.toFixed(2)})`;
  });
}

function messageDecisionLines(model: HarnessReadModel): string[] {
  if (model.recentDecisions.length === 0) return ["No recent decisions."];
  return model.recentDecisions.slice(0, 3).map((d) => {
    const pool = `${d.poolAddress.slice(0, 6)}...${d.poolAddress.slice(-4)}`;
    return `• ${d.action} ${pool} — ${(d.confidence * 100).toFixed(0)}% confidence`;
  });
}

// oxlint-disable-next-line complexity -- alert line assembly for the chat summary.
function messageAlertLines(model: HarnessReadModel): string[] {
  const lines: string[] = [];
  if (model.safetyPause?.active === true) {
    lines.push("", `⚠️ *SAFETY PAUSE ACTIVE*: ${model.safetyPause.reason}`);
  }
  if (model.positionsReadFailed) {
    lines.push("", "⚠️ *POSITIONS UNREADABLE*: position ledger read failed — exposure/PnL unknown");
  }
  if (model.proposals.pending > 0) {
    lines.push("", `⚠️ Pending proposals: ${model.proposals.pending} (run \`prism proposals\`)`);
  }
  const firstConflict = model.diagnostics.find(isEntryCapDiagnostic);
  if (firstConflict !== undefined) lines.push("", `⚠️ ${formatDiagnosticWarning(firstConflict)}`);
  if (model.stale) {
    lines.push(
      "",
      `⚠️ Engine heartbeat stale (last cycle ${model.lastCycle.timestamp ?? "never"})`,
    );
  }
  const regressionText = epochRegressionAlertText(model);
  if (regressionText !== null) {
    const regression = model.currentEpochRegression;
    lines.push(
      "",
      `⚠️ *EPOCH REGRESSION* (${regression.epochType ?? "unknown"} epoch ${regression.epoch ?? "?"}): ${regressionText}`,
    );
  }
  return lines;
}

function messageSummaryLines(
  model: HarnessReadModel,
  pendingCloseCount: number,
  activeCount: number,
): string[] {
  const summary = model.portfolio;
  const pnlEmoji = summary.totalUnrealizedPnlUsd >= 0 ? "🟢" : "🔴";
  const walletLine = summary.walletKnown
    ? [`Wallet:    $${(summary.walletBalanceUsd ?? 0).toFixed(2)}`]
    : [];
  const rewardLine =
    summary.totalRewardsClaimedUsd > 0
      ? [`Rewards:   $${summary.totalRewardsClaimedUsd.toFixed(2)}`]
      : [];
  return [
    `Positions: ${activeCount} active + ${pendingCloseCount} pending close`,
    `Deposited: $${summary.totalDepositedUsd.toFixed(2)}`,
    `Current:   $${summary.totalCurrentValueUsd.toFixed(2)}`,
    ...walletLine,
    `Equity:    $${summary.totalEquityUsd.toFixed(2)}`,
    `Deployed:  ${model.capitalEfficiency.deploymentPct === null ? "n/a" : `${model.capitalEfficiency.deploymentPct.toFixed(1)}%`} (${model.capitalEfficiency.slotsUsed}/${model.capitalEfficiency.slotsMax} slots)`,
    `Fees:      $${summary.totalFeesClaimedUsd.toFixed(2)}`,
    ...rewardLine,
    `Unrealized: ${pnlEmoji} $${summary.totalUnrealizedPnlUsd.toFixed(2)} (${summary.totalUnrealizedPnlPct.toFixed(2)}%)`,
    `Realized:  $${summary.realizedPnlUsd.toFixed(2)}`,
    `Proposals: ${model.proposals.mode} — ${model.proposals.pending} pending / ${model.proposals.approved} approved`,
    ...(model.marketStage !== null ? [`Market stage: ${model.marketStage.stage}`] : []),
  ];
}

function buildMessageSummary(model: HarnessReadModel): string {
  const active = model.positions.filter((p) => !p.pendingClose);
  const pendingCloseCount = model.positions.length - active.length;
  const mode = model.paperTrading ? "paper" : "live";
  return [
    "🔺 *Prism Status*",
    "",
    `Instance: ${model.instanceId}`,
    `Mode: ${mode}`,
    ...messageAlertLines(model),
    "",
    ...messageSummaryLines(model, pendingCloseCount, active.length),
    "",
    "*Open positions*",
    ...messagePositionLines(active),
    "",
    "*Recent decisions*",
    ...messageDecisionLines(model),
  ].join("\n");
}

function formatTerminalMint(settlement: SettlementJobRecord): string {
  return `${(settlement.poolAddress || "?").slice(0, 8)}/${settlement.tokenMint.slice(0, 8)}`;
}

interface SettlementLineBuckets {
  readonly overdue: ReadonlyArray<SettlementJobRecord>;
  readonly stranded: ReadonlyArray<{
    readonly settlement: SettlementJobRecord;
    readonly valueUsd: number;
  }>;
  readonly recovered: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>;
  readonly unpriceable: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>;
  readonly unavailable: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>;
  readonly expiredUnresolved: ReadonlyArray<SettlementJobRecord>;
}

function formatSettlementNotificationLines(buckets: SettlementLineBuckets): string[] {
  const lines: string[] = [];
  if (buckets.overdue.length > 0) {
    lines.push(
      `  Overdue:     ${buckets.overdue.length} settlement(s) past the max-pending window and not final (${buckets.overdue
        .slice(0, 3)
        .map(
          (s) =>
            `${s.id.slice(0, 8)} ${s.status} ${((Date.now() - s.createdAt) / 3_600_000).toFixed(1)}h${s.error ? ` (${s.error})` : ""}`,
        )
        .join(", ")}) — monitor for recovery`,
    );
  }
  if (buckets.stranded.length > 0) {
    lines.push(
      `  Stranded:    ${buckets.stranded.length} terminal settlement(s) with unspent balance (${buckets.stranded
        .map((e) => `${formatTerminalMint(e.settlement)} ($${e.valueUsd.toFixed(2)})`)
        .join(", ")}) — see --json for details`,
    );
  }
  if (buckets.recovered.length > 0) {
    lines.push(
      `  Recovered:   ${buckets.recovered.length} terminal settlement(s) against a zero wallet balance — exhausted/phantom jobs, excluded from stranded capital (${buckets.recovered
        .map((e) => formatTerminalMint(e.settlement))
        .join(", ")})`,
    );
  }
  if (buckets.unpriceable.length > 0) {
    lines.push(
      `  Unpriceable: ${buckets.unpriceable.length} terminal settlement(s) with no USD price resolved at query time — cannot value, left in wallet (${buckets.unpriceable
        .map((e) => formatTerminalMint(e.settlement))
        .join(", ")})`,
    );
  }
  if (buckets.unavailable.length > 0) {
    lines.push(
      `  Unavailable: ${buckets.unavailable.length} terminal settlement(s) — price/decimals lookup unreachable, value unknown (${buckets.unavailable
        .map((e) => formatTerminalMint(e.settlement))
        .join(", ")}) — retry later`,
    );
  }
  if (buckets.expiredUnresolved.length > 0) {
    lines.push(
      `  Expired unresolved: ${buckets.expiredUnresolved.length} terminal settlement(s) with a broadcast signature but no priced output (${buckets.expiredUnresolved
        .map((s) => formatTerminalMint(s))
        .join(", ")}) — operator reconciliation required`,
    );
  }
  return lines;
}

function collectSettlementBuckets(
  settlements: ReadonlyArray<SettlementJobRecord>,
  classifications: ReadonlyArray<
    ({ readonly settlement: SettlementJobRecord } & StrandedSettlementClassification) | null
  >,
  maxPendingMs: number,
): SettlementLineBuckets {
  const now = Date.now();
  const overdue = settlements
    .filter(
      (s) =>
        s.status !== "confirmed" && s.status !== "terminal" && now - s.createdAt > maxPendingMs,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  const expiredUnresolved = settlements
    .filter(isExpiredUnresolvedSettlement)
    .sort((a, b) => a.createdAt - b.createdAt);
  const stranded: Array<{ settlement: SettlementJobRecord; valueUsd: number }> = [];
  const recovered: Array<{ settlement: SettlementJobRecord }> = [];
  const unpriceable: Array<{ settlement: SettlementJobRecord }> = [];
  const unavailable: Array<{ settlement: SettlementJobRecord }> = [];
  for (const entry of classifications) {
    if (entry === null) continue;
    if (entry.kind === "stranded")
      stranded.push({ settlement: entry.settlement, valueUsd: entry.valueUsd });
    else if (entry.kind === "recovered") recovered.push({ settlement: entry.settlement });
    else if (entry.kind === "unpriceable") unpriceable.push({ settlement: entry.settlement });
    else if (entry.kind === "unavailable") unavailable.push({ settlement: entry.settlement });
  }
  return { overdue, stranded, recovered, unpriceable, unavailable, expiredUnresolved };
}

/** Build settlement notification lines for the human output (network best-effort). */
function buildHumanSettlementLines(
  db: DbApi,
  config: AppConfig,
  model: HarnessReadModel,
): Effect.Effect<string[], never, AdapterService> {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    const wallet = model.autonomous.walletAddress ?? "paper";
    const settlements = yield* db
      .listSettlementJobs(wallet, config.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<SettlementJobRecord>>([])));
    const newestConfirmedAt = new Map<string, number>();
    for (const settlement of settlements) {
      if (settlement.status !== "confirmed") continue;
      const previous = newestConfirmedAt.get(settlement.tokenMint);
      if (previous === undefined || settlement.createdAt > previous) {
        newestConfirmedAt.set(settlement.tokenMint, settlement.createdAt);
      }
    }
    const strandedCandidates = settlements.filter(
      (settlement) =>
        settlement.status === "terminal" &&
        settlement.confirmedOutputAtomic === null &&
        (newestConfirmedAt.get(settlement.tokenMint) ?? -1) < settlement.createdAt,
    );
    if (strandedCandidates.length === 0) {
      return formatSettlementNotificationLines(
        collectSettlementBuckets(settlements, [], config.settlementMaxPendingMs),
      );
    }
    const mints = [...new Set(strandedCandidates.map((s) => s.tokenMint))];
    const walletBalances = new Map<string, bigint>();
    if (adapter.hasWallet()) {
      const results = yield* Effect.all(
        mints.map((mint) =>
          adapter.getTokenBalance(mint).pipe(
            Effect.map((balance) => ({ mint, balance })),
            Effect.catchCause(() => Effect.succeed(null)),
          ),
        ),
        { concurrency: 4 },
      );
      for (const result of results) {
        if (result !== null) walletBalances.set(result.mint, result.balance);
      }
    }
    const priceableMints = mints.filter((mint) => walletBalances.get(mint) !== 0n);
    const priceLookup = yield* lookupStrandedPrices(adapter, priceableMints);
    const decimalsLookup = yield* lookupStrandedDecimals(adapter, priceLookup, priceableMints);
    const classifications = strandedCandidates.map((settlement) => {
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
          walletBalanceAtomic: walletBalances.get(settlement.tokenMint) ?? null,
        }),
      };
    });
    return formatSettlementNotificationLines(
      collectSettlementBuckets(settlements, classifications, config.settlementMaxPendingMs),
    );
  });
}

function lookupStrandedPrices(
  adapter: AdapterApi,
  mints: ReadonlyArray<string>,
): Effect.Effect<Map<string, StrandedLookup>, never> {
  const resolvePriceForMint = (
    mint: string,
  ): Effect.Effect<{ readonly mint: string } & StrandedLookup, never> =>
    adapter.getTokenPrices([mint], { useFallback: false }).pipe(
      Effect.map((p) => {
        const price = p[mint] ?? 0;
        return {
          mint,
          state: lookupStateForPositive(price),
          value: price,
        };
      }),
      Effect.catchCause(() => Effect.succeed({ mint, state: "unpriceable" as const, value: 0 })),
    );
  return adapter.getTokenPrices(mints, { useFallback: false }).pipe(
    Effect.map((fetched) => {
      const entries: Array<[string, StrandedLookup]> = mints.map((mint) => {
        const price = fetched[mint] ?? 0;
        return [mint, { state: lookupStateForPositive(price), value: price }];
      });
      return new Map<string, StrandedLookup>(entries);
    }),
    Effect.catchCause(() =>
      Effect.all(mints.map(resolvePriceForMint), { concurrency: 4 }).pipe(
        Effect.map(
          (results) => new Map(results.map((r) => [r.mint, { state: r.state, value: r.value }])),
        ),
      ),
    ),
  );
}

function lookupStrandedDecimals(
  adapter: AdapterApi,
  priceLookup: ReadonlyMap<string, StrandedLookup>,
  mints: ReadonlyArray<string>,
): Effect.Effect<Map<string, StrandedLookup>, never> {
  return Effect.gen(function* () {
    const decimalsLookup = new Map<string, StrandedLookup>();
    const results = yield* Effect.all(
      mints
        .filter((mint) => priceLookup.get(mint)?.state === "ok")
        .map((mint) =>
          adapter.getTokenDecimals(mint).pipe(
            Effect.map((decimals) => ({
              mint,
              state: lookupStateForPositive(decimals),
              value: decimals,
            })),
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
    );
    for (const result of results) {
      decimalsLookup.set(result.mint, { state: result.state, value: result.value });
    }
    return decimalsLookup;
  });
}

export const statusCommand = new Command("status")
  .description("Show current agent status for humans and agent runtimes")
  .option("-j, --json", "Output as JSON for agent consumption")
  .option("-m, --message", "Output a short markdown summary for messaging apps")
  .option("--offline", "DB-only inspection: zero RPC/network reads (instant)")
  .option("--limit <n>", "Max recent decision rows included in JSON output (1-100)", "20")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism status                 # Human-readable status summary
  $ prism status --json          # JSON output for agents / skills
  $ prism status --json --offline --limit 50  # DB-only, bounded, zero RPC
  $ prism status --message       # Markdown summary for Telegram/Discord/Slack/WhatsApp

The status command reads the shared DB-backed harness read model and is safe
to call from agent skills or cron jobs. It does not require the engine to be
running. --offline skips wallet/SOL RPC reads for instant DB-only results.`,
  )
  .action(
    async (opts: { json?: boolean; message?: boolean; offline?: boolean; limit?: string }) => {
      try {
        const limit = parseStatusLimit(opts.limit);
        const offline = opts.offline === true;
        const json = opts.json === true;
        const message = opts.message === true;
        const dbPath = resolveCliDbPath();
        // Online paths (including `--json`) keep the live wallet/SOL reads and
        // lazily build the adapter layer; `--offline` stays on the DB+Config
        // layer (no adapter import, no SDK graph).
        const liveReads = !offline;
        const loadPayload = (
          walletBalanceUsd: number | null | undefined,
          solPriceUsd: number | null | undefined,
        ) =>
          Effect.gen(function* () {
            const db = yield* DbService;
            const config = yield* ConfigService;
            const payload = yield* buildStatusPayload({
              db,
              config,
              dbPath,
              decisionLimit: limit,
              walletBalanceUsd,
              solPriceUsd,
            });
            return { db, config, payload };
          });
        if (liveReads) {
          const [{ buildCliStatusCoreLayer }, { readCliWalletBalance, readCliSolPriceUsd }] =
            await Promise.all([import("./runtime-adapter.js"), import("./lib/portfolio-state.js")]);
          const effectiveWallet = message
            ? null
            : (await import("./wallet.js")).resolveEffectivePubkey();
          await Effect.runPromise(
            Effect.gen(function* () {
              // Online reads keep null = FAILED (unknown) so a timed-out wallet
              // read does not silently fall back to a stale heartbeat balance;
              // the pair shares one bounded timeout and runs concurrently.
              const live = yield* readLiveWalletSnapshot(
                readCliWalletBalance(),
                readCliSolPriceUsd(),
              );
              const { db, config, payload } = yield* loadPayload(
                live.walletBalanceUsd,
                live.solPriceUsd,
              );
              if (json) {
                console.log(JSON.stringify(payload, null, 2));
                return;
              }
              if (message) {
                console.log(buildMessageSummary(payload));
                return;
              }
              const base = buildBaseStatusLines(payload, payload.systemOne, effectiveWallet);
              const settlementLines = yield* buildHumanSettlementLines(db, config, payload);
              const recentIndex = base.findIndex((line) => line.startsWith("  Recent decisions:"));
              const splitAt = recentIndex === -1 ? base.length : recentIndex;
              console.log(
                [...base.slice(0, splitAt), ...settlementLines, ...base.slice(splitAt)].join("\n"),
              );
            }).pipe(Effect.provide(buildCliStatusCoreLayer(dbPath))),
          );
        } else {
          const effectiveWallet = json
            ? null
            : (await import("./wallet.js")).resolveEffectivePubkey();
          await Effect.runPromise(
            Effect.gen(function* () {
              const { payload } = yield* loadPayload(undefined, undefined);
              if (json) {
                console.log(JSON.stringify(payload, null, 2));
                return;
              }
              if (message) {
                console.log(buildMessageSummary(payload));
                return;
              }
              console.log(
                buildBaseStatusLines(payload, payload.systemOne, effectiveWallet).join("\n"),
              );
            }).pipe(Effect.provide(buildCliDbConfigLayer(dbPath))),
          );
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`Status command failed: ${message}`);
        console.error(`✗ Failed to load status: ${message}`);
        process.exit(1);
      }
    },
  );
