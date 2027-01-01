import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createLogger, redactSecrets } from "./logger.js";
import { failOpenPromise } from "./promise-seam.js";
import type { AgentStateApi } from "./services.js";
import {
  AgentStateService,
  DbService,
  HttpStatusServerService,
  type DbApi,
  type JsonValue,
} from "./services.js";
import type { AppConfig } from "./config-service.js";
import type { PrismStateSnapshot } from "./state-service.js";
import type { HarnessProposalSummary, HarnessReadModel } from "./harness-read-model.js";
import { readHarnessReadModel } from "./harness-read-model.js";
import { NO_EPOCH_REGRESSION } from "./deploy-epochs.js";
import { getCurrentVersion } from "./version.js";
import { getPrismConfigDir, getPrismDbPath } from "./paths.js";
import { computeCapitalEfficiency } from "./capital-efficiency.js";
import { capitalDeploymentPlanFromConfig } from "./capital-deployment.js";
import { HTTP_STATUS_STREAM_ENDPOINT } from "./harness-contracts.js";
import { COMPANION_V1_ENDPOINTS } from "./companion-http-contracts.js";
import {
  buildNonSecretConfigSnapshot,
  buildRedactedBugBundle,
  extractGateTag,
  extractGateTags,
  scrubCompanionText,
} from "./bug-bundle.js";
import { buildCompanionOpenApiDocument } from "./companion-openapi.js";
import { bloodKernelShadowStats } from "./blood-kernels-worker.js";
import { bloodOrchestratorShadowStats } from "./cycle/blood-orchestrator-shadow.js";
import { loadConfigTomlValues } from "./config-toml.js";
import type { AgentProposal } from "./types.js";
import {
  COMPANION_EVENT_MAX_CLIENTS,
  COMPANION_EVENT_SCHEMA_VERSION,
  companionEventsAfter,
  formatSseEvent,
  subscribeCompanionEvents,
  type CompanionEvent,
  type CompanionLane,
} from "./companion-events.js";

/**
 * Read-only loopback status API (GET /health, /status, /positions,
 * /decisions, /proposals, /diagnostics, /settlements, /config, /agent-policy)
 * plus the versioned companion surface (GET /v1/summary, /v1/positions,
 * /v1/scan/latest, and the SSE stream GET /v1/events/stream).
 * Writes moved to the DB-backed proposal queue: `prism propose|approve` (CLI)
 * and `prism mcp` — this server never mutates. Binds 127.0.0.1 only; reads
 * rely on loopback trust.
 */
const logger = createLogger("HttpStatusServer");

const SSE_HEARTBEAT_MS = 30_000;
const SSE_QUEUE_HIGH_WATER_MARK = 64;
const SCAN_LATEST_POOL_LIMIT = 20;
const SCAN_TEXT_MAX_CHARS = 400;
const MAX_GATE_TAGS = 8;
const COMPANION_DEFAULT_LIMIT = 50;
const COMPANION_MAX_LIMIT = 200;

const DECISION_ACTIONS = new Set(["ENTER", "EXIT", "HOLD", "REBALANCE"]);
const PROPOSAL_STATUS_FILTERS = new Set(["pending", "approved", "all"]);

type ProposalStatusFilter = "pending" | "approved" | "all";

function isProposalStatusFilter(value: string): value is ProposalStatusFilter {
  return PROPOSAL_STATUS_FILTERS.has(value);
}

const SETTLEMENT_STATUS_KEYS = [
  "pending",
  "prepared",
  "submitted",
  "confirmed",
  "retryable",
  "terminal",
] as const;

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} satisfies Record<string, string>;

/** Parse a `Last-Event-ID` header; null when absent/malformed. */
function parseLastEventId(raw: string | null): number | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function finiteOrNull(value: number): number | null {
  return Number.isFinite(value) ? value : null;
}

function finiteOrZero(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function isoOrNull(value: number): string | null {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars);
}

/**
 * Structured `[gate-name]` tags embedded in an audit reasoning string.
 * Scrub-first extraction so a bracketed credential can never surface.
 */
function gateTags(reasoning: string): string[] {
  return extractGateTags(reasoning, MAX_GATE_TAGS).map((tag) => tag.slice(1, -1));
}

function countByLane(
  positions: ReadonlyArray<{ readonly lane: CompanionLane }>,
): Record<CompanionLane, number> {
  const counts: Record<CompanionLane, number> = {
    normal: 0,
    "hot-window": 0,
    launch: 0,
    "fallen-angel": 0,
  };
  for (const position of positions) counts[position.lane] += 1;
  return counts;
}

/** HEAD mirrors the GET status/headers without a body. */
function headOnlyResponse(response: Response): Response {
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

interface V1PositionItem {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly pair: string;
  readonly lane: CompanionLane;
  readonly inRange: boolean | null;
  readonly oorSide: "above" | "below" | null;
  readonly openedAt: string | null;
  readonly ageMinutes: number | null;
  readonly entryUsd: number;
  readonly currentUsd: number;
  readonly accruedFeesUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly activeBinId: number | null;
}

interface V1ScanPoolItem {
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly executed: boolean;
  readonly cycleId: string;
  readonly timestamp: string;
  readonly reasoning: string;
  readonly gates: ReadonlyArray<string>;
  readonly ruleIds: ReadonlyArray<string>;
  readonly error: string | null;
}

interface V1RangeProjection {
  readonly activeBinId: number | null;
  readonly lowerBinId: number | null;
  readonly upperBinId: number | null;
  readonly inRange: boolean | null;
  readonly oorSide: "above" | "below" | null;
}

function projectV1Range(position: HarnessReadModel["positions"][number]): V1RangeProjection {
  // Current range status comes from the latest OBSERVED pool bin. The stored
  // position row bin is the entry/valuation anchor and never moves, so using
  // it would report a position as in-range after the pool walked away.
  const activeBinId =
    position.currentActiveBinId === null ? null : finiteOrNull(position.currentActiveBinId);
  const lowerBinId = finiteOrNull(position.lowerBinId);
  const upperBinId = finiteOrNull(position.upperBinId);
  if (activeBinId === null || lowerBinId === null || upperBinId === null) {
    return { activeBinId, lowerBinId, upperBinId, inRange: null, oorSide: null };
  }
  const inRange = activeBinId >= lowerBinId && activeBinId <= upperBinId;
  return {
    activeBinId,
    lowerBinId,
    upperBinId,
    inRange,
    oorSide: inRange ? null : activeBinId < lowerBinId ? "below" : "above",
  };
}

function projectV1Position(
  position: HarnessReadModel["positions"][number],
  now: number,
): V1PositionItem {
  const range = projectV1Range(position);
  const openedAt = isoOrNull(position.timestamp);
  return {
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    pair: `${position.tokenXSymbol}/${position.tokenYSymbol}`,
    lane: position.lane,
    inRange: range.inRange,
    oorSide: range.oorSide,
    openedAt,
    ageMinutes:
      openedAt === null ? null : Math.max(0, Math.round((now - position.timestamp) / 60_000)),
    entryUsd: finiteOrZero(position.depositedUsd),
    currentUsd: finiteOrZero(position.currentValueUsd),
    accruedFeesUsd: finiteOrZero(position.feesClaimedUsd),
    unrealizedPnlUsd: finiteOrZero(position.unrealizedPnlUsd),
    unrealizedPnlPct: finiteOrZero(position.unrealizedPnlPct),
    lowerBinId: range.lowerBinId,
    upperBinId: range.upperBinId,
    activeBinId: range.activeBinId,
  };
}

function sanitizeConfig(cfg: AppConfig): JsonValue {
  return {
    paperTrading: cfg.paperTrading,
    scanIntervalMs: cfg.scanIntervalMs,
    minPoolTvlUsd: cfg.minPoolTvlUsd,
    minFeeIlRatio: cfg.minFeeIlRatio,
    tvlDropExitPct: cfg.tvlDropExitPct,
    volumeAuthThreshold: cfg.volumeAuthThreshold,
    confidenceThreshold: cfg.confidenceThreshold,
    paperPortfolioUsd: cfg.paperPortfolioUsd,
    minBinUtilization: cfg.minBinUtilization,
    maxRebalanceRangeBins: cfg.maxRebalanceRangeBins,
    maxOpenPositions: cfg.maxOpenPositions,
    stopLossPct: cfg.stopLossPct,
    trailingStopPct: cfg.trailingStopPct,
    agentHttpPort: cfg.agentHttpPort,
    agentProposalMode: cfg.agentProposalMode,
    agentProposalStaleMs: cfg.agentProposalStaleMs,
  };
}

/** Parse the Bun.serve request URL; null when malformed (caller returns 400). */
function parseRequestUrl(requestUrl: string): URL | null {
  try {
    return new URL(requestUrl);
  } catch {
    return null;
  }
}

/** Loopback-only Host header (DNS-rebinding defense). */
function isAllowedHostHeader(host: string | null): boolean {
  if (host === null) return false;
  return /^(127\.0\.0\.1|localhost)(:\d{1,5})?$/i.test(host.trim());
}

/** When present, Origin must also be a loopback HTTP(S) origin. */
function isAllowedOriginHeader(origin: string | null): boolean {
  if (origin === null) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost";
  } catch {
    return false;
  }
}
/** Parse the /decisions limit query param, clamped to [0, 100]. */
function parseDecisionsLimit(rawLimit: string | null): number {
  const parsed = parseInt(rawLimit ?? "10", 10);
  const sane = Number.isFinite(parsed) && parsed >= 0 ? parsed : 10;
  return Math.min(Math.max(0, sane), 100);
}

/** Parse a companion v1 limit query param, clamped to [1, max]. */
function parseCompanionLimit(
  rawLimit: string | null,
  fallback = COMPANION_DEFAULT_LIMIT,
  max = COMPANION_MAX_LIMIT,
): number {
  const parsed = Number.parseInt(rawLimit ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(1, parsed), max);
}

/** Status counts for the settlement diagnostic surface (all six statuses). */
function emptySettlementStatusCounts(): Record<(typeof SETTLEMENT_STATUS_KEYS)[number], number> {
  return {
    pending: 0,
    prepared: 0,
    submitted: 0,
    confirmed: 0,
    retryable: 0,
    terminal: 0,
  };
}

/** Shared JSON error envelope: every non-2xx route response has the same shape. */
function jsonErrorResponse(status: number, error: string, message: string): Response {
  return new Response(
    JSON.stringify({ ok: false, code: error, error, message: redactSecrets(message) }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

type ReadModelProvider = (options?: {
  readonly decisionLimit?: number;
  readonly includeClosedPerformance?: boolean;
}) => Effect.Effect<HarnessReadModel, Error>;

interface HttpStatusServerDeps {
  readonly readModel?: ReadModelProvider | undefined;
  readonly db?: DbApi | undefined;
}

function mapProposalSummary(p: {
  readonly proposalId: string;
  readonly poolAddress: string;
  readonly action: HarnessProposalSummary["action"];
  readonly confidence: number;
  readonly source: HarnessProposalSummary["source"];
  readonly sourceAgent?: string | undefined;
  readonly proposedAt: number;
  readonly expiresAt: number;
  readonly status: HarnessProposalSummary["status"];
}): HarnessProposalSummary {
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

function readModelInput(
  config: AppConfig,
  db: DbApi,
  dbPath: string,
  options?: {
    readonly decisionLimit?: number;
    readonly includeClosedPerformance?: boolean;
  },
): Parameters<typeof readHarnessReadModel>[0] {
  const base = { db, config, dbPath };
  const decisionLimit = options?.decisionLimit;
  const includeClosedPerformance = options?.includeClosedPerformance;
  if (decisionLimit === undefined && includeClosedPerformance === undefined) return base;
  if (decisionLimit !== undefined && includeClosedPerformance !== undefined) {
    return { ...base, decisionLimit, includeClosedPerformance };
  }
  if (decisionLimit !== undefined) return { ...base, decisionLimit };
  return { ...base, includeClosedPerformance: includeClosedPerformance === true };
}

const EMPTY_FALLBACK_PORTFOLIO = {
  totalValueUsd: 0,
  unrealizedPnlUsd: 0,
  walletBalanceUsd: 0,
  realizedPnlUsd: 0,
  openPositions: 0,
} as const;

export class HttpStatusServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly readModel: ReadModelProvider | undefined;
  private readonly db: DbApi | undefined;
  /** Teardown hooks for open SSE streams (server shutdown closes them all). */
  private readonly sseClients = new Set<() => void>();

  constructor(
    private readonly config: AppConfig,
    private readonly state: AgentStateApi,
    deps: HttpStatusServerDeps = {},
  ) {
    this.db = deps.db;
    if (deps.readModel !== undefined) {
      this.readModel = deps.readModel;
      return;
    }
    if (deps.db !== undefined) {
      const db = deps.db;
      const dbPath =
        this.config.sqliteDbPath.trim() !== ""
          ? this.config.sqliteDbPath
          : (process.env.SQLITE_DB_PATH ?? getPrismDbPath());
      this.readModel = (options) =>
        readHarnessReadModel(readModelInput(this.config, db, dbPath, options));
      return;
    }
    this.readModel = undefined;
  }

  private readModelEffect(options?: {
    readonly decisionLimit?: number;
    readonly includeClosedPerformance?: boolean;
  }): Effect.Effect<HarnessReadModel, Error> | null {
    if (this.readModel === undefined) return null;
    return this.readModel(options);
  }

  /** Snapshot-derived fallback for unit constructions without a DB provider. */
  private async fallbackModel(snapshot: PrismStateSnapshot): Promise<HarnessReadModel> {
    const pendingProposals = snapshot.pendingProposals ?? [];
    const recentDecisions = snapshot.recentDecisions ?? [];
    const portfolio = snapshot.portfolio ?? EMPTY_FALLBACK_PORTFOLIO;
    const totalValueUsd = portfolio.totalValueUsd;
    const unrealizedPnlUsd = portfolio.unrealizedPnlUsd;
    const walletBalanceUsd = portfolio.walletBalanceUsd;
    const realizedPnlUsd = portfolio.realizedPnlUsd;
    const openPositions = portfolio.openPositions;
    const lastCycleAt = snapshot.lastCycleAt ?? null;
    const scanCount = snapshot.scanCount ?? 0;
    const cycleTimestamp = lastCycleAt === null ? null : new Date(lastCycleAt).toISOString();
    return {
      ok: true,
      instanceId: `snapshot:${this.config.paperTrading ? "paper" : "live"}:${this.config.agentInstanceId}`,
      paperTrading: this.config.paperTrading,
      running: lastCycleAt !== null,
      stale: false,
      dbPath: "",
      timestamp: new Date().toISOString(),
      proposals: {
        mode: this.config.agentProposalMode,
        pending: pendingProposals.filter((p) => p.status === "pending").length,
        approved: pendingProposals.filter((p) => p.status === "approved").length,
        pendingSummary: pendingProposals
          .filter((p) => p.status === "pending")
          .map(mapProposalSummary),
      },
      portfolio: {
        totalDepositedUsd: 0,
        totalCurrentValueUsd: totalValueUsd,
        totalUnrealizedPnlUsd: unrealizedPnlUsd,
        totalUnrealizedPnlPct: 0,
        totalFeesClaimedUsd: 0,
        totalRewardsClaimedUsd: 0,
        positionCount: openPositions,
        walletBalanceUsd,
        totalEquityUsd: totalValueUsd,
        walletKnown: true,
        realizedPnlUsd,
        netIfClosedUsd: realizedPnlUsd + unrealizedPnlUsd,
      },
      capitalEfficiency: await (async () => {
        const base = computeCapitalEfficiency({
          positions: [],
          totalEquityUsd: totalValueUsd,
          walletBalanceUsd,
          walletKnown: true,
          slotsMax: this.config.maxOpenPositions,
        });
        return {
          ...base,
          deploymentPlan: await capitalDeploymentPlanFromConfig(this.config, {
            equityUsd: this.config.paperTrading ? this.config.paperPortfolioUsd : totalValueUsd,
            cashUsd: walletBalanceUsd,
            deployedUsd: base.deployedUsd,
            slotsMax: base.slotsMax,
            slotsUsed: base.slotsUsed,
          }),
        };
      })(),
      solEquity: {
        priceUsd: null,
        equitySol: null,
        baselineDay: null,
        baselineSol: null,
        dailyDrawdownPctSol: null,
        gateEnabled: false,
        maxDailyDrawdownPctSol: 0,
      },
      paperFidelity: {
        isParity: false,
        mode: "idealized-sandbox",
        banner: "Paper fidelity: unavailable (snapshot fallback)",
      },
      positions: [],
      recentDecisions: recentDecisions.map((d) => ({
        timestamp: new Date(d.timestamp).toISOString(),
        cycleId: d.cycleId,
        action: d.action,
        pool: d.poolAddress,
        poolAddress: d.poolAddress,
        confidence: d.confidence,
        reasoning: d.reasoning,
        executed: d.executed,
        paperTrading: this.config.paperTrading,
        positionId: null,
        error: null,
        ruleIds: [],
      })),
      diagnostics: [],
      safetyPause: null,
      safetyPauseReadFailed: false,
      positionsReadFailed: false,
      walletAddressError: null,
      settlements: {
        pendingCount: 0,
        pendingNotionalUsd: 0,
        pendingUnpricedCount: 0,
        totalCount: 0,
        readFailed: false,
      },
      lastCycle: {
        timestamp: cycleTimestamp,
        timestampMs: lastCycleAt,
        budgetSkipped: 0,
        rpc429s: 0,
        rpcFailovers: 0,
        rpcBudgetExhausted: 0,
        rpcDegraded: false,
        stale: false,
        staleAfterMs: Math.max((this.config.scanIntervalMs ?? 600_000) * 2, 60_000),
        scanCount,
        source: lastCycleAt === null ? "none" : "heartbeat",
      },
      marketStage: null,
      managedPools: [],
      autonomous: {
        mode: this.config.autonomousTokenMode,
        walletAddress: null,
        agentInstanceId: this.config.agentInstanceId,
        candidates: [],
        operations: [],
        settlements: [],
        safetyPause: null,
      },
      realizedPnlUsd,
      currentEpochRegression: NO_EPOCH_REGRESSION,
      netIfClosedUsd: realizedPnlUsd + unrealizedPnlUsd,
    };
  }

  private async resolveModel(
    snapshot: PrismStateSnapshot,
    options?: { readonly decisionLimit?: number },
  ): Promise<HarnessReadModel> {
    const provider = this.readModelEffect(options);
    if (provider === null) return await this.fallbackModel(snapshot);
    return Effect.runPromise(provider);
  }

  /**
   * Versioned endpoints require the DB-backed read model; without one they
   * answer 503 `read_model_unavailable` instead of a snapshot-shaped guess.
   */
  private async requireModel(
    snapshot: PrismStateSnapshot,
    options?: {
      readonly decisionLimit?: number;
      readonly includeClosedPerformance?: boolean;
    },
  ): Promise<HarnessReadModel> {
    if (this.readModel === undefined) throw new Error("read model unavailable");
    return this.resolveModel(snapshot, options);
  }

  /** GET /v1/openapi.json — static, secret-free OpenAPI 3.1.0 document. */
  private v1OpenApiResponse(): Response {
    return Response.json(buildCompanionOpenApiDocument({ version: getCurrentVersion() }));
  }

  /** Known non-secret config values (env > config.toml), scrubbed of URLs. */
  private companionConfigSnapshot(): Record<string, string> {
    let tomlValues: Record<string, string> = {};
    try {
      tomlValues = Object.fromEntries(loadConfigTomlValues(getPrismConfigDir()).values);
    } catch {
      tomlValues = {};
    }
    return buildNonSecretConfigSnapshot([process.env, tomlValues]);
  }

  /** GET /v1/config — redacted non-secret snapshot; never a secret/env-only key. */
  private v1ConfigResponse(): Response {
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      redacted: true,
      timestamp: new Date().toISOString(),
      config: this.companionConfigSnapshot(),
      runtime: {
        paperTrading: this.config.paperTrading,
        proposalMode: this.config.agentProposalMode,
        marketScanEnabled: this.config.marketScanEnabled === true,
        launchScanEnabled: this.config.launchScanEnabled === true,
        hotWindowEnabled: this.config.hotWindowEnabled === true,
        fallenAngelEnabled: this.config.fallenAngelEnabled === true,
      },
    });
  }

  /** GET /v1/capabilities — machine-readable route/lane discovery for bots. */
  private async v1CapabilitiesResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.requireModel(snapshot, { decisionLimit: 1 });
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      readOnly: true,
      version: getCurrentVersion(),
      paperTrading: model.paperTrading,
      proposalMode: model.proposals.mode,
      // null (not false) when the pause ledger could not be read: an unknown
      // pause must never look like a proven inactive one. `healthy` on
      // /v1/summary and /health already treats the read failure as unhealthy.
      safetyPauseActive: model.safetyPauseReadFailed ? null : model.safetyPause?.active === true,
      safetyPauseReadFailed: model.safetyPauseReadFailed,
      lanes: {
        normal: true,
        marketScan: this.config.marketScanEnabled === true,
        launch: this.config.launchScanEnabled === true,
        hotWindow: this.config.hotWindowEnabled === true,
        fallenAngel: this.config.fallenAngelEnabled === true,
      },
      sse: {
        maxClients: COMPANION_EVENT_MAX_CLIENTS,
        activeClients: this.sseClients.size,
      },
      bloodKernel: bloodKernelShadowStats(),
      bloodOrchestrator: bloodOrchestratorShadowStats(),
      endpoints: [...COMPANION_V1_ENDPOINTS, HTTP_STATUS_STREAM_ENDPOINT],
    });
  }

  /** GET /v1/decisions — recent audit rows with gate tags, bounded/filterable. */
  private async v1DecisionsResponse(snapshot: PrismStateSnapshot, url: URL): Promise<Response> {
    const rawAction = url.searchParams.get("action");
    const action = rawAction === null ? null : rawAction.trim().toUpperCase();
    if (action !== null && !DECISION_ACTIONS.has(action)) {
      return jsonErrorResponse(
        400,
        "invalid_action",
        "action must be one of ENTER, EXIT, HOLD, REBALANCE",
      );
    }
    const pool = url.searchParams.get("pool");
    const limit = parseCompanionLimit(url.searchParams.get("limit"));
    const model = await this.requireModel(snapshot, { decisionLimit: COMPANION_MAX_LIMIT });
    const filtered = model.recentDecisions.filter(
      (decision) =>
        (pool === null || decision.poolAddress === pool) &&
        (action === null || decision.action.toUpperCase() === action),
    );
    const decisions = filtered.slice(0, limit).map((decision) => ({
      timestamp: decision.timestamp,
      cycleId: decision.cycleId,
      action: decision.action,
      pool: decision.pool,
      poolAddress: decision.poolAddress,
      confidence: finiteOrZero(decision.confidence),
      reasoning: scrubCompanionText(decision.reasoning, SCAN_TEXT_MAX_CHARS),
      executed: decision.executed,
      paperTrading: decision.paperTrading,
      positionId: decision.positionId,
      error:
        decision.error === null ? null : scrubCompanionText(decision.error, SCAN_TEXT_MAX_CHARS),
      ruleIds: decision.ruleIds,
      gateTag: extractGateTag(decision.reasoning),
    }));
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      count: decisions.length,
      filters: { limit, pool, action },
      decisions,
    });
  }

  /** GET /v1/proposals — status-filtered queue view with sourceAgent attribution. */
  private async v1ProposalsResponse(snapshot: PrismStateSnapshot, url: URL): Promise<Response> {
    const rawStatus = (url.searchParams.get("status") ?? "pending").trim().toLowerCase();
    if (!isProposalStatusFilter(rawStatus)) {
      return jsonErrorResponse(400, "invalid_status", "status must be pending, approved, or all");
    }
    const status = rawStatus;
    const limit = parseCompanionLimit(url.searchParams.get("limit"));
    if (this.db === undefined && status !== "pending") {
      // The snapshot fallback only carries pending rows, so answering
      // `approved`/`all` from it would silently omit or zero out approved
      // proposals. Refuse honestly instead of returning a wrong count.
      return jsonErrorResponse(
        503,
        "database_unavailable",
        "Database handle unavailable for non-pending proposal queries",
      );
    }
    const model = await this.requireModel(snapshot, { decisionLimit: 1 });
    const now = Date.now();
    const proposals =
      this.db === undefined
        ? model.proposals.pendingSummary
            .filter((proposal) => status === "all" || proposal.status === status)
            .slice(0, limit)
            .map((proposal) => ({
              proposalId: proposal.proposalId,
              poolAddress: proposal.poolAddress,
              action: proposal.action,
              confidence: finiteOrZero(proposal.confidence),
              source: proposal.source,
              sourceAgent: proposal.sourceAgent ?? null,
              status: proposal.status,
              proposedAt: proposal.proposedAt,
              expiresAt: proposal.expiresAt,
              expired: Date.parse(proposal.expiresAt) < now,
              positionSizeUsd: null,
              reasoning: "",
            }))
        : this.mapDbProposals(
            await Effect.runPromise(
              this.db.listProposals(status === "all" ? undefined : { statuses: [status] }),
            ),
            limit,
            now,
          );
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      mode: model.proposals.mode,
      count: proposals.length,
      proposals,
    });
  }

  private mapDbProposals(
    rows: ReadonlyArray<AgentProposal>,
    limit: number,
    now: number,
  ): ReadonlyArray<{
    readonly proposalId: string;
    readonly poolAddress: string;
    readonly action: AgentProposal["action"];
    readonly confidence: number;
    readonly source: AgentProposal["source"];
    readonly sourceAgent: string | null;
    readonly status: AgentProposal["status"];
    readonly proposedAt: string;
    readonly expiresAt: string;
    readonly expired: boolean;
    readonly positionSizeUsd: number | null;
    readonly reasoning: string;
  }> {
    return [...rows]
      .sort((left, right) => right.proposedAt - left.proposedAt)
      .slice(0, limit)
      .map((proposal) => ({
        proposalId: proposal.proposalId,
        poolAddress: proposal.poolAddress,
        action: proposal.action,
        confidence: finiteOrZero(proposal.confidence),
        source: proposal.source,
        sourceAgent: proposal.sourceAgent ?? null,
        status: proposal.status,
        proposedAt: new Date(proposal.proposedAt).toISOString(),
        expiresAt: new Date(proposal.expiresAt).toISOString(),
        expired: proposal.expiresAt < now,
        positionSizeUsd: proposal.positionSizeUsd ?? null,
        reasoning: scrubCompanionText(proposal.reasoning, SCAN_TEXT_MAX_CHARS),
      }));
  }

  /** GET /v1/settlements — status counts plus recent unresolved/retryable jobs. */
  private async v1SettlementsResponse(snapshot: PrismStateSnapshot, url: URL): Promise<Response> {
    const limit = parseCompanionLimit(url.searchParams.get("limit"));
    const model = await this.requireModel(snapshot, { decisionLimit: 1 });
    const jobs = model.autonomous.settlements;
    const countsByStatus = emptySettlementStatusCounts();
    for (const job of jobs) countsByStatus[job.status] += 1;
    const recent = jobs
      .filter((job) => job.status !== "confirmed" && job.status !== "terminal")
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
      .slice(0, limit)
      .map((job) => ({
        id: job.id,
        positionId: job.positionId,
        status: job.status,
        attempts: job.attempts,
        nextRetryAt: job.nextRetryAt,
        expiresAt: job.expiresAt,
        createdAt: job.createdAt,
        error: job.error === null ? null : scrubCompanionText(job.error, SCAN_TEXT_MAX_CHARS),
      }));
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      summary: model.settlements,
      countsByStatus,
      jobs: recent,
    });
  }

  /** GET /v1/bug-bundle — one-call redacted diagnostic packet. */
  private async v1BugBundleResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.requireModel(snapshot, { decisionLimit: COMPANION_MAX_LIMIT });
    const closedCount =
      this.db === undefined
        ? null
        : await Effect.runPromise(
            this.db.getClosedPositions().pipe(
              Effect.map((rows) => rows.length),
              Effect.catch(() => Effect.succeed<number | null>(null)),
            ),
          );
    return Response.json(
      buildRedactedBugBundle({
        version: getCurrentVersion(),
        generatedAt: new Date().toISOString(),
        paperTrading: model.paperTrading,
        proposalMode: model.proposals.mode,
        safetyPause: model.safetyPause,
        safetyPauseReadFailed: model.safetyPauseReadFailed,
        nonSecretConfig: this.companionConfigSnapshot(),
        decisions: model.recentDecisions,
        settlements: {
          summary: model.settlements,
          jobs: model.autonomous.settlements,
        },
        ledger: {
          openCount: model.positions.length,
          closedCount,
          realizedPnlUsd: model.realizedPnlUsd,
          positionsReadFailed: model.positionsReadFailed,
        },
      }),
    );
  }

  /**
   * GET /v1/summary — compact bot-ready health/portfolio envelope.
   *
   * `?include=pnl` additively includes closed-trade performance for companion
   * `/pnl` cards; that read is opt-in because it scans the closed ledger.
   */
  private async v1SummaryResponse(
    snapshot: PrismStateSnapshot,
    includePnl: boolean,
  ): Promise<Response> {
    const model = await this.requireModel(snapshot, {
      decisionLimit: 1,
      includeClosedPerformance: includePnl,
    });
    const readFailed =
      model.positionsReadFailed || model.safetyPauseReadFailed || model.settlements.readFailed;
    const healthy = model.lastCycle.timestampMs !== null && !model.lastCycle.stale && !readFailed;
    const body = {
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      version: getCurrentVersion(),
      paperTrading: model.paperTrading,
      running: model.running,
      healthy,
      dbReadable: !model.positionsReadFailed,
      positionsReadFailed: model.positionsReadFailed,
      safetyPause: model.safetyPause,
      walletUsd: model.portfolio.walletBalanceUsd,
      deployedUsd: model.portfolio.totalCurrentValueUsd,
      equityUsd: model.portfolio.totalEquityUsd,
      realizedPnlUsd: model.realizedPnlUsd,
      realizedPnlSol: model.portfolio.totalRealizedPnlSol ?? null,
      openCount: model.positions.length,
      maxOpenPositions: this.config.maxOpenPositions,
    };
    if (model.closedPerformance === undefined) return Response.json(body);
    return Response.json({ ...body, pnl: model.closedPerformance });
  }

  /** GET /v1/positions — bot-ready projection of the open position ledger. */
  private async v1PositionsResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.requireModel(snapshot, { decisionLimit: 1 });
    const now = Date.now();
    const positions = model.positions.map((position) => projectV1Position(position, now));
    const sum = (pick: (position: V1PositionItem) => number): number =>
      positions.reduce((total, position) => total + pick(position), 0);
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      dbReadable: !model.positionsReadFailed,
      positionsReadFailed: model.positionsReadFailed,
      count: positions.length,
      totalValueUsd: sum((position) => position.currentUsd),
      totalUnrealizedPnlUsd: sum((position) => position.unrealizedPnlUsd),
      totalAccruedFeesUsd: sum((position) => position.accruedFeesUsd),
      positions,
    });
  }

  /** GET /v1/scan/latest — latest per-pool decision/gate summaries (bounded). */
  private async v1ScanLatestResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.requireModel(snapshot, { decisionLimit: 100 });
    const pools: V1ScanPoolItem[] = [];
    const seen = new Set<string>();
    for (const decision of model.recentDecisions) {
      if (seen.has(decision.poolAddress)) continue;
      seen.add(decision.poolAddress);
      pools.push({
        poolAddress: decision.poolAddress,
        action: decision.action,
        confidence: finiteOrZero(decision.confidence),
        executed: decision.executed,
        cycleId: decision.cycleId,
        timestamp: decision.timestamp,
        reasoning: truncateText(redactSecrets(decision.reasoning), SCAN_TEXT_MAX_CHARS),
        gates: gateTags(decision.reasoning),
        ruleIds: decision.ruleIds,
        error:
          decision.error === null
            ? null
            : truncateText(redactSecrets(decision.error), SCAN_TEXT_MAX_CHARS),
      });
      if (pools.length >= SCAN_LATEST_POOL_LIMIT) break;
    }
    return Response.json({
      schemaVersion: COMPANION_EVENT_SCHEMA_VERSION,
      timestamp: new Date().toISOString(),
      lastCycleAt: model.lastCycle.timestamp,
      slots: {
        open: model.positions.length,
        max: this.config.maxOpenPositions,
        byLane: countByLane(model.positions),
      },
      pools,
    });
  }

  /**
   * GET /v1/events/stream — read-only SSE.
   *
   * Bounded and non-blocking: the bus subscription is synchronous, per-client
   * writes are dropped when that client's stream buffer is full (a slow/stuck
   * reader can never block the emitter or grow memory), heartbeats keep idle
   * proxies honest, and disconnect/shutdown tear the subscription down.
   */
  private eventStreamResponse(request: Request): Response {
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

    const teardown = (): void => {
      if (closed) return;
      closed = true;
      if (heartbeat !== null) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe !== null) {
        unsubscribe();
        unsubscribe = null;
      }
      this.sseClients.delete(teardown);
      try {
        streamController?.close();
      } catch {
        // Already closed/cancelled (or the socket vanished) — nothing to do.
      }
    };

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          streamController = controller;
          const encoder = new TextEncoder();
          const write = (text: string): void => {
            if (closed) return;
            const desiredSize = controller.desiredSize;
            // Full buffer = slow/dead client: drop this frame rather than
            // buffering unboundedly or blocking the emitter.
            if (desiredSize !== null && desiredSize <= 0) return;
            try {
              controller.enqueue(encoder.encode(text));
            } catch {
              teardown();
            }
          };
          write(": connected\n\n");
          const lastEventId = parseLastEventId(request.headers.get("last-event-id"));
          if (lastEventId !== null) {
            for (const event of companionEventsAfter(lastEventId)) write(formatSseEvent(event));
          }
          unsubscribe = subscribeCompanionEvents((event: CompanionEvent) => {
            write(formatSseEvent(event));
          });
          if (unsubscribe === null) return;
          this.sseClients.add(teardown);
          heartbeat = setInterval(() => write(": keepalive\n\n"), SSE_HEARTBEAT_MS);
          if (request.signal.aborted) {
            teardown();
            return;
          }
          request.signal.addEventListener("abort", teardown, { once: true });
        },
        cancel: () => teardown(),
      },
      { highWaterMark: SSE_QUEUE_HIGH_WATER_MARK },
    );

    if (unsubscribe === null) {
      // Stream start runs synchronously; a null subscription means the bus is
      // full. Close the unused stream (no reader will consume it) and answer
      // with a clean 503.
      teardown();
      return jsonErrorResponse(
        503,
        "sse_capacity_exceeded",
        `SSE client limit reached (${COMPANION_EVENT_MAX_CLIENTS})`,
      );
    }
    return new Response(stream, { headers: SSE_HEADERS });
  }

  private async healthResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    try {
      const model = await this.resolveModel(snapshot, { decisionLimit: 1 });
      // A missing heartbeat is not health: `healthy` needs a KNOWN, fresh
      // cycle, and a failed safety-pause/settlement/position read leaves
      // state unknown rather than proving it clear. A failed position-ledger
      // read also makes the DB unreadable as a ledger: never report
      // dbReadable:true + healthy:true over unknown exposure/PnL (#628).
      const readFailed =
        model.positionsReadFailed || model.safetyPauseReadFailed || model.settlements.readFailed;
      const healthy = model.lastCycle.timestampMs !== null && !model.lastCycle.stale && !readFailed;
      return Response.json({
        ok: healthy,
        healthy,
        dbReadable: !model.positionsReadFailed,
        stale: model.lastCycle.stale,
        readFailed,
        safetyPauseReadFailed: model.safetyPauseReadFailed,
        settlementsReadFailed: model.settlements.readFailed,
        positionsReadFailed: model.positionsReadFailed,
        uptimeMs: Date.now() - snapshot.programStartTime,
        version: getCurrentVersion(),
        instanceId: model.instanceId,
        paperTrading: model.paperTrading,
        running: model.running,
        lastCycle: model.lastCycle,
        safetyPause: model.safetyPause,
        ...(this.readModel === undefined ? { source: "snapshot" } : { source: "db" }),
      });
    } catch (error) {
      const message = redactSecrets(error instanceof Error ? error.message : String(error));
      return Response.json(
        {
          ok: false,
          code: "read_model_unavailable",
          healthy: false,
          dbReadable: false,
          positionsReadFailed: true,
          stale: null,
          error: message,
          message,
          version: getCurrentVersion(),
        },
        { status: 503 },
      );
    }
  }

  private async statusResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.resolveModel(snapshot, { decisionLimit: 20 });
    const legacyPortfolio = {
      ...model.portfolio,
      totalValueUsd: model.portfolio.totalEquityUsd,
      unrealizedPnlUsd: model.portfolio.totalUnrealizedPnlUsd,
      realizedPnlUsd: model.realizedPnlUsd,
      openPositions: model.positions.length,
      maxPositions: this.config.maxOpenPositions,
      walletBalanceUsd: model.portfolio.walletBalanceUsd ?? 0,
    };
    return Response.json({
      ...model,
      uptimeMs: Date.now() - snapshot.programStartTime,
      scanCount: snapshot.scanCount,
      lastCycleAt: snapshot.lastCycleAt,
      portfolio: legacyPortfolio,
    });
  }

  private async positionsResponse(
    snapshot: PrismStateSnapshot,
    pool: string | null,
  ): Promise<Response> {
    if (this.readModel === undefined) {
      const positions = pool
        ? snapshot.positions.filter((p) => p.poolAddress === pool)
        : snapshot.positions;
      return Response.json({ ok: true, positionsReadFailed: false, positions });
    }
    const model = await this.resolveModel(snapshot, { decisionLimit: 1 });
    const positions =
      pool !== null ? model.positions.filter((p) => p.poolAddress === pool) : model.positions;
    return Response.json({
      ok: true,
      instanceId: model.instanceId,
      paperTrading: model.paperTrading,
      positionsReadFailed: model.positionsReadFailed,
      positions,
    });
  }

  private async decisionsResponse(
    snapshot: PrismStateSnapshot,
    pool: string | null,
    limit: number,
  ): Promise<Response> {
    if (this.readModel === undefined) {
      const decisions = pool
        ? snapshot.recentDecisions.filter((d) => d.poolAddress === pool)
        : snapshot.recentDecisions;
      return Response.json({ decisions: decisions.slice(0, limit) });
    }
    // Filter BEFORE slicing: a pool-filtered request must not be starved by
    // newer decisions from other pools. The read model fetches its bounded
    // recent window (<=200); the pool filter applies inside that window.
    const model = await this.resolveModel(snapshot, { decisionLimit: 100 });
    const decisions =
      pool !== null
        ? model.recentDecisions.filter((d) => d.poolAddress === pool)
        : model.recentDecisions;
    return Response.json({
      ok: true,
      instanceId: model.instanceId,
      paperTrading: model.paperTrading,
      decisions: decisions.slice(0, limit),
    });
  }

  private async proposalsResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.resolveModel(snapshot, { decisionLimit: 1 });
    return Response.json({
      ok: true,
      instanceId: model.instanceId,
      paperTrading: model.paperTrading,
      mode: model.proposals.mode,
      pending: model.proposals.pending,
      approved: model.proposals.approved,
      pendingSummary: model.proposals.pendingSummary,
      proposals: model.proposals.pendingSummary,
    });
  }

  private async diagnosticsResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.resolveModel(snapshot, { decisionLimit: 1 });
    return Response.json({
      ok: true,
      instanceId: model.instanceId,
      paperTrading: model.paperTrading,
      stale: model.stale,
      safetyPause: model.safetyPause,
      diagnostics: model.diagnostics,
      lastCycle: model.lastCycle,
    });
  }

  private async settlementsResponse(snapshot: PrismStateSnapshot): Promise<Response> {
    const model = await this.resolveModel(snapshot, { decisionLimit: 1 });
    return Response.json({
      ok: true,
      instanceId: model.instanceId,
      paperTrading: model.paperTrading,
      summary: model.settlements,
      settlements: model.autonomous.settlements,
    });
  }

  private staticEndpointResponse(url: URL, snapshot: PrismStateSnapshot): Response | null {
    if (url.pathname === "/config") return Response.json(sanitizeConfig(this.config));
    if (url.pathname === "/agent-policy") return Response.json(snapshot.agentPolicy);
    if (url.pathname === "/v1/openapi.json") return this.v1OpenApiResponse();
    if (url.pathname === "/v1/config") return this.v1ConfigResponse();
    return null;
  }

  private async legacyDynamicEndpointResponse(
    url: URL,
    snapshot: PrismStateSnapshot,
  ): Promise<Response | null> {
    if (url.pathname === "/status") return this.statusResponse(snapshot);
    if (url.pathname === "/positions") {
      return this.positionsResponse(snapshot, url.searchParams.get("pool"));
    }
    if (url.pathname === "/decisions") {
      return this.decisionsResponse(
        snapshot,
        url.searchParams.get("pool"),
        parseDecisionsLimit(url.searchParams.get("limit")),
      );
    }
    if (url.pathname === "/proposals") return this.proposalsResponse(snapshot);
    if (url.pathname === "/diagnostics") return this.diagnosticsResponse(snapshot);
    if (url.pathname === "/settlements") return this.settlementsResponse(snapshot);
    return null;
  }

  private async companionDynamicEndpointResponse(
    url: URL,
    snapshot: PrismStateSnapshot,
  ): Promise<Response | null> {
    if (url.pathname === "/v1/summary") {
      return this.v1SummaryResponse(snapshot, url.searchParams.get("include") === "pnl");
    }
    if (url.pathname === "/v1/positions") return this.v1PositionsResponse(snapshot);
    if (url.pathname === "/v1/scan/latest") return this.v1ScanLatestResponse(snapshot);
    if (url.pathname === "/v1/capabilities") return this.v1CapabilitiesResponse(snapshot);
    if (url.pathname === "/v1/decisions") return this.v1DecisionsResponse(snapshot, url);
    if (url.pathname === "/v1/proposals") return this.v1ProposalsResponse(snapshot, url);
    if (url.pathname === "/v1/settlements") return this.v1SettlementsResponse(snapshot, url);
    if (url.pathname === "/v1/bug-bundle") return this.v1BugBundleResponse(snapshot);
    return null;
  }

  private async dynamicEndpointResponse(
    url: URL,
    snapshot: PrismStateSnapshot,
  ): Promise<Response | null> {
    const legacy = await this.legacyDynamicEndpointResponse(url, snapshot);
    if (legacy !== null) return legacy;
    return this.companionDynamicEndpointResponse(url, snapshot);
  }

  private async readEndpointResponse(
    url: URL,
    snapshot: PrismStateSnapshot,
  ): Promise<Response | null> {
    try {
      const staticResponse = this.staticEndpointResponse(url, snapshot);
      if (staticResponse !== null) return staticResponse;
      return await this.dynamicEndpointResponse(url, snapshot);
    } catch (error) {
      return jsonErrorResponse(
        503,
        "read_model_unavailable",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  // oxlint-disable-next-line no-unused-private-class-members -- called via the Effect.gen({ self: this }) generator callback, which oxlint 1.98 does not associate with the class
  private routeFetch(request: Request, url: URL): Effect.Effect<Response, never> {
    const isHead = request.method === "HEAD";
    if (request.method !== "GET" && !isHead) {
      return Effect.succeed(jsonErrorResponse(405, "method_not_allowed", "Method not allowed"));
    }
    // The SSE stream is GET-only and snapshot-free: never open a stream for
    // HEAD or touch engine state before the method check above.
    if (url.pathname === HTTP_STATUS_STREAM_ENDPOINT) {
      if (isHead) {
        return Effect.succeed(jsonErrorResponse(405, "method_not_allowed", "Method not allowed"));
      }
      return Effect.succeed(this.eventStreamResponse(request));
    }
    // Snapshot loads lazily: 400/404/405 paths never touch engine state.
    return this.state.getSnapshot().pipe(
      Effect.flatMap((snapshot: PrismStateSnapshot) => {
        if (url.pathname === "/health") {
          return failOpenPromise(
            "http.health",
            () => this.healthResponse(snapshot),
            () => jsonErrorResponse(500, "internal_error", "Internal server error"),
          );
        }
        return failOpenPromise(
          "http.read-endpoint",
          async () => {
            const response = await this.readEndpointResponse(url, snapshot);
            return response ?? jsonErrorResponse(404, "not_found", "Not found");
          },
          () => jsonErrorResponse(500, "internal_error", "Internal server error"),
        );
      }),
    );
  }

  start(): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      if (this.server) return;
      const port = this.config.agentHttpPort;
      if (port === 0) return;

      this.server = Bun.serve({
        port,
        hostname: "127.0.0.1",
        // Bun.serve is the runtime boundary: the Effect route handler runs once here.
        fetch: (request, server) => {
          if (!isAllowedHostHeader(request.headers.get("host"))) {
            return jsonErrorResponse(
              403,
              "forbidden_host",
              "Host header must target 127.0.0.1 or localhost",
            );
          }
          if (!isAllowedOriginHeader(request.headers.get("origin"))) {
            return jsonErrorResponse(
              403,
              "forbidden_origin",
              "Origin must target 127.0.0.1 or localhost",
            );
          }
          const url = parseRequestUrl(request.url);
          if (url === null) {
            return jsonErrorResponse(400, "bad_request", "Bad request");
          }
          // Bun's default 10 s idleTimeout closes a quiet SSE stream before the
          // first 30 s keepalive frame. The stream is the only long-lived route.
          if (request.method === "GET" && url.pathname === HTTP_STATUS_STREAM_ENDPOINT) {
            server.timeout(request, 0);
          }
          const failInternal = (err: Error | string): Response => {
            logger.error("HTTP status server request failed", {
              error: err instanceof Error ? err.message : err,
            });
            return jsonErrorResponse(500, "internal_error", "Internal server error");
          };
          try {
            // Defects from state.getSnapshot() reject the promise; convert them
            // to HTTP 500 instead of leaving an unhandled rejection. HEAD keeps
            // the GET status/headers but never a body.
            return Effect.runPromise(this.routeFetch(request, url))
              .then((response) =>
                request.method === "HEAD" ? headOnlyResponse(response) : response,
              )
              .catch((reason: Error | string) => failInternal(reason));
          } catch (err) {
            return failInternal(err instanceof Error ? err : String(err));
          }
        },
      });

      logger.info("HTTP status server listening", { port });
      logger.warn(
        "Read-only loopback API: GET reads are unauthenticated on 127.0.0.1; proposals use prism propose/approve or prism mcp",
        { port },
      );
    });
  }

  stop(): Effect.Effect<void, Error> {
    return Effect.sync(() => {
      // Close SSE streams and release their bus subscriptions BEFORE stopping
      // the listener so no subscriber leaks past shutdown. Each teardown
      // deletes itself from the set; Set iteration tolerates that.
      for (const closeClient of this.sseClients) closeClient();
      this.sseClients.clear();
      if (this.server) {
        // closeActiveConnections avoids TIME_WAIT races when tests rebind ports.
        void this.server.stop(true);
        this.server = null;
        logger.info("HTTP status server stopped");
      }
    });
  }
}

export function HttpStatusServerLive(
  config: AppConfig,
): Layer.Layer<HttpStatusServerService, never, AgentStateService | DbService> {
  return Layer.effect(
    HttpStatusServerService,
    Effect.gen(function* () {
      const state = yield* AgentStateService;
      const db = yield* DbService;
      const dbPath =
        config.sqliteDbPath.trim() !== ""
          ? config.sqliteDbPath
          : (process.env.SQLITE_DB_PATH ?? getPrismDbPath());
      const readModel: ReadModelProvider = (options) =>
        readHarnessReadModel(readModelInput(config, db, dbPath, options));
      const server = new HttpStatusServer(config, state, { readModel, db });
      return {
        start: () =>
          server.start().pipe(
            Effect.catch((err) => {
              logger.error("HTTP status server failed", { error: String(err) });
              return Effect.void;
            }),
          ),
        stop: () =>
          server.stop().pipe(
            Effect.catch((err) => {
              logger.error("HTTP status server stop failed", { error: String(err) });
              return Effect.void;
            }),
          ),
      };
    }),
  );
}
