import { Effect, Layer } from "effect";
import { createLogger } from "./logger.js";
import type { AgentStateApi } from "./services.js";
import { AgentStateService, HttpStatusServerService, type JsonValue } from "./services.js";
import type { AppConfig } from "./config-service.js";
import type { PrismStateSnapshot } from "./state-service.js";
import { getCurrentVersion } from "./version.js";

/**
 * Read-only loopback status API (GET /health, /status, /positions,
 * /decisions, /config, /agent-policy). Writes moved to the DB-backed
 * proposal queue: `prism propose|approve` (CLI) and `prism mcp` — this
 * server never mutates. Binds 127.0.0.1 only; reads rely on loopback trust.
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

/** Open liveness probe body. */
function buildHealthResponse(snapshot: PrismStateSnapshot): Response {
  return Response.json({
    ok: true,
    uptimeMs: Date.now() - snapshot.programStartTime,
    version: getCurrentVersion(),
  });
}

/** Parse the /decisions limit query param, clamped to [0, 100]. */
function parseDecisionsLimit(rawLimit: string | null): number {
  const parsed = parseInt(rawLimit ?? "10", 10);
  const sane = Number.isFinite(parsed) && parsed >= 0 ? parsed : 10;
  return Math.min(Math.max(0, sane), 100);
}

function statusResponse(snapshot: PrismStateSnapshot): Response {
  return Response.json({
    uptimeMs: Date.now() - snapshot.programStartTime,
    scanCount: snapshot.scanCount,
    lastCycleAt: snapshot.lastCycleAt,
    portfolio: snapshot.portfolio,
  });
}

function positionsResponse(snapshot: PrismStateSnapshot, pool: string | null): Response {
  const positions = pool
    ? snapshot.positions.filter((p) => p.poolAddress === pool)
    : snapshot.positions;
  return Response.json({ positions });
}

function decisionsResponse(
  snapshot: PrismStateSnapshot,
  pool: string | null,
  limit: number,
): Response {
  const decisions = pool
    ? snapshot.recentDecisions.filter((d) => d.poolAddress === pool)
    : snapshot.recentDecisions;
  return Response.json({ decisions: decisions.slice(0, limit) });
}

/** Shared JSON error envelope: every non-2xx route response has the same shape. */
function jsonErrorResponse(status: number, error: string, message: string): Response {
  return new Response(JSON.stringify({ error, message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export class HttpStatusServer {
  private server: ReturnType<typeof Bun.serve> | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly state: AgentStateApi,
  ) {}

  private readEndpointResponse(url: URL, snapshot: PrismStateSnapshot): Response | null {
    if (url.pathname === "/status") {
      return statusResponse(snapshot);
    }
    if (url.pathname === "/positions") {
      return positionsResponse(snapshot, url.searchParams.get("pool"));
    }
    if (url.pathname === "/decisions") {
      return decisionsResponse(
        snapshot,
        url.searchParams.get("pool"),
        parseDecisionsLimit(url.searchParams.get("limit")),
      );
    }
    if (url.pathname === "/config") {
      return Response.json(sanitizeConfig(this.config));
    }
    if (url.pathname === "/agent-policy") {
      return Response.json(snapshot.agentPolicy);
    }
    return null;
  }

  private routeFetch(request: Request, url: URL): Effect.Effect<Response, never> {
    if (request.method !== "GET") {
      return Effect.succeed(jsonErrorResponse(405, "method_not_allowed", "Method not allowed"));
    }
    // Snapshot loads lazily: 400/404/405 paths never touch engine state.
    return this.state.getSnapshot().pipe(
      Effect.map((snapshot: PrismStateSnapshot) => {
        if (url.pathname === "/health") {
          return buildHealthResponse(snapshot);
        }
        const readResponse = this.readEndpointResponse(url, snapshot);
        if (readResponse !== null) {
          return readResponse;
        }
        return jsonErrorResponse(404, "not_found", "Not found");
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
): Layer.Layer<HttpStatusServerService, never, AgentStateService> {
  return Layer.effect(
    HttpStatusServerService,
    Effect.gen(function* () {
      const state = yield* AgentStateService;
      const server = new HttpStatusServer(config, state);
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
