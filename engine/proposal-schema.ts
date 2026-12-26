import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ActionType, AgentProposal } from "./types.js";

export class ProposalParseError extends Schema.TaggedError<
  ProposalParseError,
  { readonly brand: unique symbol }
>()("ProposalParseError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

const PROPOSAL_TTL_MS = 5 * 60 * 1000;

/**
 * A proposal is stale once its own TTL passes or its configured staleness
 * window elapses — whichever comes first. Lives here (not in program.ts) so
 * the CLI/MCP approve boundary can enforce the same predicate as the decision
 * loop without importing the engine program.
 */
export function isProposalStale(
  proposal: Pick<AgentProposal, "proposedAt" | "expiresAt">,
  staleMs: number,
  now: number,
): boolean {
  return now > proposal.proposedAt + staleMs || now > proposal.expiresAt;
}

const ActionTypeSchema = Schema.Literals(["HOLD", "REBALANCE", "EXIT", "ENTER"]);

const RebalanceParamsSchema = Schema.Struct({
  lowerBinId: Schema.Int,
  upperBinId: Schema.Int,
}).pipe(
  Schema.check(
    Schema.makeFilter((params) => params.lowerBinId < params.upperBinId, {
      message: "lowerBinId must be less than upperBinId",
    }),
  ),
);

const SOURCE_AGENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$/;

const ProposalJsonSchema = Schema.Struct({
  action: ActionTypeSchema,
  // Pool addresses are Solana pubkeys (base58, 32-44 chars) — anything else
  // can never name a managed pool and would only waste a queue slot.
  poolAddress: Schema.NonEmptyString.pipe(
    Schema.check(Schema.isPattern(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/)),
  ),
  confidence: Schema.Number.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  positionSizeUsd: Schema.optional(
    Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
  ),
  rebalanceParams: Schema.optional(RebalanceParamsSchema),
  reasoning: Schema.optional(Schema.String),
  // Harness identity for multi-harness coexistence audits (T3 Code, OpenCode,
  // Claude Code, Hermes, Muse, ...). Stored in the metadata table keyed by
  // proposal id — no SQLite migration. Decoded as free text; the single
  // EFFECTIVE identifier (override > body, trimmed) is validated afterwards so
  // a `--source-agent` override wins over a legacy body label with spaces.
  sourceAgent: Schema.optional(Schema.String),
});

type DecodedProposalJson = Schema.Schema.Type<typeof ProposalJsonSchema>;

/** Single string-mode step: 0 = literal consumed, 1 = escape opened, 3 = string closed. */
function nextJsonStringStep(char: string | undefined, escaped: boolean): number {
  if (escaped) return 0;
  if (char === "\\") return 1;
  if (char === '"') return 3;
  return 0;
}

/** Single code-mode step: braces adjust the depth, everything else is inert. */
function stepJsonDepth(char: string | undefined, depth: number): number {
  if (char === "{") return depth + 1;
  if (char === "}") return depth - 1;
  return depth;
}

function extractFirstJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start === -1) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < raw.length; i++) {
    const char = raw[i];

    if (inString) {
      const step = nextJsonStringStep(char, escaped);
      if (step === 3) {
        inString = false;
      } else {
        escaped = step === 1;
      }
    } else if (char === '"') {
      inString = true;
    } else {
      depth = stepJsonDepth(char, depth);
      if (char === "}" && depth === 0) {
        return raw.slice(start, i + 1);
      }
    }
  }

  return null;
}

function decodeProposalJson(raw: string): Effect.Effect<DecodedProposalJson, ProposalParseError> {
  return Effect.gen(function* () {
    const jsonText = extractFirstJsonObject(raw);
    if (jsonText === null) {
      return yield* Effect.fail(
        new ProposalParseError({ message: "No JSON object found in response" }),
      );
    }

    const parsed = yield* Effect.try({
      try: () => JSON.parse(jsonText),
      catch: (err) =>
        new ProposalParseError({
          message: "Failed to parse JSON object",
          cause: err,
        }),
    });

    return yield* Schema.decodeUnknownEffect(ProposalJsonSchema)(parsed).pipe(
      Effect.mapError((err) => {
        return new ProposalParseError({
          message: `Schema validation failed: ${err.message}`,
          cause: err,
        });
      }),
    );
  });
}

function resolveSourceAgent(
  decoded: DecodedProposalJson,
  override: string | undefined,
): string | undefined {
  const resolved = override?.trim() || decoded.sourceAgent?.trim();
  if (resolved !== undefined && !SOURCE_AGENT_PATTERN.test(resolved)) {
    throw new ProposalParseError({
      message: "sourceAgent must be 1-64 chars of [A-Za-z0-9._:@/-]",
    });
  }
  return resolved !== undefined && resolved.length > 0 ? resolved : undefined;
}

function addActionParams(base: AgentProposal, decoded: DecodedProposalJson): AgentProposal {
  if (decoded.action === "ENTER" && decoded.positionSizeUsd !== undefined) {
    return { ...base, positionSizeUsd: decoded.positionSizeUsd };
  }
  if (decoded.action === "REBALANCE" && decoded.rebalanceParams !== undefined) {
    return {
      ...base,
      rebalanceParams: {
        newLowerBinId: decoded.rebalanceParams.lowerBinId,
        newUpperBinId: decoded.rebalanceParams.upperBinId,
        slippageBps: 0,
      },
    };
  }
  return base;
}

function buildProposal(
  decoded: DecodedProposalJson,
  proposalId: string,
  source: "cli" | "mcp",
  originalAction: ActionType | undefined,
  staleMs: number,
  sourceAgentOverride: string | undefined,
): AgentProposal {
  const now = Date.now();
  const sourceAgent = resolveSourceAgent(decoded, sourceAgentOverride);
  const base: AgentProposal = {
    proposalId,
    source,
    action: decoded.action,
    poolAddress: decoded.poolAddress,
    confidence: decoded.confidence,
    reasoning: decoded.reasoning ?? "",
    proposedAt: now,
    expiresAt: now + staleMs,
    status: "pending",
  };
  const withOriginal = originalAction !== undefined ? { ...base, originalAction } : base;
  const withParams = addActionParams(withOriginal, decoded);
  return sourceAgent !== undefined ? { ...withParams, sourceAgent } : withParams;
}

/**
 * Parse a harness-submitted proposal (CLI `prism propose` or MCP
 * `prism_propose`) into a queued AgentProposal. The caller supplies the
 * proposalId (UUID, or client-supplied for MCP idempotency).
 */
export function parseQueuedProposal(
  raw: string,
  proposalId: string,
  source: "cli" | "mcp",
  staleMs: number = PROPOSAL_TTL_MS,
  sourceAgent?: string,
): Effect.Effect<AgentProposal, ProposalParseError> {
  return decodeProposalJson(raw).pipe(
    Effect.flatMap((decoded) =>
      Effect.try({
        try: () => buildProposal(decoded, proposalId, source, undefined, staleMs, sourceAgent),
        catch: (cause) =>
          cause instanceof ProposalParseError
            ? cause
            : new ProposalParseError({
                message: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
      }),
    ),
  );
}
