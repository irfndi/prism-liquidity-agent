import { Command } from "commander";
import * as Effect from "effect/Effect";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "crypto";
import { basename } from "node:path";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { DbService, type AuditApi, type DbApi, type JsonValue } from "../engine/services.js";
import { AuditService } from "../engine/services.js";
import { parseQueuedProposal, ProposalParseError } from "../engine/proposal-schema.js";
import { redactSecrets } from "../engine/logger.js";
import { getCurrentVersion } from "../engine/version.js";
import type { AgentProposal } from "../engine/types.js";
import {
  computeHarnessInstanceId,
  filterHarnessDecisions,
  projectHarnessDecision,
  readHarnessReadModel,
  type HarnessReadModel,
} from "../engine/harness-read-model.js";
import { buildReportAnalytics } from "../engine/report-analytics.js";
import { readEpochRegressionDetail } from "../engine/epoch-regression.js";
import {
  buildEpochRegressionIssuePayload,
  fileEpochRegressionIssue,
} from "../engine/epoch-regression-report.js";
import {
  GITHUB_FEEDBACK_CATEGORIES,
  buildGithubFeedbackReport,
  collectFeedbackDiagnostics,
  isGithubFeedbackCategory,
  type GithubFeedbackCategory,
} from "../engine/github-feedback.js";
import { readPaperDriftReport } from "../engine/paper-drift.js";
import { buildCliAuditLayer, resolveCliConfigDir, resolveCliDbPath } from "./runtime.js";

/**
 * `prism mcp` — MCP stdio subprocess server (official SDK), DB-backed.
 *
 * Spawned by the harness (opencode/pi/Claude Code/T3 Code/Hermes/Muse…),
 * never by the daemon: reads work with the daemon stopped, writes land in the
 * proposals table the daemon polls next cycle. Stdout carries ONLY JSON-RPC
 * frames. No approve tool: approval is the human boundary (`prism approve`
 * CLI). Read-only tools never mutate SQLite (expired proposal rows are
 * filtered SQL-side, not pruned). The wallet key is never needed here —
 * proposals cannot sign or execute.
 */

interface McpContext {
  readonly db: DbApi;
  readonly audit: AuditApi;
  readonly config: AppConfig;
  readonly dbPath: string;
  readonly instanceId: string;
}

/** JSON round-trip for DB/audit rows crossing into MCP structured content. */
function jsonOf<T>(value: T): JsonValue {
  // SAFETY: values passed here are plain DB/audit row objects (no bigint/function/cycles); the round-trip yields a JsonValue graph by construction.
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function jsonRecordOf<T>(value: T): { readonly [key: string]: JsonValue } {
  // SAFETY: the callers pass plain read-model records whose JSON round-trip is an object graph.
  return JSON.parse(JSON.stringify(value ?? null)) as { readonly [key: string]: JsonValue };
}

function isJsonObjectValue(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

/** Redact credential substrings inside every JSON string leaf. */
function redactJsonLeaves(value: JsonValue): JsonValue {
  if (Object.prototype.toString.call(value) === "[object String]") {
    // SAFETY: the runtime tag check above establishes a JSON string value.
    return redactSecrets(value as string);
  }
  if (Array.isArray(value)) return value.map(redactJsonLeaves);
  if (isJsonObjectValue(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactJsonLeaves(entry)]),
    );
  }
  return value;
}

/**
 * JSON round-trip with credential redaction for diagnostic payloads assembled
 * from live inputs (universe rows, rejection examples, drift reasons). Leaves
 * are redacted individually so a credential URL in a string cannot corrupt the
 * serialized JSON document. The frozen response contracts only see the result.
 */
function redactedJsonOf<T>(value: T): JsonValue {
  // SAFETY: JSON.stringify emits a JSON document, so JSON.parse yields a JsonValue graph.
  const raw = JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
  return redactJsonLeaves(raw);
}

function buildProposeRaw(input: ProposeInput): string {
  return JSON.stringify({
    action: input.action,
    poolAddress: input.poolAddress,
    confidence: input.confidence,
    ...(input.positionSizeUsd !== undefined && { positionSizeUsd: input.positionSizeUsd }),
    ...(input.rebalanceParams !== undefined && { rebalanceParams: input.rebalanceParams }),
    ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
    ...(input.sourceAgent !== undefined && { sourceAgent: input.sourceAgent }),
  });
}

function jsonResult(
  payload: { readonly [key: string]: JsonValue },
  options: { readonly isError?: boolean } = {},
) {
  const result = {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
  return options.isError === true ? { ...result, isError: true as const } : result;
}

interface ErrorExtra {
  readonly [key: string]: JsonValue;
}

function structuredErrorResult(
  ctx: McpContext,
  code: string,
  error: string,
  remediation: string,
  extra: ErrorExtra = {},
) {
  const safeError = redactSecrets(error);
  return jsonResult(
    {
      ok: false,
      code,
      error: safeError,
      message: safeError,
      remediation,
      instanceId: ctx.instanceId,
      paperTrading: ctx.config.paperTrading,
      ...extra,
    },
    { isError: true },
  );
}

function remediationForCode(code: string): string {
  switch (code) {
    case "invalid_proposal":
      return "Fix the proposal fields (ENTER needs positionSizeUsd; REBALANCE needs rebalanceParams; poolAddress must be a Solana pubkey) and retry.";
    case "approved_exists":
      return "An approved proposal already exists for this pool; inspect prism_pending_proposals / `prism proposals --pool <pool>` and wait for it to execute or expire (an approved row cannot be rejected).";
    case "queue_full":
      return "Inspect pending proposals and reject stale rows, or raise AGENT_PROPOSAL_MAX_QUEUE_SIZE.";
    case "db_unreadable":
      return "Check SQLITE_DB_PATH / PRISM_DATA_DIR and run `prism doctor --json`.";
    case "scan_diag_failed":
      return "Check the daemon config and Data-API/RPC reachability with `prism doctor --json`, then retry; `prism scan-diag --json` in a shell surfaces the same error.";
    case "paper_drift_unreadable":
      return "Pass an existing Prism SQLite file (or a data directory containing prism.db) as paperDbPath, and optionally liveDbPath for another profile; both databases are opened SQLite-readonly.";
    default:
      return "Inspect `prism doctor --json` and the tool error message.";
  }
}

interface ScanDiagRequest {
  pages?: number;
  top?: number;
}

interface ProposeInput {
  readonly action: "ENTER" | "EXIT" | "REBALANCE" | "HOLD";
  readonly poolAddress: string;
  readonly confidence: number;
  readonly positionSizeUsd: number | undefined;
  readonly rebalanceParams:
    | { readonly lowerBinId: number; readonly upperBinId: number }
    | undefined;
  readonly reasoning: string | undefined;
  readonly proposalId: string | undefined;
  readonly sourceAgent: string | undefined;
}

interface PromiseRunner {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
}

type ProposeMcpOutcome =
  | { readonly kind: "ok"; readonly payload: { readonly [key: string]: JsonValue } }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly error: string;
      readonly extra: ErrorExtra;
    };

function okOutcome(payload: { readonly [key: string]: JsonValue }): ProposeMcpOutcome {
  return { kind: "ok", payload };
}

interface RejectedInput {
  readonly reason: string;
  readonly conflict?: JsonValue | undefined;
}

function rejectedOutcome(inserted: RejectedInput): ProposeMcpOutcome {
  const base = {
    kind: "error" as const,
    code: inserted.reason,
    error: `Proposal rejected: ${inserted.reason}`,
  };
  return inserted.conflict !== undefined
    ? { ...base, extra: { conflict: inserted.conflict } }
    : { ...base, extra: {} };
}

function insertedSuccessPayload(
  proposalId: string,
  proposal: AgentProposal,
  inserted: { readonly status: string; readonly replacedIds?: ReadonlyArray<string> },
  mode: AppConfig["agentProposalMode"],
) {
  const base = {
    ok: true,
    proposalId,
    sourceAgent: proposal.sourceAgent ?? null,
    status: inserted.status,
  };
  const withReplaced =
    inserted.status === "replaced" && inserted.replacedIds !== undefined
      ? { ...base, replacedIds: jsonOf(inserted.replacedIds) }
      : base;
  if (mode === "supervised") return withReplaced;
  return {
    ...withReplaced,
    notice: "AGENT_PROPOSAL_MODE is not supervised: proposal stored but will not be applied.",
  };
}

async function parseMcpProposal(
  raw: string,
  proposalId: string,
  input: ProposeInput,
  staleMs: number,
): Promise<
  | { readonly ok: true; readonly proposal: AgentProposal }
  | { readonly ok: false; readonly error: string }
> {
  try {
    const proposal = await Effect.runPromise(
      parseQueuedProposal(raw, proposalId, "mcp", staleMs, input.sourceAgent),
    );
    return { ok: true, proposal };
  } catch (err) {
    if (!(err instanceof ProposalParseError)) throw err;
    return { ok: false, error: err.message };
  }
}

async function proposeViaMcp(
  runtime: PromiseRunner,
  ctx: McpContext,
  input: ProposeInput,
): Promise<ProposeMcpOutcome> {
  const { db, config } = ctx;
  const proposalId = input.proposalId ?? randomUUID();
  const existing: AgentProposal | null = await runtime.runPromise(db.getProposal(proposalId));
  if (existing !== null) {
    const base = { ok: true, proposalId, status: existing.status, idempotent: true };
    return okOutcome(
      existing.sourceAgent !== undefined ? { ...base, sourceAgent: existing.sourceAgent } : base,
    );
  }
  const parsed = await parseMcpProposal(
    buildProposeRaw(input),
    proposalId,
    input,
    config.agentProposalStaleMs,
  );
  if (!parsed.ok) {
    return { kind: "error", code: "invalid_proposal", error: parsed.error, extra: {} };
  }
  const inserted = await runtime.runPromise(
    db.insertProposal(
      parsed.proposal,
      config.agentProposalMaxQueueSize,
      config.agentProposalStaleMs,
    ),
  );
  if (inserted.status === "exists") {
    return okOutcome({ ok: true, proposalId, status: "exists", idempotent: true });
  }
  if (inserted.status === "rejected") {
    const conflict = inserted.conflict !== undefined ? jsonOf(inserted.conflict) : undefined;
    return rejectedOutcome({ reason: inserted.reason, conflict });
  }
  return okOutcome(
    insertedSuccessPayload(proposalId, parsed.proposal, inserted, config.agentProposalMode),
  );
}

function readModel(
  runtime: PromiseRunner,
  ctx: McpContext,
  options: { readonly decisionLimit?: number } = {},
): Promise<HarnessReadModel> {
  return runtime.runPromise(
    readHarnessReadModel({
      db: ctx.db,
      config: ctx.config,
      dbPath: ctx.dbPath,
      configDir: resolveCliConfigDir(),
      decisionLimit: options.decisionLimit ?? 20,
    }),
  );
}

function mcpErrorMessage(err: Error | null): string {
  return err === null ? "unknown error" : err.message;
}

async function main(): Promise<void> {
  // Stdout carries ONLY JSON-RPC frames in stdio mode. Engine loggers emit
  // info/debug via console.log (stdout), which would corrupt the stream on
  // any log line (e.g. sqlite self-heal on an existing DB) — redirect
  // log/info to stderr for this process (warn/error already go to stderr).
  console.log = (...args: unknown[]) => {
    console.error(...args);
  };
  console.info = (...args: unknown[]) => {
    console.error(...args);
  };
  const dbPath = resolveCliDbPath();
  const layer = buildCliAuditLayer(dbPath);
  const runtime = ManagedRuntime.make(layer);
  const ctx: McpContext = await runtime.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const audit = yield* AuditService;
      const config = yield* ConfigService;
      return {
        db,
        audit,
        config,
        dbPath,
        instanceId: computeHarnessInstanceId({
          configDir: resolveCliConfigDir(),
          dbPath,
          agentInstanceId: config.agentInstanceId,
          paperTrading: config.paperTrading,
        }),
      };
    }),
  );
  const { db, audit, config } = ctx;

  const server = new McpServer({ name: "prism", version: getCurrentVersion() });

  server.registerTool(
    "prism_status",
    {
      title: "Prism status",
      description:
        "Unified DB-backed harness snapshot: instance profile, paper/live mode, safety pause, active + pending-close positions, real realized PnL from SQLite, queued proposals, settlements, last-cycle health, diagnostics.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      try {
        const model = await readModel(
          runtime,
          ctx,
          limit !== undefined ? { decisionLimit: limit } : {},
        );
        return jsonResult({
          ...jsonRecordOf(model),
          proposalMode: config.agentProposalMode,
          openPositions: model.positions.length,
          maxOpenPositions: config.maxOpenPositions,
          pendingProposals: model.proposals.pending,
          approvedProposals: model.proposals.approved,
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_positions",
    {
      title: "Prism positions",
      description:
        "Active + pending-close open positions from the unified DB read model (optionally filtered by pool address).",
      inputSchema: {
        pool: z.string().optional(),
        poolAddress: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ pool, poolAddress }) => {
      try {
        const model = await readModel(runtime, ctx);
        const filter = poolAddress ?? pool;
        const positions =
          filter !== undefined
            ? model.positions.filter((p) => p.poolAddress === filter)
            : model.positions;
        return jsonResult({
          ok: true,
          instanceId: model.instanceId,
          paperTrading: model.paperTrading,
          positionsReadFailed: model.positionsReadFailed,
          positions: jsonOf(positions),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_report",
    {
      title: "Prism profitability report",
      description:
        "Read-only profitability analytics from the local ledger: entry/exit markout cohorts (15m/1h/4h from stored snapshots), capital-time metrics (average deployed, capital-days, return per capital-day), strategy/config change timeline with per-epoch performance attribution (config changes × Prism versions), ASCII charts (PnL sparkline, daily heatmap, per-position range bars), and an optional Meteora Data API GROSS history block (provenance meteora-datapi-gross; never net realized PnL).",
      inputSchema: {
        wallet: z.string().optional(),
        includeHistory: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ wallet, includeHistory }) => {
      try {
        const report = await runtime.runPromise(
          buildReportAnalytics({
            db: ctx.db,
            dbPath: ctx.dbPath,
            walletAddress: wallet ?? null,
            agentInstanceId: ctx.config.agentInstanceId,
            includeMeteoraHistory: includeHistory === true,
          }),
        );
        return jsonResult({
          ok: true,
          instanceId: ctx.instanceId,
          paperTrading: ctx.config.paperTrading,
          report: jsonRecordOf(report),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_decisions",
    {
      title: "Prism recent decisions",
      description:
        "Compact recent audit decisions, filterable by action and poolAddress (max 100; default 20).",
      inputSchema: {
        pool: z.string().optional(),
        poolAddress: z.string().optional(),
        action: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ pool, poolAddress, action, limit }) => {
      try {
        const rows = await runtime.runPromise(audit.getRecentDecisions(100));
        const compact = rows.map((row) =>
          projectHarnessDecision({
            timestamp: row.timestamp,
            cycleId: row.cycleId,
            poolAddress: row.poolAddress,
            action: row.action,
            confidence: row.confidence,
            reasoning: row.reasoning,
            executed: row.executed,
            paperTrading: row.paperTrading,
            error: row.error ?? null,
            ruleIdsJson: row.ruleIds !== undefined ? JSON.stringify(row.ruleIds) : null,
            positionId: row.positionId ?? null,
          }),
        );
        const filtered = filterHarnessDecisions(compact, {
          action: action === undefined ? undefined : action.toUpperCase(),
          poolAddress: poolAddress ?? pool,
        }).slice(0, limit ?? 20);
        return jsonResult({
          ok: true,
          instanceId: ctx.instanceId,
          paperTrading: ctx.config.paperTrading,
          decisions: jsonOf(filtered),
          count: filtered.length,
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_policy",
    {
      title: "Prism proposal policy",
      description:
        "Current proposal mode and hard caps a proposal must satisfy (size cap, confidence floor, staleness window, queue bound).",
      annotations: { readOnlyHint: true },
    },
    async () =>
      jsonResult({
        ok: true,
        instanceId: ctx.instanceId,
        paperTrading: ctx.config.paperTrading,
        mode: config.agentProposalMode,
        hardCaps: {
          maxPositionSizePct: config.agentProposalMaxPositionSizePct,
          maxRebalanceRangeBins: config.maxRebalanceRangeBins,
          minProposalConfidence: config.agentProposalMinConfidence,
          proposalStaleMs: config.agentProposalStaleMs,
        },
        maxQueueSize: config.agentProposalMaxQueueSize,
        sourceAgent: "Pass sourceAgent on prism_propose for multi-harness attribution.",
      }),
  );

  server.registerTool(
    "prism_propose",
    {
      title: "Propose a Prism decision",
      description:
        "Enqueue a decision proposal (ENTER/EXIT/REBALANCE/HOLD) for one pool. INERT until a human runs `prism approve <id>` (supervised mode) and the engine re-validates it against hard floors + risk gates next cycle. Pool must be managed by Prism (watchlist, market-scan top-K, eligible candidate, or held). Supply proposalId for idempotent retries and sourceAgent (e.g. t3-code, opencode, claude-code, hermes, muse) for attribution. Autonomous mode stores but never applies proposals.",
      inputSchema: {
        action: z.enum(["ENTER", "EXIT", "REBALANCE", "HOLD"]),
        poolAddress: z.string().min(1),
        confidence: z.number().min(0).max(1),
        positionSizeUsd: z.number().nonnegative().optional(),
        rebalanceParams: z
          .object({
            lowerBinId: z.number().int(),
            upperBinId: z.number().int(),
          })
          .optional(),
        reasoning: z.string().optional(),
        proposalId: z.string().optional(),
        sourceAgent: z.string().min(1).max(64).optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const outcome = await proposeViaMcp(runtime, ctx, {
          action: input.action,
          poolAddress: input.poolAddress,
          confidence: input.confidence,
          positionSizeUsd: input.positionSizeUsd,
          rebalanceParams: input.rebalanceParams,
          reasoning: input.reasoning,
          proposalId: input.proposalId,
          sourceAgent: input.sourceAgent,
        });
        if (outcome.kind === "error") {
          return structuredErrorResult(
            ctx,
            outcome.code,
            outcome.error,
            remediationForCode(outcome.code),
            outcome.extra,
          );
        }
        return jsonResult({
          ...outcome.payload,
          instanceId: ctx.instanceId,
          paperTrading: ctx.config.paperTrading,
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "error",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("error"),
        );
      }
    },
  );

  server.registerTool(
    "prism_pending_proposals",
    {
      title: "Pending Prism proposals",
      description:
        "Queued active pending + approved proposals (optionally pool-filtered). Read-only: expired rows are filtered in SQL, never pruned by a read.",
      inputSchema: { pool: z.string().optional(), poolAddress: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ pool, poolAddress }) => {
      try {
        const filter = poolAddress ?? pool;
        const proposals = await runtime.runPromise(
          db.listProposals({
            statuses: ["pending", "approved"],
            activeOnly: { now: Date.now(), staleMs: config.agentProposalStaleMs },
            ...(filter !== undefined && { poolAddress: filter }),
          }),
        );
        return jsonResult({
          ok: true,
          instanceId: ctx.instanceId,
          paperTrading: ctx.config.paperTrading,
          proposals: jsonOf(proposals),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_diagnostics",
    {
      title: "Prism diagnostics",
      description:
        "Safety pause, diagnostics warnings, last-cycle health (budgetSkipped, rpc429s, rpcFailovers, rpcBudgetExhausted, rpcDegraded, stale), and instance metadata from the unified read model.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const model = await readModel(runtime, ctx);
        return jsonResult({
          ok: true,
          instanceId: model.instanceId,
          paperTrading: model.paperTrading,
          stale: model.stale,
          safetyPause: jsonOf(model.safetyPause),
          diagnostics: jsonOf(model.diagnostics),
          lastCycle: jsonOf(model.lastCycle),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_health",
    {
      title: "Prism health",
      description:
        "Read-only health probe: DB readability, heartbeat freshness (stale), engine running flag, version, and safety pause.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const model = await readModel(runtime, ctx, { decisionLimit: 1 });
        // Absence of a heartbeat is not health: `healthy` requires evidence of
        // a KNOWN, fresh cycle, and a failed safety-pause/settlement/position
        // read leaves state unknown. A failed position-ledger read also makes
        // the DB unreadable as a ledger (#628).
        const readFailed =
          model.positionsReadFailed || model.safetyPauseReadFailed || model.settlements.readFailed;
        const healthy =
          model.lastCycle.timestampMs !== null && !model.lastCycle.stale && !readFailed;
        return jsonResult({
          ok: healthy,
          healthy,
          dbReadable: !model.positionsReadFailed,
          readFailed,
          safetyPauseReadFailed: model.safetyPauseReadFailed,
          settlementsReadFailed: model.settlements.readFailed,
          positionsReadFailed: model.positionsReadFailed,
          version: getCurrentVersion(),
          instanceId: model.instanceId,
          paperTrading: model.paperTrading,
          running: model.running,
          stale: model.lastCycle.stale,
          lastCycle: jsonOf(model.lastCycle),
          safetyPause: jsonOf(model.safetyPause),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
          { healthy: false, dbReadable: false },
        );
      }
    },
  );

  server.registerTool(
    "prism_settlements",
    {
      title: "Prism settlements",
      description: "Settlement jobs + pending count/notional summary from the unified read model.",
      inputSchema: {
        status: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ status }) => {
      try {
        const model = await readModel(runtime, ctx);
        const settlements =
          status !== undefined
            ? model.autonomous.settlements.filter((s) => s.status === status)
            : model.autonomous.settlements;
        return jsonResult({
          ok: true,
          instanceId: model.instanceId,
          paperTrading: model.paperTrading,
          summary: jsonOf(model.settlements),
          settlements: jsonOf(settlements),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_managed_pools",
    {
      title: "Prism managed pools",
      description:
        "Managed pool addresses with their sources (watchlist, held positions, eligible candidates) plus lane flags.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const model = await readModel(runtime, ctx, { decisionLimit: 1 });
        return jsonResult({
          ok: true,
          instanceId: model.instanceId,
          paperTrading: model.paperTrading,
          pools: jsonOf(model.managedPools),
          laneFlags: {
            marketScanEnabled: config.marketScanEnabled === true,
            launchScanEnabled: config.launchScanEnabled === true,
            hotWindowEnabled: config.hotWindowEnabled === true,
            autonomousTokenMode: config.autonomousTokenMode,
          },
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_scan_diag",
    {
      title: "Prism scan diagnostics",
      description:
        "Read-only live market-scan diagnostics: fetch the Meteora universe with the production discovery pipeline, run the exact market admission gate, and return the rejection histogram (which filter closed the door), the top admitted pools with pool scores, and the diagnostic triage ordering. Bounded (pages 1-10, top 1-50); never mutates state, never approves, never executes.",
      inputSchema: {
        pages: z.number().int().min(1).max(10).optional(),
        top: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ pages, top }) => {
      try {
        // Lazy: the scan path pulls the live adapter graph, so `prism mcp`
        // stays DB-only at spawn for harnesses that never call this tool.
        const { runScanDiagReport } = await import("./scan-diag.js");
        const request: ScanDiagRequest = {};
        if (pages !== undefined) request.pages = pages;
        if (top !== undefined) request.top = top;
        const report = await runScanDiagReport(request);
        return jsonResult({
          ok: true,
          instanceId: ctx.instanceId,
          paperTrading: ctx.config.paperTrading,
          report: redactedJsonOf(report),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "scan_diag_failed",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("scan_diag_failed"),
        );
      }
    },
  );

  server.registerTool(
    "prism_paper_drift",
    {
      title: "Prism paper-vs-live drift",
      description:
        "Read-only paper-vs-live realism drift report: compares a PAPER profile SQLite database against the live ledger over a trailing window (default 7 days) and returns the bounded drift verdict, matched-pool deltas and the DLMM Pro paper low-TVL audit. Both databases are opened SQLite-readonly and nothing is written. Advisory only: it never changes config, execution or sizing.",
      inputSchema: {
        paperDbPath: z.string().min(1).max(4096),
        liveDbPath: z.string().min(1).max(4096).optional(),
        windowDays: z.number().int().min(1).max(365).optional(),
        top: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ paperDbPath, liveDbPath, windowDays, top }) => {
      const resolvedLiveDbPath = liveDbPath ?? ctx.dbPath;
      const resolvedWindowDays = windowDays ?? 7;
      try {
        const base = {
          paperDbPath,
          liveDbPath: resolvedLiveDbPath,
          windowDays: resolvedWindowDays,
        };
        const report = readPaperDriftReport(top === undefined ? base : { ...base, top });
        return jsonResult({
          ok: true,
          instanceId: ctx.instanceId,
          paperTrading: ctx.config.paperTrading,
          sources: {
            paper: basename(paperDbPath),
            live: basename(resolvedLiveDbPath),
          },
          windowDays: resolvedWindowDays,
          report: redactedJsonOf(report),
        });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "paper_drift_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("paper_drift_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_feedback",
    {
      title: "Draft Prism feedback report",
      description:
        "Build a strictly sanitized GitHub improvement/bug report draft from local diagnostics (secrets, wallet addresses, balances, and local paths redacted). Draft-only over MCP: returns sanitized markdown + a pre-filled GitHub issue URL and never submits or runs external commands. A human can submit a draft with `prism feedback --github`.",
      inputSchema: {
        category: z.enum(GITHUB_FEEDBACK_CATEGORIES),
        title: z.string().min(1),
        body: z.string().optional(),
        includeConfig: z.boolean().optional(),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ category, title, body, includeConfig }) => {
      try {
        return jsonResult(
          await runFeedbackTool(runtime, ctx, {
            category,
            title,
            body,
            includeConfig: includeConfig === true,
          }),
        );
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "feedback_error",
          mcpErrorMessage(err instanceof Error ? err : null),
          "Check category (bug|improvement|profitability|ux|ax) and local DB path.",
        );
      }
    },
  );

  server.registerTool(
    "prism_epoch_regression",
    {
      title: "Current epoch regression",
      description:
        "Read the current deploy/config epoch regression verdict plus the numbers, thresholds, identity and bounded close-evidence rows behind it (diagnostic only; never changes trading).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const detail = await runtime.runPromise(readEpochRegressionDetail(ctx.db));
        return jsonResult({ ok: true, ...jsonRecordOf(detail) });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "db_unreadable",
          mcpErrorMessage(err instanceof Error ? err : null),
          remediationForCode("db_unreadable"),
        );
      }
    },
  );

  server.registerTool(
    "prism_epoch_regression_file",
    {
      title: "File epoch regression to GitHub",
      description:
        "Build the maintainer-ready regression report and file it to GitHub as an issue (or add an evidence comment to the existing issue for the same epoch id). Idempotent per epoch, redacts credentials/URLs, never closes issues or opens PRs. Uses the operator's gh auth or GITHUB_TOKEN; fails with an actionable message when unauthenticated.",
      inputSchema: {
        dryRun: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ dryRun }) => {
      try {
        const detail = await runtime.runPromise(readEpochRegressionDetail(ctx.db));
        if (!detail.status.tripped) {
          return jsonResult(
            {
              ok: false,
              filed: false,
              mode: "failed",
              issueUrl: null,
              reason:
                "No epoch regression is currently tripped — nothing to file. Call prism_epoch_regression to inspect the current epoch.",
              remediation:
                "Wait for a tripped epoch (or inspect currentEpochRegression via prism_status), then retry.",
              payload: jsonOf(buildEpochRegressionIssuePayload(detail)),
            },
            { isError: true },
          );
        }
        const result = await fileEpochRegressionIssue(detail, { dryRun: dryRun === true });
        return jsonResult(jsonRecordOf(result), { isError: !result.ok });
      } catch (err) {
        return structuredErrorResult(
          ctx,
          "epoch_regression_file_failed",
          mcpErrorMessage(err instanceof Error ? err : null),
          "Check local DB readability and GitHub auth (`gh auth login` or GITHUB_TOKEN).",
        );
      }
    },
  );

  await server.connect(new StdioServerTransport());
  // Config is captured at spawn (ctx above): a long-lived server does not
  // observe config changes — restart the MCP server to pick them up. The
  // daemon owns its own boot config either way; proposal staleness is
  // enforced there against the daemon's values on apply.
  process.stdin.once("end", () => {
    void runtime.dispose().finally(() => process.exit(0));
  });
  process.stderr.write("prism mcp: stdio server ready\n");
}

interface FeedbackToolInput {
  readonly category: string;
  readonly title: string;
  readonly body: string | undefined;
  readonly includeConfig: boolean;
}

function resolveFeedbackCategory(category: string): GithubFeedbackCategory {
  if (!isGithubFeedbackCategory(category)) {
    throw new Error(`invalid feedback category: ${category}`);
  }
  return category;
}

function buildFeedbackToolPayload(
  model: HarnessReadModel,
  report: ReturnType<typeof buildGithubFeedbackReport>,
) {
  return {
    ok: true,
    instanceId: model.instanceId,
    paperTrading: model.paperTrading,
    category: report.category,
    title: report.title,
    body: report.body,
    markdown: report.markdown,
    url: report.url,
    prefilledUrl: report.prefilledUrl,
    submitted: false,
    mode: "draft",
    issueUrl: null,
    diagnostics: jsonOf(report.diagnostics),
  };
}

async function runFeedbackTool(runtime: PromiseRunner, ctx: McpContext, input: FeedbackToolInput) {
  const model = await readModel(runtime, ctx, { decisionLimit: 1 });
  const diagnostics = collectFeedbackDiagnostics({
    model,
    config: ctx.config,
    includeConfig: input.includeConfig,
  });
  const category = resolveFeedbackCategory(input.category);
  const report = buildGithubFeedbackReport({
    category,
    title: input.title,
    body: input.body,
    diagnostics,
  });
  return buildFeedbackToolPayload(model, report);
}

export const mcpCommand = new Command("mcp")
  .description("Run the Prism MCP server over stdio (spawned by your agent harness)")
  .action(async () => {
    try {
      await main();
    } catch (err) {
      process.stderr.write(
        `prism mcp failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    }
  });
