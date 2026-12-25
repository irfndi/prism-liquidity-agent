/**
 * Highest Solana transaction message version Prism asks RPC nodes to decode.
 *
 * Solana RPC `getTransaction` rejects any transaction newer than the client's
 * `maxSupportedTransactionVersion` with JSON-RPC `-32015` (v1 transactions
 * need at least `1`). Keep every `getTransaction` call site on this one
 * constant so a version bump lands atomically across the tx-history sweep and
 * the live adapter's meta reads.
 */
export const MAX_SUPPORTED_TRANSACTION_VERSION = 1;
