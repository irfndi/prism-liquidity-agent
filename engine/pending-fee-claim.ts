import { z } from "zod";

/**
 * Write-ahead intent for a live swap-fee claim. Persisted before the claim
 * transaction is broadcast (with `signature: null`) and updated with the
 * broadcast signature after confirmation, so a crash between the confirmed
 * claim and the ledger writes can be reconciled on the next cycle instead of
 * losing the claim and the claimed tokens from the ledger.
 */
const PENDING_FEE_CLAIM_METADATA_PREFIX = "pending-fee-claim:";

export function pendingFeeClaimMetadataKey(positionPubKey: string): string {
  return `${PENDING_FEE_CLAIM_METADATA_PREFIX}${positionPubKey}`;
}

export interface PendingFeeClaimIntent {
  readonly poolAddress: string;
  readonly positionPubKey: string;
  readonly feeX: number;
  readonly feeY: number;
  readonly signature: string | null;
  readonly createdAtMs: number;
}

const PendingFeeClaimIntentSchema = z.object({
  poolAddress: z.string().min(1),
  positionPubKey: z.string().min(1),
  feeX: z.number().finite().nonnegative(),
  feeY: z.number().finite().nonnegative(),
  signature: z.string().nullable(),
  createdAtMs: z.number().finite(),
});

export function parsePendingFeeClaimIntent(raw: string | null): PendingFeeClaimIntent | null {
  if (raw === null || raw.length === 0) return null;
  try {
    const parsed = PendingFeeClaimIntentSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
