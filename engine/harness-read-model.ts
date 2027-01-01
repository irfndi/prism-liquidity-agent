import { loadPaperCashLedger } from "./cycle/paper-execution.js";
import { closedWinRatePct } from "./closed-trade-stats.js";
import { createHash } from "node:crypto";
import path from "node:path";
import * as Effect from "effect/Effect";
import { createLogger } from "./logger.js";
import { SignerLoadError } from "./signer-service.js";
import { LocalKeypairSignerLive, SignerService, type DbApi } from "./services.js";
import {
  SDK_LOAD_FAILED_REASON,
  walletScopeFor,
  type WalletAddressResolution,
} from "./wallet-scope.js";
import { failOpenPromise } from "./promise-seam.js";

import type { AppConfig } from "./config-service.js";
import type { HarnessPositionSnapshot, PositionRecord } from "./db-service.js";
import { BLOOD_LEDGER_BACKED } from "./db/position-types.js";
import type {
  AgentProposal,
  ExecutionOperationRecord,
  SafetyPauseRecord,
  SettlementJobRecord,
  SettlementJobStatus,
  TokenCandidateRecord,
} from "./types.js";
import { diagnoseEntryCapConflicts, type EntryCapConflict } from "./config-conflicts.js";
import { computePortfolioEquity, computePositionAnalytics } from "./pnl.js";
import { drawdownPct, usdToSol } from "./sol-equity.js";
import { loadDailyEquityBaseline } from "./autonomous-runtime.js";
import { hedgeShadowMetaKey, parseHedgeShadowState } from "./hedge-model.js";
import {
  isMintPrefixSymbol,
  loadPersistedCache,
  TOKEN_META_CACHE_NAMESPACE,
} from "./token-metadata-cache.js";
import { CYCLE_HEALTH_METADATA_KEY, parseCycleHealth } from "./cycle-health.js";
import {
  MARKET_STAGE_HISTORY_METADATA_KEY,
  readMarketStageStatus,
  type MarketStageStatusView,
} from "./market-stage-telemetry.js";
import { getPrismUserConfigDir } from "./paths.js";
import { parseRuleIdsJson } from "./rule-attribution.js";
import {
  computeCapitalEfficiency,
  type CapitalEfficiency,
  type CapitalEfficiencyInput,
} from "./capital-efficiency.js";
import { capitalDeploymentPlanFromConfig } from "./capital-deployment.js";
import {
  buildReportAnalytics,
  isReportPerformanceCohortPosition,
  type ReportAnalytics,
} from "./report-analytics.js";
import { classifyLedgerRow } from "./ledger-classification.js";
import type { CompanionCardPeriod } from "./companion-cards.js";
import type { CompanionPnlPeriod } from "./companion-bot-router.js";
import { isPaperParityProfile } from "./execution-reality.js";
import { activeDaemonLock } from "./lock-record.js";
import { inspectConfigVersion, type ConfigVersionStatus } from "./config/version-status.js";
import { readConfigHistory } from "./config-history.js";
import type { RecentAuditSummary } from "./contracts/db-audit-memory.js";
import { readCurrentEpochRegressionStatus } from "./epoch-regression.js";
import type { CurrentEpochRegression } from "./deploy-epochs.js";
import { companionLaneFor, type CompanionLane } from "./companion-events.js";
import {
  readHarnessLedgerSnapshotKernel,
  type HarnessLedgerSnapshotKernelDeps,
} from "./blood-harness-ledger-snapshot-kernel.js";

const logger = createLogger("harness-read-model");

/**
 * Unified, read-only harness projection shared by `prism status --json`,
 * `prism mcp`, the AGENT_HTTP_PORT status server, `prism tui`, and
 * `prism watch`. Every surface reads the same DB-backed truth: active +
 * pending-close positions, real realized PnL from SQLite, safety pauses,
 * active proposals (filtered SQL-side — never pruned by a read), pending
 * settlements, cycle-health freshness, diagnostics, and the profile/DB
 * instance identity.
 *
 * This module performs NO writes: every helper only reads through DbApi.
 */

interface HarnessReadModelInput {
  readonly db: DbApi;
  readonly config: AppConfig;
  readonly dbPath: string;
  readonly now?: number | undefined;
  readonly decisionLimit?: number | undefined;
  /** Explicit wallet balance; omitted = last stored cycle-health figure. */
  readonly walletBalanceUsd?: number | null | undefined;
  /** Explicit SOL price; omitted = last stored cycle-health figure. */
  readonly solPriceUsd?: number | null | undefined;
  readonly configDir?: string | undefined;
  /**
   * Include the profitability analytics block (markouts + capital-time +
   * ASCII charts). Opt-in so `prism status` JSON stays byte-identical unless a
   * caller asks for it (no live Data API fetch in this path).
   */
  readonly includeAnalytics?: boolean | undefined;
  /**
   * Include closed-trade performance for companion PnL cards. Opt-in because
   * it reads the full closed ledger, which polling chats should not pay for.
   */
  readonly includeClosedPerformance?: boolean | undefined;
  /**
   * Kernel deps for the Blood position-ledger snapshot read (tests/outage).
   * The Blood read is only attempted when `dbPath` is a real file path.
   */
  readonly ledgerKernelDeps?: HarnessLedgerSnapshotKernelDeps | undefined;
}

/** Closed-trade performance keyed by the companion-card periods. */
interface CompanionClosedPerformance {
  readonly periods: Readonly<Record<CompanionCardPeriod, CompanionPnlPeriod>>;
}

interface HarnessSafetyPauseView {
  readonly active: boolean;
  readonly reason: string;
  readonly triggeredAt: string;
  readonly resolvedAt: string | null;
}

export interface HarnessProposalSummary {
  readonly proposalId: string;
  readonly poolAddress: string;
  readonly action: AgentProposal["action"];
  readonly confidence: number;
  readonly source: AgentProposal["source"];
  readonly sourceAgent?: string;
  readonly proposedAt: string;
  readonly expiresAt: string;
  readonly status: AgentProposal["status"];
}

interface HarnessSettlementSummary {
  readonly pendingCount: number;
  /**
   * Sum of the pending jobs' position marks; null when any pending job has no
   * priced position (an orphan/unpriced sweep) — $0.00 would claim the notional
   * is known to be zero.
   */
  readonly pendingNotionalUsd: number | null;
  /** Pending jobs whose notional could not be valued. */
  readonly pendingUnpricedCount: number;
  readonly totalCount: number;
  /** True when the settlement-job read itself failed (empty ≠ healthy). */
  readonly readFailed: boolean;
}

interface HarnessManagedPool {
  readonly poolAddress: string;
  readonly sources: ReadonlyArray<string>;
  readonly heldPositions: number;
}

interface HarnessLastCycle {
  readonly timestamp: string | null;
  readonly timestampMs: number | null;
  readonly budgetSkipped: number;
  readonly rpc429s: number;
  /**
   * The rest of the degraded-RPC window: rotations away from a failed endpoint
   * and dispatches refused for a spent allowance. Any non-zero counter (with
   * rpc429s) means this cycle's reads did not have every leg.
   */
  readonly rpcFailovers: number;
  readonly rpcBudgetExhausted: number;
  readonly rpcDegraded: boolean;
  readonly stale: boolean;
  readonly staleAfterMs: number;
  readonly scanCount: number | null;
  readonly source: "heartbeat" | "audit" | "none";
}

interface HarnessDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly recommendations: ReadonlyArray<string>;
  readonly severity?: "info" | "warn";
}

interface HarnessPortfolioSummary {
  totalDepositedUsd: number;
  totalCurrentValueUsd: number;
  totalUnrealizedPnlUsd: number;
  totalUnrealizedPnlPct: number;
  totalFeesClaimedUsd: number;
  totalRewardsClaimedUsd: number;
  positionCount: number;
  walletBalanceUsd: number | null;
  totalEquityUsd: number;
  walletKnown: boolean;
  totalRealizedPnlSol?: number | null;
  solPriceUsd?: number | null;
  walletBalanceSol?: number | null;
  totalEquitySol?: number | null;
  realizedPnlUsd: number;
  netIfClosedUsd: number;
}

interface HarnessPositionJson {
  readonly poolAddress: string;
  readonly poolName: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  /** Lane that opened the position (normal when no lane mode is stamped). */
  readonly lane: CompanionLane;
  readonly positionId: string;
  readonly positionPubKey: string | null;
  readonly closePendingVerificationAt: number | null;
  readonly pendingClose: boolean;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly entryPriceUsd: number | null;
  readonly feesClaimedUsd: number;
  readonly rewardsClaimedUsd: number;
  readonly hodlValueUsd: number | null;
  readonly ilVsHodlUsd: number | null;
  readonly timeInRangePct: number | null;
  readonly feeAprPct: number | null;
  /** Stored ENTRY bin anchor (valuation uses it); never current range status. */
  readonly activeBinId: number;
  /** Current active bin from the latest pool snapshot; null when never snapshotted. */
  readonly currentActiveBinId: number | null;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly timestamp: number;
  readonly outOfRangeSince: number | null;
  readonly age: string;
  readonly shadowHedge?: {
    readonly currentShortQty: number;
    readonly avgEntryPriceUsd: number | null;
    readonly realizedPnlUsd: number;
    readonly fundingNetUsd: number;
    readonly hedgeCostsUsd: number;
    readonly orderCount: number;
    readonly tradedNotionalUsd: number;
    readonly maxShortNotionalUsd: number;
    readonly lastUpdatedAtMs: number | null;
  };
}

interface HarnessDecisionJson {
  readonly timestamp: string;
  readonly cycleId: string;
  readonly action: string;
  readonly pool: string;
  readonly poolAddress: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly executed: boolean;
  readonly paperTrading: boolean;
  readonly positionId: string | null;
  readonly error: string | null;
  readonly ruleIds: ReadonlyArray<string>;
}

interface HarnessCandidateJson {
  readonly id: string;
  readonly state: string;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly healthyScanCount: number;
  readonly updatedAt: string;
}

interface HarnessOperationJson {
  readonly id: string;
  readonly candidateId: string | null;
  readonly positionId: string | null;
  readonly type: string;
  readonly status: string;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly txSignature: string | null;
  readonly error: string | null;
  readonly updatedAt: string;
}

interface HarnessSettlementJobJson {
  readonly id: string;
  readonly positionId: string | null;
  readonly attributionKey: string | null;
  readonly status: SettlementJobStatus;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly amountAtomic: string;
  readonly confirmedOutputAtomic: string | null;
  readonly attempts: number;
  readonly nextRetryAt: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly txSignature: string | null;
  readonly error: string | null;
}

export interface SolEquityStatusView {
  readonly priceUsd: number | null;
  readonly equitySol: number | null;
  readonly baselineDay: string | null;
  readonly baselineSol: number | null;
  readonly dailyDrawdownPctSol: number | null;
  readonly gateEnabled: boolean;
  readonly maxDailyDrawdownPctSol: number;
}

export interface HarnessReadModel {
  readonly ok: true;
  readonly instanceId: string;
  readonly paperTrading: boolean;
  readonly running: boolean;
  readonly stale: boolean;
  readonly dbPath: string;
  readonly timestamp: string;
  readonly proposals: {
    readonly mode: string;
    readonly pending: number;
    readonly approved: number;
    readonly pendingSummary: ReadonlyArray<HarnessProposalSummary>;
  };
  readonly portfolio: HarnessPortfolioSummary;
  readonly capitalEfficiency: CapitalEfficiency;
  readonly solEquity: SolEquityStatusView;
  /** W3-FIDELITY paper-profile banner (live-parity vs idealized sandbox). */
  readonly paperFidelity: {
    readonly isParity: boolean;
    readonly mode: "live-parity" | "idealized-sandbox";
    readonly banner: string;
  };
  readonly positions: ReadonlyArray<HarnessPositionJson>;
  readonly recentDecisions: ReadonlyArray<HarnessDecisionJson>;
  readonly diagnostics: ReadonlyArray<HarnessDiagnostic>;
  readonly safetyPause: HarnessSafetyPauseView | null;
  /** True when the safety-pause read failed (absence is then unknown). */
  readonly safetyPauseReadFailed: boolean;
  /** True when any position-ledger read failed (exposure/PnL then partial). */
  readonly positionsReadFailed: boolean;
  /**
   * Why a CONFIGURED wallet address could not be derived (SDK load failure).
   * Non-null means the read model fell back to the unset wallet namespace, so
   * consumers must not read it as a deliberate paper run.
   */
  readonly walletAddressError: string | null;
  readonly settlements: HarnessSettlementSummary;
  readonly lastCycle: HarnessLastCycle;
  /** Latest shadow market-stage classification + bounded recent history (null until first cycle). */
  readonly marketStage: MarketStageStatusView | null;
  readonly managedPools: ReadonlyArray<HarnessManagedPool>;
  readonly autonomous: {
    readonly mode: string;
    readonly walletAddress: string | null;
    readonly agentInstanceId: string;
    readonly candidates: ReadonlyArray<HarnessCandidateJson>;
    readonly operations: ReadonlyArray<HarnessOperationJson>;
    readonly settlements: ReadonlyArray<HarnessSettlementJobJson>;
    readonly safetyPause: HarnessSafetyPauseView | null;
  };
  readonly realizedPnlUsd: number;
  readonly netIfClosedUsd: number;
  /** Latest deploy/config epoch regression verdict (diagnostic only). */
  readonly currentEpochRegression: CurrentEpochRegression;
  /** Profitability analytics (only when `includeAnalytics` was requested). */
  readonly analytics?: ReportAnalytics | undefined;
  /** Companion PnL-card performance (only when `includeClosedPerformance` was requested). */
  readonly closedPerformance?: CompanionClosedPerformance | undefined;
}

/** Build the profile+mode+DB fingerprint used by every harness surface. */
export function computeHarnessInstanceId(input: {
  readonly configDir?: string | undefined;
  readonly dbPath: string;
  readonly agentInstanceId: string;
  readonly paperTrading: boolean;
}): string {
  const configDir = input.configDir ?? process.env.PRISM_CONFIG_DIR ?? getPrismUserConfigDir();
  const dbKey = input.dbPath === ":memory:" ? ":memory:" : path.resolve(input.dbPath);
  const fingerprint = createHash("sha256")
    .update(`${path.resolve(configDir)}\0${dbKey}\0${input.agentInstanceId}`)
    .digest("hex")
    .slice(0, 12);
  return `${input.paperTrading ? "paper" : "live"}:${input.agentInstanceId}:${fingerprint}`;
}

function formatAge(nowMs: number, timestampMs: number): string {
  const diffMs = nowMs - timestampMs;
  if (diffMs < 0) return "just now";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** {@link walletScopeFor} lifted into the read model's error channel. */
function walletScopeEffect(
  resolution: WalletAddressResolution,
  paperTrading: boolean,
): Effect.Effect<
  { readonly walletAddress: string | null; readonly walletAddressError: string | null },
  Error
> {
  return Effect.gen(function* () {
    const scope = walletScopeFor(resolution, paperTrading);
    if (scope.kind === "fail") return yield* Effect.fail(new Error(scope.message));
    if (scope.walletAddressError !== null) {
      logger.warn(
        `${scope.walletAddressError}; this paper read reports the unset wallet namespace`,
      );
    }
    return { walletAddress: scope.walletAddress, walletAddressError: scope.walletAddressError };
  });
}

/**
 * Derive the wallet address from the configured secret key through the
 * signer boundary.
 *
 * `@solana/web3.js` is loaded lazily inside `LocalKeypairSigner` (issue #578):
 * this read model backs the status/feedback/MCP read surfaces, and a static
 * import charged the whole web3 evaluation (~70 ms / ~40 MB RSS) to every
 * command that renders status — including DB-only runs that never reach this
 * function with a key configured. A key that will not decode still reports
 * `unparseable` rather than failing the read.
 */
async function deriveWalletAddress(config: AppConfig): Promise<WalletAddressResolution> {
  const key = config.walletPrivateKey?.trim() ?? "";
  if (key === "") return { kind: "unset" };
  try {
    const signer = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* SignerService;
      }).pipe(Effect.provide(LocalKeypairSignerLive(key))),
    );
    return { kind: "address", address: signer.address };
  } catch (cause) {
    if (cause instanceof SignerLoadError && cause.kind === "sdk-load-failed") {
      return { kind: "sdk-load-failed", message: `${SDK_LOAD_FAILED_REASON}: ${cause.message}` };
    }
    return { kind: "unparseable" };
  }
}

function computeHarnessSummary(
  positions: ReadonlyArray<PositionRecord>,
  walletBalanceUsd: number | null,
  solPriceUsd: number | null,
  realizedPnlUsd: number,
  realizedPnlSol: number | null,
): HarnessPortfolioSummary {
  const equity = computePortfolioEquity({ walletBalanceUsd, positions });
  const totalUnrealizedPnlPct =
    equity.totalDepositedUsd > 0 ? (equity.unrealizedPnlUsd / equity.totalDepositedUsd) * 100 : 0;
  const summary: HarnessPortfolioSummary = {
    totalDepositedUsd: equity.totalDepositedUsd,
    totalCurrentValueUsd: equity.positionsValueUsd,
    totalUnrealizedPnlUsd: equity.unrealizedPnlUsd,
    totalUnrealizedPnlPct,
    totalFeesClaimedUsd: equity.totalFeesClaimedUsd,
    totalRewardsClaimedUsd: equity.totalRewardsClaimedUsd,
    positionCount: positions.length,
    walletBalanceUsd: equity.walletKnown ? equity.walletBalanceUsd : null,
    totalEquityUsd: equity.totalEquityUsd,
    walletKnown: equity.walletKnown,
    totalRealizedPnlSol: realizedPnlSol,
    realizedPnlUsd,
    netIfClosedUsd: realizedPnlUsd + equity.unrealizedPnlUsd,
  };
  const totalEquitySol = usdToSol(equity.totalEquityUsd, solPriceUsd);
  if (totalEquitySol !== null) {
    summary.solPriceUsd = solPriceUsd;
    summary.walletBalanceSol = equity.walletKnown
      ? usdToSol(equity.walletBalanceUsd, solPriceUsd)
      : null;
    summary.totalEquitySol = totalEquitySol;
  }
  return summary;
}

/** SOL-denominated equity/drawdown view (pure, shared by status/read model). */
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

function recordRealSymbol(
  map: Map<string, string>,
  mint: string | undefined,
  symbol: string,
): void {
  if (mint !== undefined && symbol !== "" && !isMintPrefixSymbol(symbol, mint)) {
    map.set(mint, symbol);
  }
}

function displaySymbolFor(
  storedSymbol: string,
  mint: string | undefined,
  resolvedSymbol: string | undefined,
): string {
  if (mint === undefined || resolvedSymbol === undefined) return storedSymbol;
  if (!isMintPrefixSymbol(storedSymbol, mint)) return storedSymbol;
  return isMintPrefixSymbol(resolvedSymbol, mint) ? storedSymbol : resolvedSymbol;
}

function enrichPositionSymbols(
  positions: ReadonlyArray<PositionRecord>,
  poolMints: ReadonlyMap<
    string,
    { tokenXMint?: string | undefined; tokenYMint?: string | undefined }
  >,
  mintSymbols: ReadonlyMap<string, string>,
): PositionRecord[] {
  return positions.map((pos) => {
    const mints = poolMints.get(pos.poolAddress);
    if (mints === undefined) return pos;
    const tokenXSymbol = displaySymbolFor(
      pos.tokenXSymbol,
      mints.tokenXMint,
      mints.tokenXMint === undefined ? undefined : mintSymbols.get(mints.tokenXMint),
    );
    const tokenYSymbol = displaySymbolFor(
      pos.tokenYSymbol,
      mints.tokenYMint,
      mints.tokenYMint === undefined ? undefined : mintSymbols.get(mints.tokenYMint),
    );
    if (tokenXSymbol === pos.tokenXSymbol && tokenYSymbol === pos.tokenYSymbol) return pos;
    return { ...pos, tokenXSymbol, tokenYSymbol };
  });
}

interface PositionEnrichment {
  readonly positions: PositionRecord[];
  /** Latest observed active bin per pool; absent = no snapshot, never a guess. */
  readonly currentActiveBinIds: ReadonlyMap<string, number>;
}

/**
 * One latest-snapshot read per held pool: token metadata for symbol healing
 * AND the current active bin that range status must project from. The stored
 * `position.activeBinId` is the entry/valuation anchor and is never refreshed,
 * so it cannot answer "is this position in range right now?".
 */
function enrichPositions(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<PositionEnrichment, never> {
  return Effect.gen(function* () {
    const poolMints = new Map<
      string,
      { tokenXMint?: string | undefined; tokenYMint?: string | undefined }
    >();
    const mintSymbols = new Map<string, string>();
    const currentActiveBinIds = new Map<string, number>();
    const cache = yield* loadPersistedCache(db, TOKEN_META_CACHE_NAMESPACE);
    for (const [mint, entry] of cache) {
      recordRealSymbol(mintSymbols, mint, entry.meta.symbol);
    }
    // Light projection: no bin-array decode for a scalar active bin + mints.
    const getLatestSnapshot = db.getLatestLightSnapshot ?? db.getLatestSnapshot;
    for (const poolAddress of new Set(positions.map((p) => p.poolAddress))) {
      const snapshot =
        getLatestSnapshot !== undefined
          ? yield* getLatestSnapshot(poolAddress).pipe(Effect.catch(() => Effect.succeed(null)))
          : null;
      if (snapshot === null) continue;
      if (Number.isFinite(snapshot.activeBinId)) {
        currentActiveBinIds.set(poolAddress, snapshot.activeBinId);
      }
      poolMints.set(poolAddress, {
        tokenXMint: snapshot.tokenXMint,
        tokenYMint: snapshot.tokenYMint,
      });
      recordRealSymbol(mintSymbols, snapshot.tokenXMint, snapshot.tokenXSymbol);
      recordRealSymbol(mintSymbols, snapshot.tokenYMint, snapshot.tokenYSymbol);
    }
    return {
      positions: enrichPositionSymbols(positions, poolMints, mintSymbols),
      currentActiveBinIds,
    };
  }).pipe(
    Effect.catchCause(() =>
      Effect.succeed({ positions: [...positions], currentActiveBinIds: new Map() }),
    ),
  );
}

/**
 * One consistent position-ledger read. Prefers the DB's single-transaction
 * snapshot (active + pending-close rows and the closed-ledger realized
 * totals); falls back to separate reads for lightweight DbApi mocks. When a
 * fallback leg fails, the snapshot carries `readFailed: true` with the
 * successful legs' partial data — never a silently empty ledger.
 */
interface PositionSnapshotReadOptions {
  /** Ledger DB path for the Blood read; absent/`:memory:` uses the TS read only. */
  readonly dbPath?: string | undefined;
  readonly kernelDeps?: HarnessLedgerSnapshotKernelDeps | undefined;
}

function isBloodLedgerBacked(db: DbApi, dbPath: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(db, BLOOD_LEDGER_BACKED);
  return descriptor?.value === dbPath;
}

/**
 * Only a real `DbLive` handle opened on this exact file is safe for the Blood
 * kernel to read; spread/override test doubles stay on the TypeScript path.
 */
function positionSnapshotReadOptions(
  db: DbApi,
  dbPath: string,
  kernelDeps: HarnessLedgerSnapshotKernelDeps | undefined,
): PositionSnapshotReadOptions {
  return isBloodLedgerBacked(db, dbPath) ? { dbPath, kernelDeps } : { kernelDeps };
}

function readPositionSnapshotLocal(db: DbApi): Effect.Effect<HarnessPositionSnapshot, never> {
  const atomic = db.readHarnessPositionSnapshot;
  if (atomic !== undefined) {
    return atomic().pipe(Effect.catch(() => readPositionSnapshotFallback(db)));
  }
  return readPositionSnapshotFallback(db);
}

export function readPositionSnapshot(
  db: DbApi,
  options: PositionSnapshotReadOptions = {},
): Effect.Effect<HarnessPositionSnapshot, never> {
  const dbPath = options.dbPath;
  if (dbPath === undefined || dbPath === "" || dbPath === ":memory:") {
    return readPositionSnapshotLocal(db);
  }
  // Blood primary: any kernel outage/error/malformed document returns null
  // and falls through to the TS snapshot read below (fail-safe, zero writes).
  // The async spawn keeps a hung kernel off the live HTTP event loop.
  return Effect.gen(function* () {
    const kernel = yield* failOpenPromise(
      "harness-read-model:ledger-snapshot",
      () => readHarnessLedgerSnapshotKernel(dbPath, options.kernelDeps ?? {}),
      () => null,
    );
    if (kernel !== null) return kernel;
    return yield* readPositionSnapshotLocal(db);
  });
}

type SnapshotRead<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly value: T };

/** A read leg that keeps its failure instead of becoming an empty success. */
function readLegOrFailed<T>(
  effect: Effect.Effect<T, Error>,
  fallback: T,
): Effect.Effect<SnapshotRead<T>, never> {
  return effect.pipe(
    Effect.map((value): SnapshotRead<T> => ({ ok: true, value })),
    Effect.catch(() =>
      // SAFETY: the fallback value is only returned alongside ok:false; callers treat that branch as unknown/partial, never as a successful empty read.
      Effect.succeed<SnapshotRead<T>>({ ok: false, value: fallback }),
    ),
  );
}

function resolvePendingRows(
  db: DbApi,
  active: ReadonlyArray<PositionRecord>,
  pendingIds: ReadonlyArray<string>,
): Effect.Effect<{ pending: PositionRecord[]; rowReadFailed: boolean }, never> {
  return Effect.gen(function* () {
    const pending: PositionRecord[] = [];
    let rowReadFailed = false;
    for (const positionId of pendingIds) {
      if (active.some((row) => row.positionId === positionId)) continue;
      const rowRead = yield* readLegOrFailed(db.getPosition(positionId), null);
      if (!rowRead.ok) {
        rowReadFailed = true;
        continue;
      }
      const row = rowRead.value;
      // A successful null (or an already-closed row) is a close that committed
      // between the id list and this fetch — not open exposure, not a failure.
      if (row === null) continue;
      if (row.closedAt != null || row.paperExitedAt != null) continue;
      // SAFETY: DbApi.getPosition returns the persisted position row shape; PositionRecord adds optional venue fields absent on legacy rows.
      pending.push(row as PositionRecord);
    }
    return { pending, rowReadFailed };
  });
}

function readPositionSnapshotFallback(db: DbApi): Effect.Effect<HarnessPositionSnapshot, never> {
  return Effect.gen(function* () {
    // Every leg records its own failure: a swallowed error must never become
    // an empty healthy ledger (issue #628). Successful legs still contribute
    // their rows/totals; `readFailed` marks the result partial/unknown.
    const emptyPositions: ReadonlyArray<PositionRecord> = [];
    const emptyIds: ReadonlyArray<string> = [];
    const activeRead = yield* readLegOrFailed(db.getAllPositions(), emptyPositions);
    const pendingIdsRead = yield* readLegOrFailed(
      db.getPendingCloseVerificationPositions(),
      emptyIds,
    );
    const resolvedPending = yield* resolvePendingRows(db, activeRead.value, pendingIdsRead.value);
    // AX-PERF: only the closed-ledger realized totals are needed here, never
    // the full row set. Use the SQL aggregate when the store provides it and
    // keep the legacy getClosedPositions reduce for lightweight mocks.
    let closedReadOk: boolean;
    let closedRealizedPnlUsd: number;
    let closedRealizedPnlSol: number | null;
    const closedTotals = db.getClosedRealizedTotals;
    if (closedTotals !== undefined) {
      const totalsRead = yield* readLegOrFailed<{
        readonly realizedPnlUsd: number;
        readonly realizedPnlSol: number | null;
      }>(closedTotals(), { realizedPnlUsd: 0, realizedPnlSol: null });
      closedReadOk = totalsRead.ok;
      closedRealizedPnlUsd = totalsRead.value.realizedPnlUsd;
      closedRealizedPnlSol = totalsRead.value.realizedPnlSol;
    } else {
      const closedRead = yield* readLegOrFailed(db.getClosedPositions(), emptyPositions);
      const closed = closedRead.value;
      closedReadOk = closedRead.ok;
      closedRealizedPnlUsd = closed.reduce(
        (sum, row) =>
          row.realizedPnlUsd !== null && Number.isFinite(row.realizedPnlUsd)
            ? sum + row.realizedPnlUsd
            : sum,
        0,
      );
      const knownSol = closed
        .map((row) => row.realizedPnlSol)
        .filter((v): v is number => v != null && Number.isFinite(v));
      closedRealizedPnlSol = knownSol.length > 0 ? knownSol.reduce((sum, v) => sum + v, 0) : null;
    }
    return {
      activePositions: activeRead.value,
      pendingClosePositions: resolvedPending.pending,
      closedRealizedPnlUsd,
      closedRealizedPnlSol,
      readFailed:
        !activeRead.ok || !pendingIdsRead.ok || resolvedPending.rowReadFailed || !closedReadOk,
    };
  });
}

function readSnapshotPrices(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<Map<string, number>, never> {
  return Effect.gen(function* () {
    const prices = new Map<string, number>();
    for (const pos of positions) {
      const price = yield* db
        .getLatestSnapshotPrice(pos.poolAddress)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (price != null) prices.set(pos.poolAddress, price);
    }
    return prices;
  });
}

function readShadowHedgeStates(
  db: DbApi,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<Map<string, HarnessPositionJson["shadowHedge"]>, never> {
  return Effect.gen(function* () {
    const map = new Map<string, HarnessPositionJson["shadowHedge"]>();
    for (const pos of positions) {
      const raw = yield* db
        .getMetadata(hedgeShadowMetaKey(pos.positionId))
        .pipe(Effect.catch(() => Effect.succeed(null)));
      const parsed = parseHedgeShadowState(raw);
      if (parsed === null) continue;
      map.set(pos.positionId, {
        currentShortQty: parsed.currentShortQty,
        avgEntryPriceUsd: parsed.avgEntryPriceUsd,
        realizedPnlUsd: parsed.realizedPnlUsd,
        fundingNetUsd: parsed.fundingNetUsd,
        hedgeCostsUsd: parsed.hedgeCostsUsd,
        orderCount: parsed.orderCount,
        tradedNotionalUsd: parsed.tradedNotionalUsd,
        maxShortNotionalUsd: parsed.maxShortNotionalUsd,
        lastUpdatedAtMs: parsed.lastUpdatedAtMs,
      });
    }
    return map;
  });
}

function projectPositions(
  positions: ReadonlyArray<PositionRecord>,
  prices: ReadonlyMap<string, number>,
  shadows: ReadonlyMap<string, HarnessPositionJson["shadowHedge"]>,
  currentActiveBinIds: ReadonlyMap<string, number>,
  now: number,
): HarnessPositionJson[] {
  return positions.map((pos) => {
    const analytics = computePositionAnalytics(
      {
        depositedUsd: pos.depositedUsd,
        currentValueUsd: pos.currentValueUsd,
        cumulativeFeesClaimedUsd: pos.cumulativeFeesClaimedUsd,
        cumulativeRewardsClaimedUsd: pos.cumulativeRewardsClaimedUsd,
        entryPriceUsd: pos.entryPriceUsd,
        entryAmountXUsd: pos.entryAmountXUsd,
        entryAmountYUsd: pos.entryAmountYUsd,
        openedAtMs: pos.timestamp,
        outOfRangeSinceMs: pos.outOfRangeSince,
      },
      prices.get(pos.poolAddress) ?? null,
      now,
    );
    const shadowHedge = shadows.get(pos.positionId);
    const base: HarnessPositionJson = {
      poolAddress: pos.poolAddress,
      poolName: `${pos.tokenXSymbol}/${pos.tokenYSymbol}`,
      tokenXSymbol: pos.tokenXSymbol,
      tokenYSymbol: pos.tokenYSymbol,
      lane: companionLaneFor(pos.positionMode),
      positionId: pos.positionId,
      positionPubKey: pos.positionPubKey,
      closePendingVerificationAt: pos.closePendingVerificationAt ?? null,
      pendingClose: pos.closePendingVerificationAt != null,
      depositedUsd: pos.depositedUsd,
      currentValueUsd: pos.currentValueUsd,
      unrealizedPnlUsd: analytics.unrealizedPnlUsd,
      unrealizedPnlPct: analytics.unrealizedPnlPct,
      entryPriceUsd: pos.entryPriceUsd,
      feesClaimedUsd: analytics.feesClaimedUsd,
      rewardsClaimedUsd: analytics.rewardsClaimedUsd,
      hodlValueUsd: analytics.hodlValueUsd,
      ilVsHodlUsd: analytics.ilVsHodlUsd,
      timeInRangePct: analytics.timeInRangePct,
      feeAprPct: analytics.feeAprPct,
      activeBinId: pos.activeBinId,
      currentActiveBinId: currentActiveBinIds.get(pos.poolAddress) ?? null,
      lowerBinId: pos.lowerBinId,
      upperBinId: pos.upperBinId,
      timestamp: pos.timestamp,
      outOfRangeSince: pos.outOfRangeSince,
      age: formatAge(now, pos.timestamp),
    };
    return shadowHedge !== undefined ? { ...base, shadowHedge } : base;
  });
}

function normalizeSafetyPause(pause: SafetyPauseRecord | null): HarnessSafetyPauseView | null {
  if (pause === null) return null;
  return {
    active: pause.resolvedAt === null,
    reason: pause.reason,
    triggeredAt: new Date(pause.triggeredAt).toISOString(),
    resolvedAt: pause.resolvedAt === null ? null : new Date(pause.resolvedAt).toISOString(),
  };
}

interface ProposalCounts {
  readonly pending: number;
  readonly approved: number;
  readonly pendingSummary: HarnessProposalSummary[];
}

function proposalSummaryItem(p: AgentProposal): HarnessProposalSummary {
  const base: HarnessProposalSummary = {
    proposalId: p.proposalId,
    poolAddress: p.poolAddress,
    action: p.action,
    confidence: p.confidence,
    source: p.source,
    proposedAt: new Date(p.proposedAt).toISOString(),
    expiresAt: new Date(p.expiresAt).toISOString(),
    status: p.status,
  };
  return p.sourceAgent !== undefined ? { ...base, sourceAgent: p.sourceAgent } : base;
}

function summarizeProposals(active: ReadonlyArray<AgentProposal>): ProposalCounts {
  const pendingRows = active.filter((p) => p.status === "pending");
  const approved = active.filter((p) => p.status === "approved").length;
  return {
    pending: pendingRows.length,
    approved,
    pendingSummary: pendingRows.map(proposalSummaryItem),
  };
}

function mapCandidates(rows: ReadonlyArray<TokenCandidateRecord>): HarnessCandidateJson[] {
  return rows.map((c) => ({
    id: c.id,
    state: c.state,
    poolAddress: c.poolAddress,
    tokenMint: c.tokenMint,
    healthyScanCount: c.healthyScanCount,
    updatedAt: new Date(c.updatedAt).toISOString(),
  }));
}

function mapOperations(rows: ReadonlyArray<ExecutionOperationRecord>): HarnessOperationJson[] {
  return rows.map((o) => ({
    id: o.id,
    candidateId: o.candidateId,
    positionId: o.positionId,
    type: o.operationType,
    status: o.status,
    poolAddress: o.poolAddress,
    tokenMint: o.tokenMint,
    txSignature: o.txSignature,
    error: o.error,
    updatedAt: new Date(o.updatedAt).toISOString(),
  }));
}

function mapSettlements(rows: ReadonlyArray<SettlementJobRecord>): HarnessSettlementJobJson[] {
  return rows.map((s) => ({
    id: s.id,
    positionId: s.positionId,
    attributionKey: s.attributionKey ?? null,
    status: s.status,
    poolAddress: s.poolAddress,
    tokenMint: s.tokenMint,
    amountAtomic: s.amountAtomic,
    confirmedOutputAtomic: s.confirmedOutputAtomic,
    attempts: s.attempts,
    nextRetryAt: s.nextRetryAt === null ? null : new Date(s.nextRetryAt).toISOString(),
    expiresAt: new Date(s.expiresAt).toISOString(),
    createdAt: new Date(s.createdAt).toISOString(),
    txSignature: s.txSignature,
    error: s.error,
  }));
}

function readSettlementSummary(
  db: DbApi,
  rows: ReadonlyArray<SettlementJobRecord>,
  readFailed: boolean,
): Effect.Effect<HarnessSettlementSummary, never> {
  return Effect.gen(function* () {
    const pending = rows.filter((row) => row.status !== "confirmed" && row.status !== "terminal");
    const positionIds = [
      ...new Set(
        pending
          .map((row) => row.positionId)
          .filter((positionId): positionId is string => positionId !== null),
      ),
    ];
    let pendingNotionalUsd = 0;
    // A pending job with no position link (synthetic attribution or pruned
    // parent) has unknown notional, never $0.
    let pendingUnpricedCount = pending.filter((row) => row.positionId === null).length;
    for (const positionId of positionIds) {
      const pos = yield* db.getPosition(positionId).pipe(Effect.catch(() => Effect.succeed(null)));
      // Only an OPEN row prices the sweep; a closed/paper-exited row's 0 mark
      // does not value tokens that are still pending sale.
      const priced =
        pos !== null &&
        pos.closedAt == null &&
        pos.paperExitedAt == null &&
        Number.isFinite(pos.currentValueUsd);
      if (priced) {
        pendingNotionalUsd += pos.currentValueUsd;
        continue;
      }
      // A pending job with no priced position is an unknown notional, not $0.
      const jobs = pending.filter((row) => row.positionId === positionId).length;
      pendingUnpricedCount += jobs;
    }
    return {
      pendingCount: pending.length,
      pendingNotionalUsd: pendingUnpricedCount > 0 ? null : pendingNotionalUsd,
      pendingUnpricedCount,
      totalCount: rows.length,
      readFailed,
    };
  });
}

function lastCycleSource(
  health: ReturnType<typeof parseCycleHealth>,
  latestDecisionTs: number | null,
): HarnessLastCycle["source"] {
  if (health !== null) return "heartbeat";
  if (latestDecisionTs !== null) return "audit";
  return "none";
}

function lastCycleTimestampMs(
  health: ReturnType<typeof parseCycleHealth>,
  latestDecisionTs: number | null,
): number | null {
  return health !== null ? health.timestamp : latestDecisionTs;
}

/**
 * The cycle's degraded-RPC counters. Any non-zero counter marks the window
 * degraded, so a cycle that only rotated away from a failed endpoint (or only
 * had dispatches refused for a spent allowance) is not reported as clean.
 */
function readRpcDegradation(health: ReturnType<typeof parseCycleHealth>) {
  const rpc429s = health?.rpc429s ?? 0;
  const rpcFailovers = health?.rpcFailovers ?? 0;
  const rpcBudgetExhausted = health?.rpcBudgetExhausted ?? 0;
  return {
    rpc429s,
    rpcFailovers,
    rpcBudgetExhausted,
    rpcDegraded: rpc429s > 0 || rpcFailovers > 0 || rpcBudgetExhausted > 0,
  };
}

function readLastCycle(
  config: AppConfig,
  health: ReturnType<typeof parseCycleHealth>,
  latestDecisionTs: number | null,
  now: number,
): HarnessLastCycle {
  const staleAfterMs = Math.max(config.scanIntervalMs * 2, 60_000);
  const timestampMs = lastCycleTimestampMs(health, latestDecisionTs);
  const stale = timestampMs !== null && now - timestampMs > staleAfterMs;
  return {
    timestamp: timestampMs === null ? null : new Date(timestampMs).toISOString(),
    timestampMs,
    budgetSkipped: health === null ? 0 : health.budgetSkipped,
    ...readRpcDegradation(health),
    stale,
    staleAfterMs,
    scanCount: health === null ? null : (health.scanCount ?? null),
    source: lastCycleSource(health, latestDecisionTs),
  };
}

function mapRecentDecisions(
  rows: ReadonlyArray<{
    readonly timestamp: number;
    readonly cycleId: string;
    readonly poolAddress: string;
    readonly action: string;
    readonly confidence: number;
    readonly reasoning: string;
    readonly executed: boolean;
    readonly paperTrading: boolean;
    readonly error: string | null;
    readonly ruleIdsJson: string | null;
    readonly positionId: string | null;
  }>,
  limit: number,
): HarnessDecisionJson[] {
  return rows.slice(0, limit).map((d) => ({
    timestamp: new Date(d.timestamp).toISOString(),
    cycleId: d.cycleId,
    action: d.action,
    pool: d.poolAddress,
    poolAddress: d.poolAddress,
    confidence: d.confidence,
    reasoning: d.reasoning,
    executed: d.executed,
    paperTrading: d.paperTrading,
    positionId: d.positionId,
    error: d.error,
    ruleIds: parseRuleIdsJson(d.ruleIdsJson) ?? [],
  }));
}

/** "Unknown, not empty" diagnostics for each failed ledger read leg. */
function unreadableDiagnostics(flags: {
  readonly safetyPauseReadFailed: boolean;
  readonly settlementsReadFailed: boolean;
  readonly positionsReadFailed: boolean;
}): HarnessDiagnostic[] {
  const diagnostics: HarnessDiagnostic[] = [];
  if (flags.safetyPauseReadFailed) {
    diagnostics.push({
      code: "safety-pause-unreadable",
      severity: "warn",
      message:
        "Safety-pause state could not be read; an active pause may be hidden and engine health is unknown",
      recommendations: [
        "Run `prism doctor --json` for SQLite integrity/permission checks",
        "Retry once the database is readable; do not assume the engine is unpaused",
      ],
    });
  }
  if (flags.settlementsReadFailed) {
    diagnostics.push({
      code: "settlements-unreadable",
      severity: "warn",
      message:
        "Settlement jobs could not be read; an empty list here does not prove there is no pending sweep",
      recommendations: [
        "Run `prism doctor --json` for SQLite integrity/permission checks",
        "Retry once the database is readable before concluding settlements are clear",
      ],
    });
  }
  if (flags.positionsReadFailed) {
    diagnostics.push({
      code: "positions-unreadable",
      severity: "warn",
      message:
        "Position ledger could not be fully read; open exposure and realized PnL are unknown (an empty list here does not prove the book is flat)",
      recommendations: [
        "Run `prism doctor --json` for SQLite integrity/permission checks",
        "Retry once the database is readable before concluding there are no open positions",
      ],
    });
  }
  return diagnostics;
}

function configHealthDiagnostics(
  status: ConfigVersionStatus,
  pendingConfigChanges: number,
): HarnessDiagnostic[] {
  const diagnostics: HarnessDiagnostic[] = [];
  if (status.warning !== null && status.state !== "uninitialized") {
    const recommendations =
      status.commands.length > 0
        ? [
            ...status.commands.map(
              (command) => `Run \`${command}\` to review/apply config compatibility`,
            ),
            "Run `prism config history --json` to inspect recorded strategy changes",
          ]
        : ["Run `prism config history --json` to inspect recorded strategy changes"];
    diagnostics.push({
      code: "config-version-drift",
      severity: "warn",
      message: status.warning,
      recommendations,
    });
  }
  if (pendingConfigChanges > 0) {
    diagnostics.push({
      code: "config-change-pending-restart",
      severity: "warn",
      message: `${pendingConfigChanges} config change(s) recorded but not applied yet — the running engine still uses the previous strategy config`,
      recommendations: [
        "Restart the engine (`prism dev` or systemd restart), or enable SIGHUP hot reload (CONFIG_HOT_RELOAD_ENABLED=true) for hot-reloadable keys",
        "Run `prism config history --json` to see the pending change(s)",
      ],
    });
  }
  return diagnostics;
}

function buildDiagnostics(
  config: AppConfig,
  summary: HarnessPortfolioSummary,
  lastCycle: HarnessLastCycle,
  safetyPause: HarnessSafetyPauseView | null,
  now: number,
  safetyPauseReadFailed: boolean,
  settlementsReadFailed: boolean,
  positionsReadFailed: boolean,
): HarnessDiagnostic[] {
  const equityForEntryCap = config.paperTrading
    ? config.paperPortfolioUsd
    : summary.walletKnown
      ? summary.totalEquityUsd
      : undefined;
  const conflicts: ReadonlyArray<EntryCapConflict> = diagnoseEntryCapConflicts({
    minEntrySizeUsd: config.minEntrySizeUsd,
    entrySizeFloorUsd: config.entrySizeFloorUsd,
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
    minRangeHalfWidthPct: config.minRangeHalfWidthPct,
  });
  const diagnostics: HarnessDiagnostic[] = conflicts.map((conflict) => ({
    code: conflict.code,
    message: conflict.message,
    recommendations: conflict.recommendations,
  }));
  if (lastCycle.stale && lastCycle.timestampMs !== null) {
    diagnostics.push({
      code: "cycle-stale",
      severity: "warn",
      message: `Engine heartbeat is stale (last cycle ${new Date(lastCycle.timestampMs).toISOString()}, ${Math.round((now - lastCycle.timestampMs) / 1000)}s ago; threshold ${Math.round(lastCycle.staleAfterMs / 1000)}s)`,
      recommendations: [
        "Check that `prism dev` is running for this profile (`prism status --offline`)",
        "Inspect logs/engine.log for crashes or RPC outages",
      ],
    });
  }
  diagnostics.push(
    ...unreadableDiagnostics({ safetyPauseReadFailed, settlementsReadFailed, positionsReadFailed }),
  );
  if (safetyPause !== null && safetyPause.active) {
    diagnostics.push({
      code: "safety-pause-active",
      severity: "warn",
      message: `Safety pause active: ${safetyPause.reason} (since ${safetyPause.triggeredAt})`,
      recommendations: [
        "Inspect `prism status --json` and `prism forensics --json` for the trigger",
        "Resolve with `prism resume` only after understanding the cause",
      ],
    });
  }
  return diagnostics;
}

function buildManagedPools(
  config: AppConfig,
  positions: ReadonlyArray<HarnessPositionJson>,
  candidates: ReadonlyArray<HarnessCandidateJson>,
): HarnessManagedPool[] {
  const byPool = new Map<string, { sources: Set<string>; heldPositions: number }>();
  const ensure = (poolAddress: string) => {
    const existing = byPool.get(poolAddress);
    if (existing !== undefined) return existing;
    const created = { sources: new Set<string>(), heldPositions: 0 };
    byPool.set(poolAddress, created);
    return created;
  };
  for (const poolAddress of config.watchlistPools) {
    if (poolAddress.length > 0) ensure(poolAddress).sources.add("watchlist");
  }
  for (const pos of positions) {
    const entry = ensure(pos.poolAddress);
    entry.sources.add("held");
    entry.heldPositions += 1;
  }
  for (const candidate of candidates) {
    if (candidate.state === "eligible" || candidate.state === "entered") {
      ensure(candidate.poolAddress).sources.add("candidate");
    }
  }
  return [...byPool.entries()]
    .map(([poolAddress, entry]) => ({
      poolAddress,
      sources: [...entry.sources].sort(),
      heldPositions: entry.heldPositions,
    }))
    .sort((a, b) => a.poolAddress.localeCompare(b.poolAddress));
}

interface CycleState {
  readonly auditRows: ReadonlyArray<RecentAuditSummary>;
  readonly lastCycle: HarnessLastCycle;
  readonly health: ReturnType<typeof parseCycleHealth>;
  readonly marketStage: MarketStageStatusView | null;
}

interface AutonomousState {
  readonly candidates: ReadonlyArray<TokenCandidateRecord>;
  readonly operations: ReadonlyArray<ExecutionOperationRecord>;
  readonly settlements: ReadonlyArray<SettlementJobRecord>;
  readonly settlementsReadFailed: boolean;
  readonly safetyPauseRaw: SafetyPauseRecord | null;
  readonly safetyPauseReadFailed: boolean;
}

function resolveStoredWalletBalance(
  input: HarnessReadModelInput,
  health: ReturnType<typeof parseCycleHealth>,
): number | null {
  if (input.walletBalanceUsd !== undefined) return input.walletBalanceUsd;
  return health === null ? null : (health.walletBalanceUsd ?? null);
}

function resolveStoredSolPrice(
  input: HarnessReadModelInput,
  health: ReturnType<typeof parseCycleHealth>,
): number | null {
  if (input.solPriceUsd !== undefined) return input.solPriceUsd;
  return health === null ? null : (health.solPriceUsd ?? null);
}

function readProposalCounts(
  db: DbApi,
  config: AppConfig,
  now: number,
): Effect.Effect<ProposalCounts, never> {
  return db
    .listProposals({
      statuses: ["pending", "approved"],
      activeOnly: { now, staleMs: config.agentProposalStaleMs },
    })
    .pipe(
      Effect.map(summarizeProposals),
      Effect.catch(() => Effect.succeed({ pending: 0, approved: 0, pendingSummary: [] })),
    );
}

function readCycleState(
  db: DbApi,
  config: AppConfig,
  decisionLimit: number,
  now: number,
): Effect.Effect<CycleState, never> {
  return Effect.gen(function* () {
    const healthRaw = yield* db
      .getMetadata(CYCLE_HEALTH_METADATA_KEY)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const health = parseCycleHealth(healthRaw);
    const marketStageRaw = yield* db
      .getMetadata(MARKET_STAGE_HISTORY_METADATA_KEY)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const marketStage = readMarketStageStatus(marketStageRaw);
    // Projected read: the decision projection below consumes only scalar
    // fields (plus the small rule-ids blob), so never SELECT * — that pulled
    // every row's metrics/risk JSON through SQLite on each status call.
    // Partial DbApi doubles without the projected read fall back to the
    // full row read, whose extra fields are simply ignored here.
    const auditRead =
      db.getRecentAuditSummaries !== undefined
        ? db.getRecentAuditSummaries(decisionLimit)
        : db.getRecentAudit(decisionLimit);
    const auditRows = yield* auditRead.pipe(
      Effect.catch(() => Effect.succeed<ReadonlyArray<RecentAuditSummary>>([])),
    );
    const latestDecisionTs =
      auditRows.length > 0 ? Number(auditRows[0]?.timestamp ?? 0) || null : null;
    return {
      auditRows,
      lastCycle: readLastCycle(config, health, latestDecisionTs, now),
      health,
      marketStage,
    };
  });
}

function readAutonomousState(
  db: DbApi,
  config: AppConfig,
  walletAddress: string,
): Effect.Effect<AutonomousState, never> {
  return Effect.gen(function* () {
    const candidates = yield* db
      .listTokenCandidates(walletAddress, config.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<TokenCandidateRecord>>([])));
    const operations = yield* db
      .listExecutionOperations(walletAddress, config.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<ExecutionOperationRecord>>([])));
    // A failed read is NOT an empty queue: preserve the failure so health and
    // diagnostics can say "unknown" instead of "nothing pending".
    const settlementsRead = yield* db
      .listSettlementJobs(walletAddress, config.agentInstanceId)
      .pipe(
        Effect.map((rows) => ({ ok: true as const, rows })),
        Effect.catch(() =>
          // SAFETY: the empty array is the failure payload for ReadonlyArray<SettlementJobRecord>; the ok:false flag records that the read failed.
          Effect.succeed({ ok: false as const, rows: [] as ReadonlyArray<SettlementJobRecord> }),
        ),
      );
    const safetyPauseRead = yield* db.getSafetyPause(walletAddress, config.agentInstanceId).pipe(
      Effect.map((pause) => ({ ok: true as const, pause })),
      Effect.catch(() => Effect.succeed({ ok: false as const, pause: null })),
    );
    return {
      candidates,
      operations,
      settlements: settlementsRead.rows,
      settlementsReadFailed: !settlementsRead.ok,
      safetyPauseRaw: safetyPauseRead.pause,
      safetyPauseReadFailed: !safetyPauseRead.ok,
    };
  });
}

function readSolEquityView(
  db: DbApi,
  config: AppConfig,
  summary: HarnessPortfolioSummary,
  solPriceUsd: number | null,
  walletAddress: string,
  now: number,
): Effect.Effect<SolEquityStatusView, never> {
  return Effect.gen(function* () {
    const baseline = yield* loadDailyEquityBaseline(db, {
      walletAddress,
      agentInstanceId: config.agentInstanceId,
    });
    return buildSolEquityView({
      solPriceUsd,
      totalEquitySol: summary.totalEquitySol,
      walletKnown: summary.walletKnown,
      baselineDay: baseline.day,
      baselineSol: baseline.equitySol,
      todayUtc: new Date(now).toISOString().slice(0, 10),
      gateEnabled: config.solDailyDrawdownEnabled,
      maxDailyDrawdownPctSol: config.maxSolDailyDrawdownPct,
    });
  });
}

const CLOSED_PERFORMANCE_DAY_MS = 24 * 60 * 60 * 1000;

function isPricedEconomicClose(position: PositionRecord, cutoff: number | null): boolean {
  const closedAt = position.closedAt ?? position.paperExitedAt;
  if (closedAt === null) return false;
  if (cutoff !== null && closedAt < cutoff) return false;
  const realized = position.realizedPnlUsd;
  if (realized === null || !Number.isFinite(realized)) return false;
  const classification = classifyLedgerRow({
    depositedUsd: position.depositedUsd,
    realizedPnlUsd: realized,
  });
  return isReportPerformanceCohortPosition(position, classification);
}

function positiveFinite(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function ratioPct(part: number, whole: number): number {
  return whole === 0 ? 0 : (part / whole) * 100;
}

function closedPerformancePeriod(
  rows: ReadonlyArray<PositionRecord>,
  lookbackMs: number | null,
  now: number,
): CompanionPnlPeriod {
  const cutoff = lookbackMs === null ? null : now - lookbackMs;
  let closedPositions = 0;
  let wins = 0;
  let realizedPnlUsd = 0;
  let capitalDeployedUsd = 0;
  let feesEarnedUsd = 0;
  let bestTradeUsd = Number.NEGATIVE_INFINITY;
  let worstTradeUsd = Number.POSITIVE_INFINITY;
  for (const position of rows) {
    if (!isPricedEconomicClose(position, cutoff)) continue;
    const realized = position.realizedPnlUsd ?? 0;
    closedPositions += 1;
    realizedPnlUsd += realized;
    capitalDeployedUsd += position.depositedUsd;
    feesEarnedUsd += positiveFinite(position.cumulativeFeesClaimedUsd);
    if (realized > 0) wins += 1;
    bestTradeUsd = Math.max(bestTradeUsd, realized);
    worstTradeUsd = Math.min(worstTradeUsd, realized);
  }
  return {
    closedPositions,
    winRatePct: closedWinRatePct(wins, closedPositions) ?? 0,
    realizedPnlUsd,
    realizedPnlPct: ratioPct(realizedPnlUsd, capitalDeployedUsd),
    capitalDeployedUsd,
    feesEarnedUsd,
    bestTradeUsd: closedPositions === 0 ? 0 : bestTradeUsd,
    worstTradeUsd: closedPositions === 0 ? 0 : worstTradeUsd,
  };
}

function buildClosedPerformance(
  rows: ReadonlyArray<PositionRecord>,
  now: number,
): CompanionClosedPerformance {
  return {
    periods: {
      "all-time": closedPerformancePeriod(rows, null, now),
      "7d": closedPerformancePeriod(rows, 7 * CLOSED_PERFORMANCE_DAY_MS, now),
      "30d": closedPerformancePeriod(rows, 30 * CLOSED_PERFORMANCE_DAY_MS, now),
      "90d": closedPerformancePeriod(rows, 90 * CLOSED_PERFORMANCE_DAY_MS, now),
    },
  };
}

/** Closed-ledger read for companion cards; a failed read stays absent (never zero-filled). */
function readClosedPerformance(
  db: DbApi,
  now: number,
): Effect.Effect<CompanionClosedPerformance | undefined, never> {
  return db.getClosedPositions().pipe(
    Effect.map((rows) => buildClosedPerformance(rows, now)),
    Effect.catch(() => Effect.succeed(undefined)),
  );
}

function readHarnessPaperCashUsd(
  db: DbApi,
  config: AppConfig,
  positions: ReadonlyArray<PositionRecord>,
): Effect.Effect<number | null, never> {
  if (!config.paperTrading) return Effect.succeed(null);
  return loadPaperCashLedger(db, config.paperPortfolioUsd, positions).pipe(
    Effect.map((ledger) => ledger.cashUsd),
    Effect.catch((error) => {
      logger.warn("harness paper cash ledger read failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return Effect.succeed(null);
    }),
  );
}

async function capitalEfficiencyWithPlan(args: {
  readonly config: AppConfig;
  readonly positions: CapitalEfficiencyInput["positions"];
  readonly totalEquityUsd: number;
  readonly walletBalanceUsd: number | null;
  readonly walletKnown: boolean;
  /** Engine paper-cash ledger (seed + realized − committed − rent); null = read failed/not paper. */
  readonly paperCashUsd?: number | null | undefined;
}): Promise<CapitalEfficiency> {
  const base = computeCapitalEfficiency({
    positions: args.positions,
    totalEquityUsd: args.totalEquityUsd,
    walletBalanceUsd: args.walletBalanceUsd,
    walletKnown: args.walletKnown,
    slotsMax: args.config.maxOpenPositions,
  });
  // PR-3 deployment planner (diagnostic-only, additive): paper equity is the
  // configured paper portfolio; live equity needs a known wallet read.
  const equityUsd = args.config.paperTrading
    ? args.config.paperPortfolioUsd
    : args.walletKnown
      ? args.totalEquityUsd
      : null;
  const cashUsd =
    args.walletKnown && args.walletBalanceUsd !== null
      ? args.walletBalanceUsd
      : args.config.paperTrading
        ? (args.paperCashUsd ?? Math.max(0, args.config.paperPortfolioUsd - base.deployedUsd))
        : null;
  return {
    ...base,
    deploymentPlan: await capitalDeploymentPlanFromConfig(args.config, {
      equityUsd,
      cashUsd,
      deployedUsd: base.deployedUsd,
      slotsMax: base.slotsMax,
      slotsUsed: base.slotsUsed,
    }),
  };
}

/**
 * Build the unified read-only harness projection. Performs zero writes and
 * zero network I/O; callers may pass fresh wallet/SOL values when available.
 */
export function readHarnessReadModel(
  input: HarnessReadModelInput,
): Effect.Effect<HarnessReadModel, Error, never> {
  return Effect.gen(function* () {
    const { db, config, dbPath } = input;
    const now = input.now ?? Date.now();
    const decisionLimit = Math.max(1, Math.min(200, Math.trunc(input.decisionLimit ?? 20)));
    const configDir = input.configDir ?? process.env.PRISM_CONFIG_DIR ?? getPrismUserConfigDir();
    const walletResolution = yield* failOpenPromise(
      "harness-read-model.deriveWalletAddress",
      () => deriveWalletAddress(config),
      (): WalletAddressResolution => ({
        kind: "sdk-load-failed",
        message: `${SDK_LOAD_FAILED_REASON}: the derivation seam rejected`,
      }),
    );
    const { walletAddress, walletAddressError } = yield* walletScopeEffect(
      walletResolution,
      config.paperTrading === true,
    );
    const autonomousWalletAddress = walletAddress ?? "paper";

    const positionSnapshot = yield* readPositionSnapshot(
      db,
      positionSnapshotReadOptions(db, dbPath, input.ledgerKernelDeps),
    );
    const enrichment = yield* enrichPositions(db, [
      ...positionSnapshot.activePositions,
      ...positionSnapshot.pendingClosePositions,
    ]);
    const positions = enrichment.positions;
    const prices = yield* readSnapshotPrices(db, positions);
    const shadows = yield* readShadowHedgeStates(db, positions);
    const realizedPnlUsd = positionSnapshot.closedRealizedPnlUsd;
    const cycleState = yield* readCycleState(db, config, decisionLimit, now);
    const health = cycleState.health;
    const walletBalanceUsd = resolveStoredWalletBalance(input, health);
    const solPriceUsd = resolveStoredSolPrice(input, health);
    const summary = computeHarnessSummary(
      positions,
      walletBalanceUsd,
      solPriceUsd,
      realizedPnlUsd,
      positionSnapshot.closedRealizedPnlSol,
    );
    const proposalCounts = yield* readProposalCounts(db, config, now);
    const autonomous = yield* readAutonomousState(db, config, autonomousWalletAddress);
    const safetyPause = normalizeSafetyPause(autonomous.safetyPauseRaw);
    const settlementSummary = yield* readSettlementSummary(
      db,
      autonomous.settlements,
      autonomous.settlementsReadFailed,
    );
    const solEquity = yield* readSolEquityView(
      db,
      config,
      summary,
      solPriceUsd,
      autonomousWalletAddress,
      now,
    );
    const projectedPositions = projectPositions(
      positions,
      prices,
      shadows,
      enrichment.currentActiveBinIds,
      now,
    );
    const candidatesJson = mapCandidates(autonomous.candidates);
    const lastCycle = cycleState.lastCycle;
    // PID liveness alone is not ownership: the OS can recycle a dead
    // daemon's PID. The shared identity-aware check (boot id + process start
    // time + engine command line) is what doctor/backup/update use too.
    const lock = activeDaemonLock(path.join(configDir, "dev.lock"));
    const running = lock !== null || (lastCycle.timestampMs !== null && !lastCycle.stale);
    const configHistory = yield* readConfigHistory(db);
    const pendingConfigChanges = configHistory.filter((event) => event.appliedAt === null).length;
    const currentEpochRegression = yield* readCurrentEpochRegressionStatus(db);
    const diagnostics = [
      ...buildDiagnostics(
        config,
        summary,
        lastCycle,
        safetyPause,
        now,
        autonomous.safetyPauseReadFailed,
        autonomous.settlementsReadFailed,
        positionSnapshot.readFailed,
      ),
      ...configHealthDiagnostics(inspectConfigVersion(configDir), pendingConfigChanges),
    ];
    const paperCashUsd = yield* readHarnessPaperCashUsd(db, config, positions);
    const capitalEfficiency = yield* failOpenPromise(
      "harness.capital-deployment-plan",
      () =>
        capitalEfficiencyWithPlan({
          config,
          positions,
          totalEquityUsd: summary.totalEquityUsd,
          walletBalanceUsd: summary.walletBalanceUsd,
          walletKnown: summary.walletKnown,
          paperCashUsd,
        }),
      () =>
        computeCapitalEfficiency({
          positions,
          totalEquityUsd: summary.totalEquityUsd,
          walletBalanceUsd: summary.walletBalanceUsd,
          walletKnown: summary.walletKnown,
          slotsMax: config.maxOpenPositions,
        }),
    );
    const paperFidelity = isPaperParityProfile(config);
    const analytics =
      input.includeAnalytics === true
        ? yield* buildReportAnalytics({
            db,
            dbPath,
            nowMs: now,
            walletAddress,
            agentInstanceId: config.agentInstanceId,
          })
        : undefined;
    const closedPerformance =
      input.includeClosedPerformance === true ? yield* readClosedPerformance(db, now) : undefined;

    return {
      ok: true as const,
      instanceId: computeHarnessInstanceId({
        configDir,
        dbPath,
        agentInstanceId: config.agentInstanceId,
        paperTrading: config.paperTrading,
      }),
      paperTrading: config.paperTrading,
      running,
      stale: lastCycle.stale,
      dbPath,
      timestamp: new Date(now).toISOString(),
      proposals: {
        mode: config.agentProposalMode,
        ...proposalCounts,
      },
      portfolio: summary,
      capitalEfficiency,
      solEquity,
      paperFidelity: {
        isParity: paperFidelity.isParity,
        mode: paperFidelity.mode,
        banner: paperFidelity.banner,
      },
      positions: projectedPositions,
      recentDecisions: mapRecentDecisions(cycleState.auditRows, decisionLimit),
      diagnostics,
      safetyPause,
      safetyPauseReadFailed: autonomous.safetyPauseReadFailed,
      positionsReadFailed: positionSnapshot.readFailed,
      walletAddressError,
      settlements: settlementSummary,
      lastCycle,
      marketStage: cycleState.marketStage,
      managedPools: buildManagedPools(config, projectedPositions, candidatesJson),
      autonomous: {
        mode: config.autonomousTokenMode,
        walletAddress,
        agentInstanceId: config.agentInstanceId,
        candidates: candidatesJson,
        operations: mapOperations(autonomous.operations),
        settlements: mapSettlements(autonomous.settlements),
        safetyPause,
      },
      realizedPnlUsd,
      currentEpochRegression,
      netIfClosedUsd: summary.netIfClosedUsd,
      analytics,
      closedPerformance,
    };
  });
}

/** Compact decision projection (shared by MCP and HTTP; no raw metric blobs). */
export function projectHarnessDecision(row: {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly executed: boolean;
  readonly paperTrading: boolean;
  readonly error: string | null;
  readonly ruleIdsJson: string | null;
  readonly positionId: string | null;
}): HarnessDecisionJson {
  return mapRecentDecisions([row], 1)[0]!;
}

export function filterHarnessDecisions(
  rows: ReadonlyArray<HarnessDecisionJson>,
  filter: { readonly action?: string | undefined; readonly poolAddress?: string | undefined },
): HarnessDecisionJson[] {
  return rows.filter(
    (row) =>
      (filter.action === undefined || row.action === filter.action) &&
      (filter.poolAddress === undefined || row.poolAddress === filter.poolAddress),
  );
}
