import { Command } from "commander";
import { Effect, Layer, ManagedRuntime } from "effect";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { randomUUID } from "crypto";
import { AuditLive } from "../engine/audit-service.js";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  AuditService,
  DbService,
  type AuditApi,
  type DbApi,
  type JsonValue,
} from "../engine/services.js";
import { getPrismDbPath } from "../engine/paths.js";
import { parseQueuedProposal, ProposalParseError } from "../engine/proposal-schema.js";
import { getCurrentVersion } from "../engine/version.js";
import type { AgentProposal } from "../engine/types.js";

/**
 * `prism mcp` — MCP stdio subprocess server (official SDK), DB-backed.
 *
 * Spawned by the harness (opencode/pi/Claude Code…), never by the daemon:
 * reads work with the daemon stopped, writes land in the proposals table
 * the daemon polls next cycle. Stdout carries ONLY JSON-RPC frames.
 * No approve tool: approval is the human boundary (`prism approve` CLI).
 * The wallet key is never needed here — proposals cannot sign or execute.
 */

interface McpContext {
  readonly db: DbApi;
  readonly audit: AuditApi;
  readonly config: AppConfig;
}

/** JSON round-trip for DB/audit rows crossing into MCP structured content. */
function jsonOf<T>(value: T): JsonValue {
  // SAFETY: values passed here are plain DB/audit row objects (no bigint/function/cycles); the round-trip yields a JsonValue graph by construction.
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function buildProposeRaw(input: ProposeInput): string {
  return JSON.stringify({
    action: input.action,
    poolAddress: input.poolAddress,
    confidence: input.confidence,
    ...(input.positionSizeUsd !== undefined && { positionSizeUsd: input.positionSizeUsd }),
    ...(input.rebalanceParams !== undefined && { rebalanceParams: input.rebalanceParams }),
    ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
  });
}

function jsonResult(payload: { readonly [key: string]: JsonValue }) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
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
}

interface PromiseRunner {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
}

async function proposeViaMcp(
  runtime: PromiseRunner,
  ctx: McpContext,
  input: ProposeInput,
): Promise<{ readonly [key: string]: JsonValue }> {
  const { db, config } = ctx;
  const proposalId = input.proposalId ?? randomUUID();
  const existing: AgentProposal | null = await runtime.runPromise(db.getProposal(proposalId));
  if (existing !== null) {
    return { ok: true, proposalId, status: existing.status, idempotent: true };
  }
  const raw = buildProposeRaw(input);
  let proposal: AgentProposal;
  try {
    proposal = await Effect.runPromise(
      parseQueuedProposal(raw, proposalId, "mcp", config.agentProposalStaleMs),
    );
  } catch (err) {
    if (err instanceof ProposalParseError) {
      return { ok: false, code: "invalid_proposal", message: err.message };
    }
    throw err;
  }
  const inserted = await runtime.runPromise(
    db.insertProposal(proposal, config.agentProposalMaxQueueSize, config.agentProposalStaleMs),
  );
  if (inserted.status === "exists") {
    return { ok: true, proposalId, status: "exists", idempotent: true };
  }
  if (inserted.status === "rejected") {
    return { ok: false, code: inserted.reason, proposalId };
  }
  return {
    ok: true,
    proposalId,
    status: inserted.status,
    ...(inserted.status === "replaced" && { replacedIds: jsonOf(inserted.replacedIds) }),
    ...(config.agentProposalMode !== "supervised" && {
      notice: "AGENT_PROPOSAL_MODE is not supervised: proposal stored but will not be applied.",
    }),
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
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
  const dbLayer = DbLive(process.env.SQLITE_DB_PATH ?? getPrismDbPath());
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  const layer = Layer.mergeAll(dbLayer, auditLayer, ConfigLive);
  const runtime = ManagedRuntime.make(layer);
  const ctx: McpContext = await runtime.runPromise(
    Effect.gen(function* () {
      return {
        db: yield* DbService,
        audit: yield* AuditService,
        config: yield* ConfigService,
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
        "Portfolio/proposal snapshot from the local DB: paper mode, proposal mode, open position count, queued proposal counts.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const positions = await runtime.runPromise(db.getAllPositions());
        await runtime.runPromise(db.pruneProposals(Date.now(), config.agentProposalStaleMs));
        const queued = await runtime.runPromise(
          db.listProposals({ statuses: ["pending", "approved"] }),
        );
        return jsonResult({
          paperTrading: config.paperTrading,
          proposalMode: config.agentProposalMode,
          openPositions: positions.length,
          maxOpenPositions: config.maxOpenPositions,
          pendingProposals: queued.filter((p) => p.status === "pending").length,
          approvedProposals: queued.filter((p) => p.status === "approved").length,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "prism_positions",
    {
      title: "Prism positions",
      description: "Open positions from the local DB (optionally filtered by pool address).",
      inputSchema: { pool: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ pool }) => {
      try {
        const positions = await runtime.runPromise(db.getAllPositions());
        const filtered =
          pool !== undefined ? positions.filter((p) => p.poolAddress === pool) : positions;
        return jsonResult({
          positions: filtered.map((p) => ({
            positionId: p.positionId,
            poolAddress: p.poolAddress,
            pair: `${p.tokenXSymbol}/${p.tokenYSymbol}`,
            depositedUsd: p.depositedUsd,
            currentValueUsd: p.currentValueUsd,
            activeBinId: p.activeBinId,
            lowerBinId: p.lowerBinId,
            upperBinId: p.upperBinId,
            openedAt: p.timestamp,
          })),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "prism_decisions",
    {
      title: "Prism recent decisions",
      description: "Most recent engine decisions from the audit trail (optionally pool-filtered).",
      inputSchema: {
        pool: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ pool, limit }) => {
      try {
        // Filter BEFORE limiting: fetch the audit cap, filter by pool, then slice.
        const decisions = await runtime.runPromise(audit.getRecentDecisions(100));
        const filtered =
          pool !== undefined ? decisions.filter((d) => d.poolAddress === pool) : decisions;
        return jsonResult({ decisions: jsonOf(filtered.slice(0, limit ?? 20)) });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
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
        mode: config.agentProposalMode,
        hardCaps: {
          maxPositionSizePct: config.agentProposalMaxPositionSizePct,
          maxRebalanceRangeBins: config.maxRebalanceRangeBins,
          minProposalConfidence: config.agentProposalMinConfidence,
          proposalStaleMs: config.agentProposalStaleMs,
        },
        maxQueueSize: config.agentProposalMaxQueueSize,
      }),
  );

  server.registerTool(
    "prism_propose",
    {
      title: "Propose a Prism decision",
      description:
        "Enqueue a decision proposal (ENTER/EXIT/REBALANCE/HOLD) for one pool. INERT until a human runs `prism approve <id>` (supervised mode) and the engine re-validates it against hard floors + risk gates next cycle. Pool must be managed by Prism (watchlist, market-scan top-K, eligible candidate, or held). Supply proposalId for idempotent retries. Autonomous mode stores but never applies proposals.",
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
        return jsonResult(await proposeViaMcp(runtime, ctx, input));
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.registerTool(
    "prism_pending_proposals",
    {
      title: "Pending Prism proposals",
      description: "Queued pending + approved proposals (optionally pool-filtered).",
      inputSchema: { pool: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ pool }) => {
      try {
        await runtime.runPromise(db.pruneProposals(Date.now(), config.agentProposalStaleMs));
        const proposals = await runtime.runPromise(
          db.listProposals({
            statuses: ["pending", "approved"],
            ...(pool !== undefined && { poolAddress: pool }),
          }),
        );
        return jsonResult({ proposals: jsonOf(proposals) });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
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
