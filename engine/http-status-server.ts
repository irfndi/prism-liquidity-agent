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
import { getPrismDbPath } from "./paths.js";
import { computeCapitalEfficiency } from "./capital-efficiency.js";
import { capitalDeploymentPlanFromConfig } from "./capital-deployment.js";

/**
 * Read-only loopback status API (GET /health, /status, /positions,
 * /decisions, /proposals, /diagnostics, /settlements, /config, /agent-policy).
 * Writes moved to the DB-backed proposal queue: `prism propose|approve` (CLI)
 * and `prism mcp` — this server never mutates. Binds 127.0.0.1 only; reads
 * rely on loopback trust.
 */
const logger = createLogger("HttpStatusServer");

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
  decisionLimit?: number,
): Parameters<typeof readHarnessReadModel>[0] {
  const base = { db, config, dbPath };
  return decisionLimit !== undefined ? { ...base, decisionLimit } : base;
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

  constructor(
    private readonly config: AppConfig,
    private readonly state: AgentStateApi,
    deps: HttpStatusServerDeps = {},
  ) {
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
        readHarnessReadModel(readModelInput(this.config, db, dbPath, options?.decisionLimit));
      return;
    }
    this.readModel = undefined;
  }

  private readModelEffect(options?: {
    readonly decisionLimit?: number;
  }): Effect.Effect<HarnessReadModel, Error> | null {
    if (this.readModel === undefined) return null;
    return this.readModel(options);
  }

  /** Snapshot-derived fallback for unit constructions without a DB provider. */
  private fallbackModel(snapshot: PrismStateSnapshot): HarnessReadModel {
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
      capitalEfficiency: (() => {
        const base = computeCapitalEfficiency({
          positions: [],
          totalEquityUsd: totalValueUsd,
          walletBalanceUsd,
          walletKnown: true,
          slotsMax: this.config.maxOpenPositions,
        });
        return {
          ...base,
          deploymentPlan: capitalDeploymentPlanFromConfig(this.config, {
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
    if (provider === null) return this.fallbackModel(snapshot);
    return Effect.runPromise(provider);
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
    // recent window (<=100); the pool filter applies inside that window.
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
    return null;
  }

  private async dynamicEndpointResponse(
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
    if (request.method !== "GET") {
      return Effect.succeed(jsonErrorResponse(405, "method_not_allowed", "Method not allowed"));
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
        fetch: (request) => {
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
          const failInternal = (err: Error | string): Response => {
            logger.error("HTTP status server request failed", {
              error: err instanceof Error ? err.message : err,
            });
            return jsonErrorResponse(500, "internal_error", "Internal server error");
          };
          try {
            // Defects from state.getSnapshot() reject the promise; convert them
            // to HTTP 500 instead of leaving an unhandled rejection.
            return Effect.runPromise(this.routeFetch(request, url)).catch(
              (reason: Error | string) => failInternal(reason),
            );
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
        readHarnessReadModel(readModelInput(config, db, dbPath, options?.decisionLimit));
      const server = new HttpStatusServer(config, state, { readModel });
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
