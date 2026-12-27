/**
 * Durable price anchor attached to a proposal preview.
 *
 * Stored in the existing `metadata` table (key `proposal_preview:<id>`) so
 * `prism approve` can recheck the pool price without a schema migration. The
 * anchor is deliberately tiny (one bin id + price + capture time): it is
 * evidence of what the operator previewed, not a second snapshot store.
 */
import { Option, Schema } from "effect";

/** The price/bin point a proposal preview was generated from. */
export interface ProposalPreviewSnapshot {
  readonly activeBinId: number;
  readonly currentPrice: number;
  readonly capturedAtMs: number;
}

const ProposalPreviewSnapshotSchema = Schema.Struct({
  activeBinId: Schema.Int,
  currentPrice: Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0))),
  capturedAtMs: Schema.Number,
});

export const PROPOSAL_PREVIEW_METADATA_PREFIX = "proposal_preview:";

export function proposalPreviewMetadataKey(proposalId: string): string {
  return `${PROPOSAL_PREVIEW_METADATA_PREFIX}${proposalId}`;
}

export function serializeProposalPreviewSnapshot(snapshot: ProposalPreviewSnapshot): string {
  return JSON.stringify({
    activeBinId: snapshot.activeBinId,
    currentPrice: snapshot.currentPrice,
    capturedAtMs: snapshot.capturedAtMs,
  });
}

/**
 * Parse a stored anchor. Anything malformed reads as absent (fail-open): a
 * corrupted metadata row must never block a human approval.
 */
export function parseProposalPreviewSnapshot(raw: string | null): ProposalPreviewSnapshot | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const decoded = Schema.decodeUnknownOption(ProposalPreviewSnapshotSchema)(parsed);
  return Option.isSome(decoded) ? decoded.value : null;
}
