import { Command } from "commander";
import * as Effect from "effect/Effect";
import { randomUUID } from "crypto";
import { readFile } from "fs/promises";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { redactSecrets } from "../engine/logger.js";
import {
  DbService,
  type DbApi,
  type EnqueueProposalResult,
  type JsonValue,
} from "../engine/services.js";
import {
  buildCliDbConfigLayer,
  loadCliMetaSafe,
  resolveCliDbPath,
  type HarnessResponseMeta,
} from "./runtime.js";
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

/** JSON round-trip for the parsed proposal crossing into the stdout envelope. */
function jsonOf<T>(value: T): JsonValue {
  // SAFETY: proposals are plain parsed-JSON graphs (no bigint/function/cycles) by construction in parseQueuedProposal.
  return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function metaJson(meta: HarnessResponseMeta) {
  return { instanceId: meta.instanceId, paperTrading: meta.paperTrading };
}

function printEnvelope(payload: { readonly [key: string]: JsonValue }): void {
  console.log(JSON.stringify(payload));
}

function failEnvelope(
  meta: HarnessResponseMeta,
  code: string,
  message: string,
  remediation: string,
  extra: { readonly [key: string]: JsonValue } = {},
): void {
  const safeMessage = redactSecrets(message);
  printEnvelope({
    ok: false,
    ...metaJson(meta),
    code,
    error: safeMessage,
    message: safeMessage,
    remediation,
    ...extra,
  });
  process.exitCode = 1;
}

function remediationForCode(code: string): string {
  switch (code) {
    case "invalid_proposal":
      return "Fix the proposal JSON fields (action, poolAddress pubkey, confidence 0..1, ENTER positionSizeUsd, REBALANCE rebalanceParams) and retry.";
    case "stale":
      return "Re-propose with a fresh proposal and approve it before AGENT_PROPOSAL_STALE_MS elapses.";
    case "approved_exists":
      return "An approved proposal already exists for this pool: inspect `prism proposals --pool <pool>`; wait for it to execute or expire before re-proposing (an approved row cannot be rejected).";
    case "queue_full":
      return "Inspect `prism proposals` and reject/consume stale rows, or raise AGENT_PROPOSAL_MAX_QUEUE_SIZE.";
    case "not_found":
      return "Check the proposal id with `prism proposals`.";
    case "not_pending":
      return "Only pending proposals can be approved/rejected; inspect `prism proposals --status pending`.";
    case "superseded":
      return "The proposal was replaced under the same id after review; list pending proposals and reject the current row by its id.";
    case "usage":
      return "Check command usage with `prism <command> --help`.";
    default:
      return "Inspect `prism doctor --json` and the command error message.";
  }
}

async function runWithDb<A, E>(
  eff: (db: DbApi, config: AppConfig) => Effect.Effect<A, E, DbService | ConfigService>,
): Promise<A> {
  const dbPath = resolveCliDbPath();
  return Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* DbService;
      const config = yield* ConfigService;
      return yield* eff(db, config);
    }).pipe(Effect.provide(buildCliDbConfigLayer(dbPath))),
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
  meta: HarnessResponseMeta,
  proposal: AgentProposal,
  inserted: EnqueueProposalResult,
  mode: AppConfig["agentProposalMode"],
): void {
  if (inserted.status === "rejected") {
    failEnvelope(
      meta,
      inserted.reason,
      `Proposal rejected: ${inserted.reason}`,
      remediationForCode(inserted.reason),
      inserted.conflict !== undefined ? { conflict: jsonOf(inserted.conflict) } : {},
    );
    return;
  }
  if (inserted.status === "exists") {
    printEnvelope({
      ok: true,
      ...metaJson(meta),
      proposalId: proposal.proposalId,
      status: "exists",
      idempotent: true,
    });
    return;
  }
  const base = {
    ok: true,
    ...metaJson(meta),
    proposalId: proposal.proposalId,
    status: inserted.status,
  };
  const withAgent =
    proposal.sourceAgent !== undefined ? { ...base, sourceAgent: proposal.sourceAgent } : base;
  const withReplaced =
    inserted.status === "replaced"
      ? { ...withAgent, replacedIds: inserted.replacedIds }
      : withAgent;
  const notice =
    "AGENT_PROPOSAL_MODE is not supervised: proposal is stored but will not be applied. Set AGENT_PROPOSAL_MODE=supervised to enable approved-proposal execution.";
  printEnvelope(mode !== "supervised" ? { ...withReplaced, notice } : withReplaced);
}

export const proposeCommand = new Command("propose")
  .description("Enqueue a decision proposal for the engine (inert until approved + gated)")
  .option("--file <path>", "Read the proposal JSON from a file (default: stdin)")
  .option("--id <proposalId>", "Client-supplied proposal id (idempotent retry key)")
  .option(
    "--source-agent <agent>",
    "Harness attribution, e.g. t3-code|opencode|claude-code|hermes|muse",
  )
  .option("--dry-run", "Validate and report only; do not enqueue")
  .action(
    async (options: { file?: string; id?: string; dryRun?: boolean; sourceAgent?: string }) => {
      const meta = await loadCliMetaSafe();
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
            options.sourceAgent,
          );
          if (options.dryRun === true) return { kind: "dry", proposal } as const;
          const inserted = yield* db.insertProposal(
            proposal,
            config.agentProposalMaxQueueSize,
            config.agentProposalStaleMs,
          );
          return { kind: "inserted", proposal, inserted, mode: config.agentProposalMode } as const;
        }).pipe(Effect.provide(buildCliDbConfigLayer(resolveCliDbPath())));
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
          failEnvelope(
            meta,
            "invalid_proposal",
            outcome.message,
            remediationForCode("invalid_proposal"),
          );
          return;
        }
        if (outcome.kind === "error") {
          failEnvelope(meta, "error", outcome.message, remediationForCode("error"));
          return;
        }
        if (outcome.kind === "existing") {
          const base = {
            ok: true,
            ...metaJson(meta),
            proposalId: outcome.existing.proposalId,
            status: outcome.existing.status,
            idempotent: true,
          };
          printEnvelope(
            outcome.existing.sourceAgent !== undefined
              ? { ...base, sourceAgent: outcome.existing.sourceAgent }
              : base,
          );
          return;
        }
        if (outcome.kind === "dry") {
          printEnvelope({
            ok: true,
            ...metaJson(meta),
            dryRun: true,
            proposal: jsonOf(outcome.proposal),
          });
          return;
        }
        printInsertedOutcome(meta, outcome.proposal, outcome.inserted, outcome.mode);
      } catch (err) {
        failEnvelope(
          meta,
          "error",
          err instanceof Error ? err.message : String(err),
          remediationForCode("error"),
        );
      }
    },
  );

export const proposalsCommand = new Command("proposals")
  .description("List queued agent proposals (pending/approved/rejected)")
  .option("--json", "JSON output (default)")
  .option("--pool <address>", "Filter by pool address")
  .option("--status <status>", "Filter by status: pending|approved|rejected")
  .action(async (options: { json?: boolean; pool?: string; status?: string }) => {
    const meta = await loadCliMetaSafe();
    try {
      if (
        options.status !== undefined &&
        options.status !== "pending" &&
        options.status !== "approved" &&
        options.status !== "rejected"
      ) {
        failEnvelope(
          meta,
          "invalid_status",
          `Unknown --status "${options.status}" (expected pending|approved|rejected)`,
          "Pass --status pending, approved, or rejected.",
        );
        return;
      }
      const proposals = await runWithDb((db, config) =>
        Effect.gen(function* () {
          const now = Date.now();
          const statuses =
            options.status === "pending" ||
            options.status === "approved" ||
            options.status === "rejected"
              ? ([options.status] as const)
              : undefined;
          const rows = yield* db.listProposals({
            ...(options.pool !== undefined && { poolAddress: options.pool }),
            ...(statuses !== undefined && { statuses }),
          });
          // Read-only list: hide stale pending/approved rows in memory instead
          // of mutating SQLite (expired rows are pruned by the daemon/approve path).
          return rows.filter(
            (row) =>
              row.status === "rejected" || !isProposalStale(row, config.agentProposalStaleMs, now),
          );
        }),
      );
      printEnvelope({ ok: true, ...metaJson(meta), proposals: jsonOf(proposals) });
    } catch (err) {
      failEnvelope(
        meta,
        "error",
        err instanceof Error ? err.message : String(err),
        remediationForCode("error"),
      );
    }
  });

interface ProposalTransition {
  readonly proposalId: string;
  readonly status: string;
  readonly code?: string;
}

/** Re-read after a lost approval race: report stale vs not_pending truthfully. */
function failedApprovalResult(
  proposalId: string,
  latest: AgentProposal | null,
  staleMs: number,
): ProposalTransition {
  if (latest === null) return { proposalId, status: "missing", code: "not_found" };
  if (isProposalStale(latest, staleMs, Date.now())) {
    return { proposalId, status: latest.status, code: "stale" };
  }
  return { proposalId, status: latest.status, code: "not_pending" };
}

/**
 * Re-read after a lost reject race: report not_found vs not_pending vs a
 * replacement row (`superseded`, still pending under the same id) truthfully.
 */
function failedRejectResult(
  proposalId: string,
  reviewed: AgentProposal,
  latest: AgentProposal | null,
): ProposalTransition {
  if (latest === null) return { proposalId, status: "missing", code: "not_found" };
  if (latest.status !== "pending") {
    return { proposalId, status: latest.status, code: "not_pending" };
  }
  if (latest.proposedAt !== reviewed.proposedAt || latest.expiresAt !== reviewed.expiresAt) {
    return { proposalId, status: latest.status, code: "superseded" };
  }
  return { proposalId, status: latest.status, code: "not_pending" };
}

/**
 * One approve/reject transition for one proposal id. Both transitions use
 * atomic conditional UPDATEs bound to the reviewed row's timestamps; on a
 * lost race the row is re-read so the envelope reports truthfully.
 */
function transitionProposal(
  db: DbApi,
  config: AppConfig,
  name: "approve" | "reject",
  proposalId: string,
): Effect.Effect<ProposalTransition, Error> {
  return Effect.gen(function* () {
    const proposal: AgentProposal | null = yield* db.getProposal(proposalId);
    if (proposal === null) {
      return { proposalId, status: "missing", code: "not_found" };
    }
    if (proposal.status !== "pending") {
      return { proposalId, status: proposal.status, code: "not_pending" };
    }
    if (name === "approve") {
      // Freshness is enforced INSIDE the conditional UPDATE: the row can cross
      // the staleness window between the read above and the write, and
      // approving it then would violate StaleProposalNeverApproved.
      const approved = yield* db.approveProposalIfFresh(proposal, config.agentProposalStaleMs);
      if (approved) return { proposalId, status: "approved" };
      return failedApprovalResult(
        proposalId,
        yield* db.getProposal(proposalId),
        config.agentProposalStaleMs,
      );
    }
    // Timestamp-bound reject: a row deleted and recreated under the same id
    // after the review read must stay pending (never rejected accidentally);
    // on a lost race the row is re-read so the envelope reports truthfully.
    const rejected = yield* db.rejectProposalIfReviewed(proposal);
    if (rejected) return { proposalId, status: "rejected" };
    return failedRejectResult(proposalId, proposal, yield* db.getProposal(proposalId));
  });
}

function approveOrRejectCommand(name: "approve" | "reject", description: string): Command {
  return new Command(name)
    .description(description)
    .argument("<proposalIds...>", "Proposal id(s) to approve/reject")
    .option("--json", "JSON output (default)")
    .action(async (proposalIds: string[], _options: { json?: boolean }) => {
      const meta = await loadCliMetaSafe();
      try {
        const results: ProposalTransition[] = [];
        await runWithDb((db, config) =>
          Effect.gen(function* () {
            for (const proposalId of proposalIds) {
              results.push(yield* transitionProposal(db, config, name, proposalId));
            }
          }),
        );
        const failedResult = results.find((r) => r.code !== undefined);
        const base = {
          ok: failedResult === undefined,
          ...metaJson(meta),
          results: jsonOf(results),
        };
        if (failedResult !== undefined) {
          const code = failedResult.code ?? "error";
          const error = `${name} failed for ${failedResult.proposalId}: ${code}`;
          printEnvelope({
            ...base,
            code,
            error,
            message: error,
            remediation: remediationForCode(code),
          });
          process.exitCode = 1;
          return;
        }
        printEnvelope(base);
      } catch (err) {
        failEnvelope(
          meta,
          "error",
          err instanceof Error ? err.message : String(err),
          remediationForCode("error"),
        );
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
