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
import { buildProposalPreview, evaluateProposalStaleness } from "../engine/proposal-preview.js";
import {
  parseProposalPreviewSnapshot,
  proposalPreviewMetadataKey,
  serializeProposalPreviewSnapshot,
  type ProposalPreviewSnapshot,
} from "../engine/proposal-preview-anchor.js";
import { resolveRangeHalfWidth } from "../engine/strategy-service.js";
import type { AgentProposal, PoolSnapshot } from "../engine/types.js";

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

const REMEDIATION_BY_CODE = new Map<string, string>([
  [
    "invalid_proposal",
    "Fix the proposal JSON fields (action, poolAddress pubkey, confidence 0..1, ENTER positionSizeUsd, REBALANCE rebalanceParams) and retry.",
  ],
  [
    "stale",
    "Re-propose with a fresh proposal and approve it before AGENT_PROPOSAL_STALE_MS elapses.",
  ],
  [
    "approved_exists",
    "An approved proposal already exists for this pool: inspect `prism proposals --pool <pool>`; wait for it to execute or expire before re-proposing (an approved row cannot be rejected).",
  ],
  [
    "queue_full",
    "Inspect `prism proposals` and reject/consume stale rows, or raise AGENT_PROPOSAL_MAX_QUEUE_SIZE.",
  ],
  ["not_found", "Check the proposal id with `prism proposals`."],
  [
    "not_pending",
    "Only pending proposals can be approved/rejected; inspect `prism proposals --status pending`.",
  ],
  [
    "superseded",
    "The proposal was replaced under the same id after review; list pending proposals and reject the current row by its id.",
  ],
  ["usage", "Check command usage with `prism <command> --help`."],
  [
    "price_moved_preview_again",
    "The pool price moved since the proposal preview. Re-run `prism propose` (optionally with --preview) for a fresh anchor, or pass --force to approve the stale intent.",
  ],
  [
    "preview_expired",
    "The proposal preview is older than the preview age limit (3 min). Re-run `prism propose` for a fresh preview, or pass --force to approve anyway.",
  ],
  ["invalid_max_drift_pct", "Pass --max-drift-pct as a positive percentage, e.g. 5 for 5%."],
]);

function remediationForCode(code: string): string {
  return (
    REMEDIATION_BY_CODE.get(code) ?? "Inspect `prism doctor --json` and the command error message."
  );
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

type ProposalPreviewData = ReturnType<typeof buildProposalPreview>;

/** Latest persisted pool snapshot, degrading to null on any read failure. */
function latestSnapshotFor(db: DbApi, poolAddress: string): Effect.Effect<PoolSnapshot | null> {
  // The preview needs scalars only; prefer the light projection so a large
  // bin-array blob is never decoded just to render a card.
  const readLatest = db.getLatestLightSnapshot ?? db.getLatestSnapshot;
  if (readLatest === undefined) return Effect.succeed(null);
  return readLatest(poolAddress).pipe(Effect.catch(() => Effect.succeed(null)));
}

function previewPoolSnapshot(snapshot: PoolSnapshot | null) {
  return snapshot === null
    ? null
    : {
        activeBinId: snapshot.activeBinId,
        currentPrice: snapshot.currentPrice,
        binStep: snapshot.binStep,
        observedAtMs: snapshot.timestamp,
        tokenXSymbol: snapshot.tokenXSymbol,
        tokenYSymbol: snapshot.tokenYSymbol,
      };
}

/**
 * Build the preview from the latest DB snapshot + effective config. The
 * entry half-width mirrors the engine's cold-start resolution (no volatility
 * history in the CLI): the same config tiers and clamps, so the card cannot
 * advertise a range the engine would never open.
 */
function buildPreview(
  db: DbApi,
  config: AppConfig,
  proposal: AgentProposal,
): Effect.Effect<ProposalPreviewData> {
  return Effect.gen(function* () {
    const snapshot = yield* latestSnapshotFor(db, proposal.poolAddress);
    const entryRangeHalfWidthBins = resolveRangeHalfWidth({
      binStep: snapshot?.binStep ?? 0,
      configuredBaseHalfWidth: config.entryRangeHalfWidthBins,
      adaptiveEnabled: config.volatilityAdaptiveRanges,
      volatilityStddev: 0,
      maxFullRangeBins: config.maxRebalanceRangeBins,
      minPriceCoveragePct: config.minRangeHalfWidthPct,
    });
    return buildProposalPreview({
      action: proposal.action,
      poolAddress: proposal.poolAddress,
      positionSizeUsd: proposal.positionSizeUsd,
      rebalanceParams:
        proposal.rebalanceParams === undefined
          ? undefined
          : {
              lowerBinId: proposal.rebalanceParams.newLowerBinId,
              upperBinId: proposal.rebalanceParams.newUpperBinId,
            },
      entryRangeHalfWidthBins,
      snapshot: previewPoolSnapshot(snapshot),
      config: {
        maxPositionLossPct: config.maxPositionLossPct,
        trailingStopPct: config.trailingStopPct,
        takeProfitEnabled: config.takeProfitEnabled,
        takeProfitPct: config.takeProfitPct,
        harvestTxCostUsdEst: config.harvestTxCostUsdEst,
        runnerSwapCostPct: config.runnerSwapCostPct,
        maxEntrySizeUsd: config.maxEntrySizeUsd,
        minEntrySizeUsd: config.minEntrySizeUsd,
        maxRebalanceRangeBins: config.maxRebalanceRangeBins,
      },
      paperTrading: config.paperTrading,
      nowMs: Date.now(),
    });
  });
}

/** Persist the price anchor for `approve`; fail-open when metadata write fails. */
function persistPreviewAnchor(
  db: DbApi,
  proposalId: string,
  anchor: ProposalPreviewSnapshot | null,
): Effect.Effect<boolean> {
  if (anchor === null) return Effect.succeed(false);
  return db
    .setMetadata(proposalPreviewMetadataKey(proposalId), serializeProposalPreviewSnapshot(anchor))
    .pipe(
      Effect.match({
        onFailure: () => false,
        onSuccess: () => true,
      }),
    );
}

function formatFractionPct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(2)}%`;
}

function formatUsdOption(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(4)}`;
}

function printPreviewCard(preview: ProposalPreviewData, meta: HarnessResponseMeta): void {
  const lines: string[] = [];
  lines.push("Proposal preview (dry run: nothing was enqueued)");
  const symbol = preview.poolSymbol === null ? "" : ` ${preview.poolSymbol}`;
  lines.push(`  Action:      ${preview.action}${symbol} on ${preview.poolAddress}`);
  lines.push(`  Mode:        ${preview.mode}`);
  lines.push(`  Instance:    ${meta.instanceId}`);
  if (preview.geometry === null) {
    lines.push("  Bin range:   n/a (no pool snapshot or no range for this action)");
  } else {
    const geometry = preview.geometry;
    lines.push(
      `  Bin range:   ${geometry.lowerBinId}..${geometry.upperBinId} (${geometry.binCount} bins, step ${geometry.binStep}, active ${geometry.activeBinId})`,
    );
    lines.push(
      `  Quantized:   ${formatFractionPct(geometry.pctBelowSpot)} below spot / ${formatFractionPct(geometry.pctAboveSpot)} above spot`,
    );
    lines.push(`  Deposit:     ${geometry.depositMode}`);
  }
  lines.push(
    `  Position:    ${preview.positionSizeUsd === null ? "n/a" : `$${preview.positionSizeUsd.toFixed(2)}`}`,
  );
  lines.push(
    `  Costs:       rent ${preview.estimatedRentSol.toFixed(3)} SOL (reserve ${preview.recommendedReserveSol.toFixed(3)} SOL), tx ${formatUsdOption(preview.estimatedTxFeeUsd)}, swap ${formatUsdOption(preview.estimatedSwapCostUsd)}`,
  );
  lines.push(
    `  Guards:      stop-loss ${formatFractionPct(preview.effectiveStopLossPct)}, trailing ${formatFractionPct(preview.trailingStopPct)}, take-profit ${formatFractionPct(preview.takeProfitPct)}`,
  );
  lines.push(
    `  Snapshot:    ${preview.snapshotAgeMs === null ? "n/a" : `${(preview.snapshotAgeMs / 1000).toFixed(0)}s old`}`,
  );
  if (preview.warnings.length > 0) {
    lines.push("  Warnings:");
    for (const warning of preview.warnings) lines.push(`    - ${warning}`);
  }
  console.log(lines.join("\n"));
}

function printInsertedOutcome(
  meta: HarnessResponseMeta,
  proposal: AgentProposal,
  inserted: EnqueueProposalResult,
  mode: AppConfig["agentProposalMode"],
  preview: ProposalPreviewData,
  previewPersisted: boolean,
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
    preview: jsonOf(preview),
    previewSnapshotPersisted: previewPersisted,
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
  .option("--preview", "Dry-run a rich preview (quantized range, costs, guards) without enqueueing")
  .option("--json", "JSON output for --preview (enqueue always prints one JSON envelope)")
  .action(
    async (options: {
      file?: string;
      id?: string;
      dryRun?: boolean;
      sourceAgent?: string;
      preview?: boolean;
      json?: boolean;
    }) => {
      const meta = await loadCliMetaSafe();
      try {
        const raw = await readProposalInput(options.file);
        type ProposeOutcome =
          | { readonly kind: "invalid"; readonly message: string }
          | { readonly kind: "error"; readonly message: string }
          | { readonly kind: "existing"; readonly existing: AgentProposal }
          | {
              readonly kind: "preview";
              readonly proposal: AgentProposal;
              readonly preview: ProposalPreviewData;
            }
          | {
              readonly kind: "dry";
              readonly proposal: AgentProposal;
              readonly preview: ProposalPreviewData;
            }
          | {
              readonly kind: "inserted";
              readonly proposal: AgentProposal;
              readonly inserted: EnqueueProposalResult;
              readonly mode: AppConfig["agentProposalMode"];
              readonly preview: ProposalPreviewData;
              readonly previewPersisted: boolean;
            };
        const program = Effect.gen(function* () {
          const db = yield* DbService;
          const config = yield* ConfigService;
          const proposalId = options.id ?? randomUUID();
          if (options.preview === true) {
            const proposal = yield* parseQueuedProposal(
              raw,
              proposalId,
              "cli",
              config.agentProposalStaleMs,
              options.sourceAgent,
            );
            const preview = yield* buildPreview(db, config, proposal);
            return { kind: "preview", proposal, preview } as const;
          }
          const existing = yield* db.getProposal(proposalId);
          if (existing !== null) return { kind: "existing", existing } as const;
          const proposal = yield* parseQueuedProposal(
            raw,
            proposalId,
            "cli",
            config.agentProposalStaleMs,
            options.sourceAgent,
          );
          const preview = yield* buildPreview(db, config, proposal);
          if (options.dryRun === true) return { kind: "dry", proposal, preview } as const;
          const inserted = yield* db.insertProposal(
            proposal,
            config.agentProposalMaxQueueSize,
            config.agentProposalStaleMs,
          );
          const previewPersisted =
            inserted.status === "enqueued" || inserted.status === "replaced"
              ? yield* persistPreviewAnchor(db, proposal.proposalId, preview.previewSnapshot)
              : false;
          return {
            kind: "inserted",
            proposal,
            inserted,
            mode: config.agentProposalMode,
            preview,
            previewPersisted,
          } as const;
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
        if (outcome.kind === "preview") {
          if (options.json === true) {
            printEnvelope({
              ok: true,
              ...metaJson(meta),
              previewOnly: true,
              dryRun: true,
              proposal: jsonOf(outcome.proposal),
              preview: jsonOf(outcome.preview),
            });
          } else {
            printPreviewCard(outcome.preview, meta);
          }
          return;
        }
        if (outcome.kind === "dry") {
          printEnvelope({
            ok: true,
            ...metaJson(meta),
            dryRun: true,
            proposal: jsonOf(outcome.proposal),
            preview: jsonOf(outcome.preview),
          });
          return;
        }
        printInsertedOutcome(
          meta,
          outcome.proposal,
          outcome.inserted,
          outcome.mode,
          outcome.preview,
          outcome.previewPersisted,
        );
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
  /** Human-readable refusal reason (preview/current prices, drift, age). */
  readonly reason?: string;
  /** Structured refusal context (preview/current prices, drift, age). */
  readonly details?: JsonValue;
}

interface TransitionReview {
  /** Fraction (0.05 = 5%) the pool price may move since the preview. */
  readonly maxPriceDriftPct: number;
  /** Bypass the preview age + price-drift refusal. */
  readonly force: boolean;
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
 * Refuse an approval whose recorded preview anchor no longer matches the
 * latest pool snapshot. Fail-open when either side is absent/unreadable: the
 * preview recheck is a safety net on top of the existing freshness gate, never
 * a new way to deadlock the human boundary.
 */
function previewStalenessFailure(
  db: DbApi,
  proposal: AgentProposal,
  review: TransitionReview,
): Effect.Effect<ProposalTransition | null, Error> {
  if (review.force) return Effect.succeed(null);
  return Effect.gen(function* () {
    const rawAnchor = yield* db
      .getMetadata(proposalPreviewMetadataKey(proposal.proposalId))
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const anchor = parseProposalPreviewSnapshot(rawAnchor);
    if (anchor === null) return null;
    const latest = yield* latestSnapshotFor(db, proposal.poolAddress);
    const latestSnapshot =
      latest === null
        ? null
        : {
            activeBinId: latest.activeBinId,
            currentPrice: latest.currentPrice,
            observedAtMs: latest.timestamp,
          };
    const verdict = evaluateProposalStaleness({
      previewSnapshot: anchor,
      latestSnapshot,
      nowMs: Date.now(),
      maxPriceDriftPct: review.maxPriceDriftPct,
    });
    if (!verdict.stale) return null;
    return {
      proposalId: proposal.proposalId,
      status: proposal.status,
      code: verdict.code,
      reason: verdict.reason,
      details: jsonOf({
        preview: anchor,
        latest: latestSnapshot,
        priceDriftPct: verdict.priceDriftPct,
        binDrift: verdict.binDrift,
        ageMs: verdict.ageMs,
        reason: verdict.reason,
      }),
    };
  });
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
  review?: TransitionReview,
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
      // A proposal past its own TTL is already refused by the atomic freshness
      // predicate; let that canonical `stale` code win over preview expiry.
      const proposalStale = isProposalStale(proposal, config.agentProposalStaleMs, Date.now());
      const refused = proposalStale
        ? null
        : yield* previewStalenessFailure(
            db,
            proposal,
            review ?? { maxPriceDriftPct: 0.05, force: false },
          );
      if (refused !== null) return refused;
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

async function runTransition(
  name: "approve" | "reject",
  proposalIds: ReadonlyArray<string>,
  meta: HarnessResponseMeta,
  review: TransitionReview | undefined,
): Promise<void> {
  try {
    const results: ProposalTransition[] = [];
    await runWithDb((db, config) =>
      Effect.gen(function* () {
        for (const proposalId of proposalIds) {
          results.push(yield* transitionProposal(db, config, name, proposalId, review));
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
      const baseError = `${name} failed for ${failedResult.proposalId}: ${code}`;
      const error =
        failedResult.reason !== undefined ? `${baseError} — ${failedResult.reason}` : baseError;
      const failureEnvelope = {
        ...base,
        code,
        error,
        message: error,
        remediation: remediationForCode(code),
      };
      printEnvelope(
        failedResult.details === undefined
          ? failureEnvelope
          : { ...failureEnvelope, details: failedResult.details },
      );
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
}

const DEFAULT_MAX_DRIFT_PCT = "5";

/** Parse the `--max-drift-pct` percentage into a fraction; null = invalid. */
function parseMaxDriftPct(raw: string): number | null {
  const pct = Number(raw);
  if (!Number.isFinite(pct) || pct <= 0) return null;
  return pct / 100;
}

export const approveCommand = new Command("approve")
  .description("Approve queued proposal(s) for supervised execution on the next engine cycle")
  .argument("<proposalIds...>", "Proposal id(s) to approve")
  .option("--json", "JSON output (default)")
  .option(
    "--max-drift-pct <pct>",
    "Refuse when the pool price moved more than this percent since the proposal preview (default 5)",
  )
  .option("--force", "Approve even when the preview is expired or the price moved")
  .action(
    async (
      proposalIds: string[],
      options: { json?: boolean; maxDriftPct?: string; force?: boolean },
    ) => {
      const meta = await loadCliMetaSafe();
      const rawDrift = options.maxDriftPct ?? DEFAULT_MAX_DRIFT_PCT;
      const maxPriceDriftPct = parseMaxDriftPct(rawDrift);
      if (maxPriceDriftPct === null) {
        failEnvelope(
          meta,
          "invalid_max_drift_pct",
          `--max-drift-pct must be a positive percentage, got "${rawDrift}"`,
          remediationForCode("invalid_max_drift_pct"),
        );
        return;
      }
      await runTransition("approve", proposalIds, meta, {
        maxPriceDriftPct,
        force: options.force === true,
      });
    },
  );

export const rejectCommand = new Command("reject")
  .description("Reject queued proposal(s) so they never execute")
  .argument("<proposalIds...>", "Proposal id(s) to reject")
  .option("--json", "JSON output (default)")
  .action(async (proposalIds: string[], _options: { json?: boolean }) => {
    const meta = await loadCliMetaSafe();
    await runTransition("reject", proposalIds, meta, undefined);
  });
