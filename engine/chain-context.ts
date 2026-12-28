/**
 * Chain-level seam (docs/architecture-evolution.md §3.2).
 *
 * A chain context owns chain identity, the native gas asset and the
 * address-format boundary. This slice is deliberately READ-ONLY: there is no
 * signer, no nonce management, no gas estimation for a transaction, no
 * transaction construction and no submission method on the interface.
 *
 * RPC/TLS/auth, and any future nonce/gas/signing/submission/ledger writes stay
 * in TypeScript; Blood only ever receives integer projections at its seam.
 */
import type { PoolFacts } from "./pool-facts.js";
import type { VenueExecutionAdapter } from "./venue-execution.js";

export interface ChainNativeAsset {
  readonly symbol: string;
  readonly decimals: number;
}

export interface ChainContext {
  /** Ledger chain tag persisted as `chain_id` (e.g. "solana", "robinhood"). */
  readonly chainId: string;
  readonly nativeAsset: ChainNativeAsset;
  /** Address-format boundary: canonical lowercase address or null; never throws. */
  parseAddress(input: string): string | null;
}

/**
 * Read-only EVM JSON-RPC primitives. Every method fails closed to null on a
 * transport error, RPC error or chain-id mismatch; no write RPC is reachable.
 */
export interface EvmReadOnlyChainContext extends ChainContext {
  readonly kind: "evm";
  readonly eip155ChainId: number;
  readonly readOnly: true;
  /** EIP-155 chain id when the endpoint matches the descriptor, else null. */
  readChainId(): Promise<number | null>;
  /** Latest block `baseFeePerGas` in wei as an exact bigint, else null. */
  readBaseFeePerGasWei(): Promise<bigint | null>;
  /** `eth_call` returning the raw result hex, else null. */
  call(to: string, data: string): Promise<string | null>;
}

/** Optional position tick range supplied by a caller that knows it. */
export interface VenueReadRange {
  readonly lowerTick: number;
  readonly upperTick: number;
}

/**
 * Read-only subset of the venue adapter contract: the same `venue` identity
 * and `getPool` read as `VenueExecutionAdapter`, plus the normalized
 * `PoolFacts` projection. Action methods are absent by construction, so a
 * read-only chain adapter can never be handed to an execution path.
 */
export interface VenueReadOnlyAdapter<C extends ChainContext = ChainContext> extends Pick<
  VenueExecutionAdapter,
  "venue" | "getPool"
> {
  readonly chain: C;
  readPoolFacts(poolAddress: string, range?: VenueReadRange): Promise<PoolFacts | null>;
}
