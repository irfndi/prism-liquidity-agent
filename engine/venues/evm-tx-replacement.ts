/**
 * Transaction-replacement policy for the EVM micro-canary receipt waiter.
 *
 * A wallet or node can replace a broadcast transaction that still holds its
 * nonce slot: a "repriced" replacement carries the same calldata at a higher
 * fee, while a "cancelled" replacement is a zero-value self-transfer that
 * consumes the nonce without executing anything, and a "replaced" one carries
 * different calldata. `viem`'s `waitForTransactionReceipt` resolves with the
 * replacement's receipt either way, so an unguarded waiter would book a
 * cancelled approval or mint as if it had executed.
 *
 * The rule is deliberately simple: a replacement is acceptable only when it
 * re-sends the SAME calldata (a repricing or an out-of-band re-broadcast).
 * Anything else means this lane's call did not execute and the caller must
 * fail closed and reconcile, never book the receipt.
 */

export interface EvmReplacementTransactionView {
  readonly input: string;
  /** Recipient; a missing recipient can never match a contract call. */
  readonly to: string | null;
  readonly value: bigint;
}

export interface EvmReplacementEventView {
  readonly reason: "cancelled" | "replaced" | "repriced";
  readonly replacedTransaction: EvmReplacementTransactionView;
  readonly transaction: EvmReplacementTransactionView;
}

/**
 * Why the awaited transaction's replacement must be refused, or null when it
 * re-sent the same calldata and its receipt can be trusted.
 */
export function replacementRejection(
  event: EvmReplacementEventView | null | undefined,
): string | null {
  if (event === null || event === undefined) return null;
  if (event.reason === "cancelled") {
    return "the transaction was replaced by a cancellation; nothing executed";
  }
  const awaited = event.replacedTransaction;
  const mined = event.transaction;
  if (
    awaited.input.toLowerCase() !== mined.input.toLowerCase() ||
    awaited.to === null ||
    mined.to === null ||
    awaited.to.toLowerCase() !== mined.to.toLowerCase() ||
    awaited.value !== mined.value
  ) {
    return "the transaction was replaced by a different call; nothing executed";
  }
  return null;
}
