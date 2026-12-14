import { Command } from "commander";
import { Effect, Layer } from "effect";
import { randomUUID } from "crypto";
import { readFile } from "fs/promises";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import {
  DbService,
  type DbApi,
  type EnqueueProposalResult,
  type JsonValue,
} from "../engine/services.js";
import { getPrismDbPath } from "../engine/paths.js";
import {
  parseQueuedProposal,
  isProposalStale,
  ProposalParseError,
} from "../engine/proposal-schema.js";
import type { AgentProposal } from "../engine/types.js";

/**
 * External-harness proposal queue CLI (the LLM/harness write path):
 *   prism propose     — enqueue a decision proposal (JSON file or stdin)
 *   prism proposals   — list queued proposals
 *   prism approve     — human approval boundary (supervised mode)
 *   prism reject      — drop a queued proposal
 *
 * Proposals are inert rows in the DB queue: nothing executes until the
 * daemon's next cycle validates them (evaluateAgentProposal + hard floors +
 * risk.evaluate). In autonomous mode proposals are stored but never applied.
 * Stdout is always a JSON envelope; exit 0 = ok, 1 = failure with `code`.
 */

function buildProgram(): Layer.Layer<DbService | ConfigService, Error, never> {
  const dbLayer = DbLive(process.env.SQLITE_DB_PATH ?? getPrismDbPath());
  return Layer.merge(dbLayer, ConfigLive);
}

/** JSON round-trip for the parsed proposal crossing into the stdout envelope. */
function jsonOf<T>(value: T): JsonValue {
  // SAFETY: proposals are plain parsed-JSON graphs (no bigint/function/cycles) by construction in parseQueuedProposal.
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function printEnvelope(payload: { readonly [key: string]: JsonValue }): void {
  console.log(JSON.stringify(payload));
}

function failEnvelope(code: string, message: string): void {
  printEnvelope({ ok: false, code, message });
  process.exitCode = 1;
}

async function runWithDb<A, E>(
  eff: (db: DbApi, config: AppConfig) => Effect.Effect<A, E, DbService | ConfigService>,
): Promise<A> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const config = yield* ConfigService;
      return yield* eff(db, config);
    }).pipe(Effect.provide(buildProgram())),
  );
}

async function readProposalInput(file: string | undefined): Promise<string> {
  if (file !== undefined) return readFile(file, "utf8");
  if (process.stdin.isTTY) {
    throw new Error("propose needs JSON input: pass --file <path> or pipe JSON on stdin");
  }
  return Bun.stdin.text();
}

function printInsertedOutcome(
  proposal: AgentProposal,
  inserted: EnqueueProposalResult,
  mode: AppConfig["agentProposalMode"],
): void {
  if (inserted.status === "rejected") {
    failEnvelope(inserted.reason, `Proposal rejected: ${inserted.reason}`);
    return;
  }
  if (inserted.status === "exists") {
    printEnvelope({
      ok: true,
      proposalId: proposal.proposalId,
      status: "exists",
      idempotent: true,
    });
    return;
  }
  printEnvelope({
    ok: true,
    proposalId: proposal.proposalId,
    status: inserted.status,
    ...(inserted.status === "replaced" && { replacedIds: inserted.replacedIds }),
    ...(mode !== "supervised" && {
      notice:
        "AGENT_PROPOSAL_MODE is not supervised: proposal is stored but will not be applied. Set AGENT_PROPOSAL_MODE=supervised to enable approved-proposal execution.",
    }),
  });
}

export const proposeCommand = new Command("propose")
  .description("Enqueue a decision proposal for the engine (inert until approved + gated)")
  .option("--file <path>", "Read the proposal JSON from a file (default: stdin)")
  .option("--id <proposalId>", "Client-supplied proposal id (idempotent retry key)")
  .option("--dry-run", "Validate and report only; do not enqueue")
  .action(async (options: { file?: string; id?: string; dryRun?: boolean }) => {
    try {
      const raw = await readProposalInput(options.file);
      type ProposeOutcome =
        | { readonly kind: "invalid"; readonly message: string }
        | { readonly kind: "error"; readonly message: string }
        | { readonly kind: "existing"; readonly existing: AgentProposal }
        | { readonly kind: "dry"; readonly proposal: AgentProposal }
        | {
            readonly kind: "inserted";
            readonly proposal: AgentProposal;
            readonly inserted: EnqueueProposalResult;
            readonly mode: AppConfig["agentProposalMode"];
          };
      const program = Effect.gen(function* () {
        const db = yield* DbService;
        const config = yield* ConfigService;
        const proposalId = options.id ?? randomUUID();
        const existing = yield* db.getProposal(proposalId);
        if (existing !== null) return { kind: "existing", existing } as const;
        const proposal = yield* parseQueuedProposal(
          raw,
          proposalId,
          "cli",
          config.agentProposalStaleMs,
        );
        if (options.dryRun === true) return { kind: "dry", proposal } as const;
        const inserted = yield* db.insertProposal(
          proposal,
          config.agentProposalMaxQueueSize,
          config.agentProposalStaleMs,
        );
        return { kind: "inserted", proposal, inserted, mode: config.agentProposalMode } as const;
      }).pipe(Effect.provide(buildProgram()));
      // Resolve tagged errors as values so stdout stays one JSON envelope.
      const outcome: ProposeOutcome = await Effect.runPromise(
        program.pipe(
          Effect.match({
            onFailure: (err) =>
              err instanceof ProposalParseError
                ? { kind: "invalid" as const, message: err.message }
                : {
                    kind: "error" as const,
                    message: err instanceof Error ? err.message : String(err),
                  },
            onSuccess: (v) => v,
          }),
        ),
      );
      if (outcome.kind === "invalid") {
        failEnvelope("invalid_proposal", outcome.message);
        return;
      }
      if (outcome.kind === "error") {
        failEnvelope("error", outcome.message);
        return;
      }
      if (outcome.kind === "existing") {
        printEnvelope({
          ok: true,
          proposalId: outcome.existing.proposalId,
          status: outcome.existing.status,
          idempotent: true,
        });
        return;
      }
      if (outcome.kind === "dry") {
        printEnvelope({ ok: true, dryRun: true, proposal: jsonOf(outcome.proposal) });
        return;
      }
      printInsertedOutcome(outcome.proposal, outcome.inserted, outcome.mode);
    } catch (err) {
      failEnvelope("error", err instanceof Error ? err.message : String(err));
    }
  });

export const proposalsCommand = new Command("proposals")
  .description("List queued agent proposals (pending/approved/rejected)")
  .option("--json", "JSON output (default)")
  .option("--pool <address>", "Filter by pool address")
  .option("--status <status>", "Filter by status: pending|approved|rejected")
  .action(async (options: { json?: boolean; pool?: string; status?: string }) => {
    try {
      if (
        options.status !== undefined &&
        options.status !== "pending" &&
        options.status !== "approved" &&
        options.status !== "rejected"
      ) {
        failEnvelope(
          "invalid_status",
          `Unknown --status "${options.status}" (expected pending|approved|rejected)`,
        );
        return;
      }
      const proposals = await runWithDb((db, config) =>
        Effect.gen(function* () {
          yield* db.pruneProposals(Date.now(), config.agentProposalStaleMs);
          const statuses =
            options.status === "pending" ||
            options.status === "approved" ||
            options.status === "rejected"
              ? ([options.status] as const)
              : undefined;
          return yield* db.listProposals({
            ...(options.pool !== undefined && { poolAddress: options.pool }),
            ...(statuses !== undefined && { statuses }),
          });
        }),
      );
      printEnvelope({ ok: true, proposals: jsonOf(proposals) });
    } catch (err) {
      failEnvelope("error", err instanceof Error ? err.message : String(err));
    }
  });

function approveOrRejectCommand(name: "approve" | "reject", description: string): Command {
  return new Command(name)
    .description(description)
    .argument("<proposalIds...>", "Proposal id(s) to approve/reject")
    .option("--json", "JSON output (default)")
    .action(async (proposalIds: string[], _options: { json?: boolean }) => {
      try {
        const results: Array<{ proposalId: string; status: string; code?: string }> = [];
        await runWithDb((db, config) =>
          Effect.gen(function* () {
            for (const proposalId of proposalIds) {
              const proposal: AgentProposal | null = yield* db.getProposal(proposalId);
              if (proposal === null) {
                results.push({ proposalId, status: "missing", code: "not_found" });
                continue;
              }
              if (proposal.status !== "pending") {
                results.push({ proposalId, status: proposal.status, code: "not_pending" });
                continue;
              }
              if (
                name === "approve" &&
                isProposalStale(proposal, config.agentProposalStaleMs, Date.now())
              ) {
                results.push({ proposalId, status: "pending", code: "stale" });
                continue;
              }
              const next = name === "approve" ? "approved" : "rejected";
              const transitioned = yield* db.setProposalStatus(proposalId, next, ["pending"]);
              if (!transitioned) {
                results.push({ proposalId, status: proposal.status, code: "not_pending" });
                continue;
              }
              results.push({ proposalId, status: next });
            }
          }),
        );
        const failed = results.some((r) => r.code !== undefined);
        printEnvelope({ ok: !failed, results });
        if (failed) process.exitCode = 1;
      } catch (err) {
        failEnvelope("error", err instanceof Error ? err.message : String(err));
      }
    });
}

export const approveCommand = approveOrRejectCommand(
  "approve",
  "Approve queued proposal(s) for supervised execution on the next engine cycle",
);
export const rejectCommand = approveOrRejectCommand(
  "reject",
  "Reject queued proposal(s) so they never execute",
);
