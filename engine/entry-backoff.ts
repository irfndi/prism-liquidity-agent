const ENTRY_FAILURE_COOLDOWN_BASE_MS = 30 * 60 * 1000;
const ENTRY_FAILURE_COOLDOWN_MAX_MS = 6 * 60 * 60 * 1000;

export interface EntryFailureBackoff {
  readonly failures: number;
  readonly nextAttemptAt: number;
}

export function isInsufficientTokenBalanceError(error: string | undefined): boolean {
  if (!error) return false;
  const normalized = error.toLowerCase();
  return (
    normalized.includes("insufficient token balance") ||
    normalized.includes("insufficient_usdc_balance") ||
    normalized.includes("insufficient_balance_after_swap") ||
    normalized.includes("insufficient sol for gas") ||
    normalized.includes("insufficient sol for enter")
  );
}

/**
 * Pre-chain entry-funding conditions that should back off the pool (and, in
 * SOL-funded mode, never arm the execution_failures pause): insufficient
 * wallet balance/SOL OR a swap quote that cannot cover the token deficit
 * (`SWAP_QUOTE_FAILED`). Both fail before any transaction is submitted.
 */
export function isEntryFundingConditionError(error: string | undefined): boolean {
  if (isInsufficientTokenBalanceError(error)) return true;
  if (!error) return false;
  return error.toLowerCase().includes("swap_quote_failed");
}

/** True for a pre-chain swap-quote failure tied to a specific pool token mint. */
export function isSwapQuoteFailureError(error: string | undefined): boolean {
  return error !== undefined && error.toLowerCase().includes("swap_quote_failed");
}

export function nextEntryFailureBackoff(
  previous: EntryFailureBackoff | undefined,
  now = Date.now(),
): EntryFailureBackoff {
  const failures = (previous?.failures ?? 0) + 1;
  const cooldownMs = Math.min(
    ENTRY_FAILURE_COOLDOWN_MAX_MS,
    ENTRY_FAILURE_COOLDOWN_BASE_MS * 2 ** (failures - 1),
  );
  return { failures, nextAttemptAt: now + cooldownMs };
}
