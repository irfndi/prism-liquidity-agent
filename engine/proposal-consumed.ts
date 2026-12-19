/**
 * Durable "this proposal was already consumed" marker key.
 *
 * A consumed proposal is normally DELETED (or rejected); both writes can fail,
 * which leaves the row `approved`. This marker is the last-resort non-replayable
 * evidence: the daemon skips a marked row before dispatch, and the enqueue path
 * treats it as inactive so it cannot block a new proposal for its pool or
 * occupy queue capacity.
 *
 * Shared by `execution-helpers.ts` (writer/reader) and `db-service.ts` (queue
 * accounting), so the two can never drift on the key shape.
 */
export const PROPOSAL_CONSUMED_METADATA_PREFIX = "proposal-consumed:";

export function proposalConsumedMetadataKey(proposalId: string): string {
  return `${PROPOSAL_CONSUMED_METADATA_PREFIX}${proposalId}`;
}
