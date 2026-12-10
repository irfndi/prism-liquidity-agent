import { Effect, Layer } from "effect";
import crypto from "node:crypto";
import { createLogger } from "./logger.js";
import type { AgentStateApi } from "./services.js";
import { AgentStateService, HttpStatusServerService } from "./services.js";
import type { AppConfig } from "./config-service.js";
import type { PrismStateSnapshot } from "./state-service.js";
import type { AgentProposal } from "./types.js";
import type { JsonValue } from "./services.js";
import { parseHttpQueueProposal, isProposalStale, ProposalParseError } from "./proposal-schema.js";
import { getCurrentVersion } from "./version.js";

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
    agentiveMode: cfg.agentiveMode,
    agentRuntime: cfg.agentRuntime,
    agentHttpPort: cfg.agentHttpPort,
    agentMcpEnabled: cfg.agentMcpEnabled,
  };
}

type SkippedProposal = {
  readonly poolAddress: string;
  readonly proposalId: string;
  readonly reason: "approved_exists";
};

type UnscannableProposal = {
  readonly poolAddress: string;
  readonly proposalId: string;
};

/** Enqueue-outcome of one batch: an early failure Response, or the per-pool
 *  classification arrays the final response body needs. */
type EnqueueBatchOutcome =
  | {
      readonly done: true;
      readonly acceptedIds: string[];
      readonly replacedIds: string[];
      readonly skipped: SkippedProposal[];
      readonly unscannable: UnscannableProposal[];
    }
  | { readonly done: false; readonly response: Response };

/** Parse the Bun.serve request URL; null when malformed (caller returns 400). */
function parseRequestUrl(requestUrl: string): URL | null {
  try {
    return new URL(requestUrl);
  } catch {
    return null;
  }
}
/** Loopback read endpoints that require the Bearer credential; /health stays open. */
const READ_AUTH_PATHNAMES: readonly string[] = [
  "/status",
  "/positions",
  "/decisions",
  "/config",
  "/agent-policy",
];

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

function configResponse(cfg: AppConfig): Response {
  return Response.json(sanitizeConfig(cfg));
}

function policyResponse(snapshot: PrismStateSnapshot): Response {
  return Response.json(snapshot.agentPolicy);
}

/** 503 body when the queue fills mid-batch; keeps partial accepts visible. */
function queueFullResponse(
  acceptedIds: readonly string[],
  replacedIds: readonly string[],
  skipped: readonly SkippedProposal[],
  totalProposals: number,
  maxQueueSize: number,
): Response {
  const acceptedSuffix =
    acceptedIds.length > 0 ? ` after accepting ${acceptedIds.length} of ${totalProposals}` : "";
  return Response.json(
    {
      accepted: acceptedIds.length,
      proposalIds: acceptedIds,
      ...(replacedIds.length > 0 && { replacedIds }),
      ...(skipped.length > 0 && { skipped }),
      error: "queue_full",
      message: `Proposal queue full (max ${maxQueueSize})${acceptedSuffix}`,
    },
    { status: 503 },
  );
}

/** 500 body for an enqueue rejection reason the batch loop does not handle. */
function unhandledRejectionResponse(
  acceptedIds: readonly string[],
  replacedIds: readonly string[],
  skipped: readonly SkippedProposal[],
  reasonText: string,
): Response {
  return Response.json(
    {
      accepted: acceptedIds.length,
      proposalIds: acceptedIds,
      ...(replacedIds.length > 0 && { replacedIds }),
      ...(skipped.length > 0 && { skipped }),
      error: "enqueue_rejected",
      message: `Unhandled enqueue rejection: ${reasonText}`,
    },
    { status: 500 },
  );
}

/** Record an accepted/replaced enqueue into the batch accumulators. */
function recordEnqueueAccepted(
  status: "enqueued" | "replaced",
  newReplacedIds: readonly string[],
  acceptedIds: string[],
  replacedIds: string[],
  proposalId: string,
): void {
  if (status === "replaced") {
    replacedIds.push(...newReplacedIds);
  }
  acceptedIds.push(proposalId);
}

/** Unvalidated /approve JSON body at the HTTP boundary; narrowed by guards below. */
interface RawApproveBody {
  readonly proposalIds?: unknown;
}

/** True when the body carries a proposalIds array (narrowing guard). */
function hasProposalIdsArray(
  parsedBody: RawApproveBody | null,
): parsedBody is RawApproveBody & { readonly proposalIds: readonly unknown[] } {
  if (parsedBody === null) {
    return false;
  }
  if (Object.prototype.toString.call(parsedBody) !== "[object Object]") {
    return false;
  }
  return Array.isArray(parsedBody.proposalIds);
}

/** True when any id in a proposalIds array is not a string. */
function hasNonStringProposalId(proposalIds: readonly unknown[]): boolean {
  return proposalIds.some((id) => Object.prototype.toString.call(id) !== "[object String]");
}

/** Shared JSON error envelope for the pull API (AX P0-3): every non-2xx
 *  route response has the same machine-readable shape. */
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

  private isAuthorized(request: Request, expectedToken: string): boolean {
    if (expectedToken.length === 0) return false;
    const authHeader = request.headers.get("Authorization") ?? "";
    const providedToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : "";
    const expectedBuf = Buffer.from(expectedToken);
    const actualBuf = Buffer.from(providedToken);
    return (
      actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf)
    );
  }

  /** Parse and validate every batch item. Fails with ProposalParseError on the
   *  first invalid item (the caller's catchTag turns that into a 400 with the
   *  same "Invalid proposal body" body the inline check produced). */
  private parseBatchProposals(
    items: readonly unknown[],
  ): Effect.Effect<AgentProposal[], ProposalParseError> {
    return Effect.gen({ self: this }, function* () {
      const proposals: AgentProposal[] = [];
      for (const [index, item] of items.entries()) {
        if (item === null || Object.prototype.toString.call(item) !== "[object Object]") {
          return yield* Effect.fail(new ProposalParseError({ message: "Invalid proposal body" }));
        }
        const raw = JSON.stringify(item);
        const proposal = yield* parseHttpQueueProposal(
          raw,
          crypto.randomUUID(),
          "http-queue",
          this.config.agentProposalStaleMs,
        ).pipe(
          Effect.mapError(
            (err) =>
              new ProposalParseError({
                message: `Invalid proposal at index ${index}: ${err.message}`,
              }),
          ),
        );
        proposals.push(proposal);
      }
      return proposals;
    });
  }

  /** Last-wins per pool within a single batch so we never advertise IDs that
   *  were immediately superseded by a later item in the same request. */
  private dedupeLastPerPool(proposals: readonly AgentProposal[]): AgentProposal[] {
    const lastIndexByPool = new Map<string, number>();
    for (let i = 0; i < proposals.length; i++) {
      const pool = proposals[i]?.poolAddress;
      if (pool !== undefined) lastIndexByPool.set(pool, i);
    }
    return proposals.filter((p, i) => lastIndexByPool.get(p.poolAddress) === i);
  }

  /** Enqueue every scannable proposal, classifying per-item outcomes. A global
   *  `queue_full` (or an unhandled rejection reason) fails the whole batch
   *  with the partial-state Response; otherwise the classification arrays are
   *  returned for the final response. */
  private enqueueBatch(
    proposals: readonly AgentProposal[],
    scannableSet: ReadonlySet<string>,
  ): Effect.Effect<EnqueueBatchOutcome> {
    return Effect.gen({ self: this }, function* () {
      const acceptedIds: string[] = [];
      const replacedIds: string[] = [];
      const skipped: SkippedProposal[] = [];
      const unscannable: UnscannableProposal[] = [];
      for (const proposal of proposals) {
        if (!scannableSet.has(proposal.poolAddress)) {
          unscannable.push({ poolAddress: proposal.poolAddress, proposalId: proposal.proposalId });
          continue;
        }
        const result = yield* this.state.enqueueProposal(proposal);
        if (result.status === "rejected") {
          // Exhaustive on EnqueueProposalResult["reason"] so new reasons fail
          // closed (and TypeScript errors) instead of being silently dropped.
          switch (result.reason) {
            case "queue_full":
              // Global — fail closed for the rest of the batch.
              return {
                done: false,
                response: queueFullResponse(
                  acceptedIds,
                  replacedIds,
                  skipped,
                  proposals.length,
                  this.config.agentProposalMaxQueueSize,
                ),
              };
            case "approved_exists":
              // Pool-specific: skip this item and continue so healthy pools
              // in the same batch still enqueue.
              skipped.push({
                poolAddress: proposal.poolAddress,
                proposalId: proposal.proposalId,
                reason: "approved_exists",
              });
              continue;
            default: {
              const unexpected: never = result.reason;
              return {
                done: false,
                response: unhandledRejectionResponse(
                  acceptedIds,
                  replacedIds,
                  skipped,
                  String(unexpected),
                ),
              };
            }
          }
        }
        if (result.status === "replaced") {
          recordEnqueueAccepted(
            result.status,
            result.replacedIds,
            acceptedIds,
            replacedIds,
            proposal.proposalId,
          );
        } else if (result.status === "enqueued") {
          recordEnqueueAccepted(result.status, [], acceptedIds, replacedIds, proposal.proposalId);
        }
      }
      return { done: true, acceptedIds, replacedIds, skipped, unscannable };
    });
  }

  /** Final /propose response after a fully-processed batch. The two error
   *  shapes fire only when NOTHING was accepted — a healthy partial batch
   *  always ends in the 202 with its per-item classifications. */
  private enqueueResultResponse(outcome: {
    readonly acceptedIds: string[];
    readonly replacedIds: string[];
    readonly skipped: SkippedProposal[];
    readonly unscannable: UnscannableProposal[];
  }): Response {
    const { acceptedIds, replacedIds, skipped, unscannable } = outcome;
    if (acceptedIds.length === 0 && skipped.length === 0 && unscannable.length > 0) {
      return Response.json(
        {
          accepted: 0,
          proposalIds: [],
          unscannable,
          error: "unscannable_pool",
          message:
            "Proposals target pool(s) not in the watchlist or held positions; add them to WATCHLIST_POOLS or hold a position in the pool",
        },
        { status: 400 },
      );
    }
    if (acceptedIds.length === 0 && skipped.length > 0) {
      return Response.json(
        {
          accepted: 0,
          proposalIds: [],
          skipped,
          ...(unscannable.length > 0 && { unscannable }),
          error: "approved_exists",
          poolAddresses: skipped.map((s) => s.poolAddress),
          message:
            "An approved proposal already exists for the requested pool(s); wait for it to execute or expire before re-proposing",
        },
        { status: 409 },
      );
    }
    return Response.json(
      {
        accepted: acceptedIds.length,
        proposalIds: acceptedIds,
        ...(replacedIds.length > 0 && { replacedIds }),
        ...(skipped.length > 0 && { skipped }),
        ...(unscannable.length > 0 && { unscannable }),
      },
      { status: 202 },
    );
  }

  private async handlePropose(request: Request): Promise<Response> {
    const expectedToken = this.config.agentProposalToken;
    if (!this.isAuthorized(request, expectedToken)) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (!this.config.agentiveMode || this.config.agentProposalMode === "veto") {
      return new Response("Agent proposals are not consumed in the current mode", {
        status: 409,
      });
    }

    // Supervised mode can only consume human-approved proposals. Without an
    // approval token nothing can ever leave pending, so reject enqueue early
    // rather than accepting IDs that will only expire.
    if (
      this.config.agentProposalMode === "supervised" &&
      this.config.agentApprovalToken.length === 0
    ) {
      return Response.json(
        {
          error: "approval_token_required",
          message:
            "AGENT_PROPOSAL_MODE=supervised requires AGENT_APPROVAL_TOKEN so proposals can be approved",
        },
        { status: 409 },
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = await request.json();
    } catch (e) {
      if (e instanceof SyntaxError) {
        return new Response("Invalid JSON body", { status: 400 });
      }
      throw e;
    }

    const items = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    const maxBatchSize = this.config.agentProposalMaxBatchSize;
    if (items.length > maxBatchSize) {
      return new Response(`Batch size ${items.length} exceeds limit ${maxBatchSize}`, {
        status: 413,
      });
    }

    const effect = Effect.gen({ self: this }, function* () {
      const proposals = yield* this.parseBatchProposals(items);
      const deduped = this.dedupeLastPerPool(proposals);

      const snapshot = yield* this.state.getSnapshot();
      const scannableSet = new Set([
        ...this.config.watchlistPools,
        ...snapshot.positions.map((p) => p.poolAddress),
      ]);
      const batch = yield* this.enqueueBatch(deduped, scannableSet);
      if (!batch.done) {
        return batch.response;
      }
      return this.enqueueResultResponse(batch);
    }).pipe(
      Effect.catchTag("ProposalParseError", (err) =>
        Effect.succeed(new Response(err.message, { status: 400 })),
      ),
    );

    return await Effect.runPromise(effect);
  }

  private async handleApprove(request: Request): Promise<Response> {
    // Fail-closed: approve requires an explicit approval token. Do not fall
    // back to the proposal enqueue credential — that would collapse the
    // supervised human boundary if a single token leaks.
    const expectedToken = this.config.agentApprovalToken;
    if (!this.isAuthorized(request, expectedToken)) {
      return new Response("Unauthorized", { status: 401 });
    }

    let parsedBody: RawApproveBody | null;
    try {
      parsedBody = await request.json();
    } catch (e) {
      if (e instanceof SyntaxError) {
        return new Response("Invalid JSON body", { status: 400 });
      }
      throw e;
    }

    if (!hasProposalIdsArray(parsedBody)) {
      return new Response("Missing proposalIds array", { status: 400 });
    }

    const proposalIds = parsedBody.proposalIds;
    if (hasNonStringProposalId(proposalIds)) {
      return new Response("proposalIds must be an array of strings", { status: 400 });
    }

    const maxBatchSize = this.config.agentProposalMaxBatchSize;
    if (proposalIds.length > maxBatchSize) {
      return new Response(`Batch size ${proposalIds.length} exceeds limit ${maxBatchSize}`, {
        status: 413,
      });
    }

    const snapshot = await Effect.runPromise(this.state.getSnapshot());
    const pendingIds = new Set(snapshot.pendingProposals.map((p) => p.proposalId));
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const ids = proposalIds as string[];
    const missing = ids.filter((id) => !pendingIds.has(id));
    if (missing.length > 0) {
      return Response.json({ error: "Proposal IDs not found", missing }, { status: 404 });
    }

    const scopeError = this.approveScopeError(snapshot, ids, Date.now());
    if (scopeError) return scopeError;

    for (const proposalId of ids) {
      await Effect.runPromise(this.state.approveProposal(proposalId));
    }

    return Response.json({ approved: ids.length }, { status: 200 });
  }

  /**
   * Refuses an approval whose evidence no longer holds.
   *
   * Approval authorises ONE decision at ONE point in time, so it must not
   * outlive that context: a proposal past its own TTL or
   * AGENT_PROPOSAL_STALE_MS can no longer be executed meaningfully, and
   * approving it would let an operator bless evidence they never saw.
   *
   * Deliberately NOT pool-scoped: the enqueue side already restricts proposals
   * to the watchlist + held pools, and market-scan pools rotate out of the
   * active set every refresh — re-checking membership here would reject a
   * legitimate approval for a pool that merely stopped qualifying between
   * propose and approve.
   */
  private approveScopeError(
    snapshot: PrismStateSnapshot,
    ids: readonly string[],
    now: number,
  ): Response | null {
    const byId = new Map(snapshot.pendingProposals.map((p) => [p.proposalId, p]));
    const stale = ids.filter((id) => {
      const proposal = byId.get(id);
      return (
        proposal === undefined || isProposalStale(proposal, this.config.agentProposalStaleMs, now)
      );
    });
    if (stale.length > 0) {
      return Response.json({ error: "Proposals are stale", stale }, { status: 409 });
    }
    return null;
  }

  /** Loopback read endpoints (GET-style JSON views). Returns null when the
   *  pathname is not a read endpoint. */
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
      return configResponse(this.config);
    }

    if (url.pathname === "/agent-policy") {
      return policyResponse(snapshot);
    }

    return null;
  }

  /** Route one Bun.serve fetch after the URL parsed and the snapshot loaded. */
  private async routeFetch(
    request: Request,
    url: URL,
    snapshot: PrismStateSnapshot,
  ): Promise<Response> {
    if (url.pathname === "/health") {
      return buildHealthResponse(snapshot);
    }

    // Read endpoints expose portfolio/positions/decisions on loopback;
    // require the same Bearer credential as /propose when a token is
    // configured. With NO token configured, loopback GET reads are allowed
    // (the server binds 127.0.0.1 only — AX P0-3: enabling the port must
    // yield a working read API, not a blanket 401). Writes (/propose,
    // /approve) always require their tokens. Only /health stays open too.
    if (READ_AUTH_PATHNAMES.includes(url.pathname)) {
      const tokenlessLoopbackRead =
        request.method === "GET" && this.config.agentProposalToken.length === 0;
      if (!tokenlessLoopbackRead && !this.isAuthorized(request, this.config.agentProposalToken)) {
        return jsonErrorResponse(401, "unauthorized", "Unauthorized");
      }
    }

    const readResponse = this.readEndpointResponse(url, snapshot);
    if (readResponse !== null) {
      return readResponse;
    }
    const postResponse = await this.postEndpointResponse(request, url);
    if (postResponse !== null) {
      return postResponse;
    }
    return jsonErrorResponse(404, "not_found", "Not found");
  }

  private async postEndpointResponse(request: Request, url: URL): Promise<Response | null> {
    if (url.pathname === "/propose") {
      return this.handlePropose(request);
    }
    if (url.pathname === "/approve") {
      return this.handleApprove(request);
    }
    return null;
  }

  start(): Effect.Effect<void, Error> {
    return Effect.gen({ self: this }, function* () {
      if (this.server) return;
      const port = this.config.agentHttpPort;
      if (port === 0) return;

      this.server = Bun.serve({
        port,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = parseRequestUrl(request.url);
          if (url === null) {
            return jsonErrorResponse(400, "bad_request", "Bad request");
          }
          const snapshot = await Effect.runPromise(this.state.getSnapshot());
          return this.routeFetch(request, url, snapshot);
        },
      });

      logger.info("HTTP status server listening", { port });
      if (this.config.agentProposalToken.length === 0) {
        logger.warn(
          "AGENT_PROPOSAL_TOKEN unset — loopback GET reads are unauthenticated (writes still require tokens)",
          { port },
        );
      }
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
