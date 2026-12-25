import { fetchEnhancedTransactions, type FetchLike } from "../helius-transactions.js";
import { createLogger } from "../logger.js";
import { MAX_SUPPORTED_TRANSACTION_VERSION } from "../solana-tx-version.js";
import {
  createRpcEndpointPool,
  decodeSignaturesEnvelope,
  decodeTokenSupplyDecimals,
  decodeTransactionEnvelope,
  normalizeDecodedTransaction,
  postJsonRpc,
  resolveTxHistoryRpcMinIntervalMs,
  resolveTxHistoryRpcUrls,
  type RpcEndpointPool,
  type TxHistoryRpcSleep,
} from "./rpc-pool.js";
import type {
  RawWalletTransaction,
  SignaturePage,
  TxHistoryChain,
  TxHistoryPoolInfo,
} from "./types.js";

type SignaturePageOptions = { limit: number; before?: string; until?: string };

const logger = createLogger("tx-history");
/** How long a leg that returned result:null for a peer-retrieved signature is deprioritized for getTransaction. */
const TX_HISTORY_SHALLOW_TX_DEMOTION_MS = 10 * 60_000;

interface SignatureEndpointPin {
  endpointIndex: number | undefined;
}

async function fetchSignaturesViaRpc(
  pool: RpcEndpointPool,
  pin: SignatureEndpointPin,
  input: HttpTxHistoryChainInput,
  fetchImpl: FetchLike,
  wallet: string,
  opts: {
    readonly before?: string | undefined;
    readonly until?: string | undefined;
    readonly limit: number;
  },
): Promise<SignaturePage> {
  const pageOptions: SignaturePageOptions = { limit: opts.limit };
  if (opts.before !== undefined) pageOptions.before = opts.before;
  if (opts.until !== undefined) pageOptions.until = opts.until;
  // Pin pagination to the endpoint that served the previous page: endpoint
  // history depths differ, so pages of one scan must not hop legs. If the
  // pinned leg is parked/failing, rotation serves the page from another
  // leg and the sweep restarts the window there (endpointId mismatch).
  if (pin.endpointIndex !== undefined) pool.cursor = pin.endpointIndex;
  const result = await postJsonRpc(
    fetchImpl,
    pool,
    "getSignaturesForAddress",
    [wallet, pageOptions],
    input.sleep,
  );
  pin.endpointIndex = result.endpointIndex;
  return {
    signatures: decodeSignaturesEnvelope(result.body),
    endpointId: String(result.endpointIndex),
  };
}

async function fetchRawViaRpc(
  pool: RpcEndpointPool,
  input: HttpTxHistoryChainInput,
  fetchImpl: FetchLike,
  signature: string,
  walletAddress?: string,
): Promise<RawWalletTransaction | null> {
  // One leg's `result: null` (retention/pruning differs per endpoint) must
  // not end the lookup while another leg may still hold the transaction:
  // try each untried leg once before reporting the transaction missing.
  // Transport/envelope failures inside postJsonRpc already rotate; a throw
  // here means the pool budget is exhausted and propagates fail-closed.
  const startCursor = pool.cursor;
  const nullEndpointIndexes = new Set<number>();
  for (let legsTried = 0; legsTried < pool.endpoints.length; legsTried++) {
    const result = await postJsonRpc(
      fetchImpl,
      pool,
      "getTransaction",
      [
        signature,
        {
          encoding: "jsonParsed",
          commitment: "confirmed",
          maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
        },
      ],
      input.sleep,
      nullEndpointIndexes,
    );
    const decoded = decodeTransactionEnvelope(result.body);
    if (decoded !== null) {
      // Sticky winner: start the next signature on the leg that just served
      // a real transaction instead of rotating back to a shallow leg.
      pool.cursor = result.endpointIndex;
      const nowMs = Date.now();
      const newlyDemoted: number[] = [];
      for (const endpointIndex of nullEndpointIndexes) {
        const endpoint = pool.endpoints[endpointIndex];
        if (endpoint === undefined) continue;
        const alreadyDemoted = endpoint.transactionShallowUntilMs > nowMs;
        endpoint.transactionShallowUntilMs = nowMs + TX_HISTORY_SHALLOW_TX_DEMOTION_MS;
        if (!alreadyDemoted) newlyDemoted.push(endpointIndex);
      }
      if (newlyDemoted.length > 0) {
        logger.warn(
          "tx-history getTransaction leg returned null while a sibling served the transaction — deprioritizing shallow leg(s)",
          {
            endpointIndexes: newlyDemoted,
            demotionMs: TX_HISTORY_SHALLOW_TX_DEMOTION_MS,
          },
        );
      }
      return normalizeDecodedTransaction(decoded, signature, walletAddress ?? input.walletAddress);
    }
    nullEndpointIndexes.add(result.endpointIndex);
    pool.cursor = result.endpointIndex + 1;
  }
  // Every leg returned null: the transaction is genuinely pruned/absent.
  // Do not blame any leg; restore the previous sticky cursor.
  pool.cursor = startCursor;
  return null;
}

export interface HttpTxHistoryChainInput {
  /**
   * The RPC pool as a URL list — a single endpoint is a one-element list
   * (entries may themselves be comma-separated). Program wiring passes the
   * deduped dedicated tx-history pool (`parseRpcPoolUrls(config.txHistoryRpcUrl,
   * config.txHistoryRpcFallbackUrl)`), which defaults to the adapter pool when
   * the dedicated env vars are unset/empty.
   */
  readonly rpcUrls: readonly string[];
  /**
   * Pool-wide minimum start-to-start interval between JSON-RPC requests (ms).
   * Defaults to `DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS` (250ms); 0 disables
   * pacing (fast deterministic tests). Applies only to this chain.
   */
  readonly rpcMinIntervalMs?: number | undefined;
  /**
   * Wallet whose token deltas the keyless path computes from
   * pre/postTokenBalances. Callers may instead pass the wallet per
   * `fetchRawTransaction` call (the sweep does); this is the fallback.
   */
  readonly walletAddress?: string | undefined;
  /** Helius enhanced host, or null for keyless-only operation. */
  readonly enhancedHost: string | null;
  /** Helius API key; empty string means enhanced is unavailable (keyless). */
  readonly heliusApiKey: string;
  readonly fetchImpl?: FetchLike | undefined;
  /** Retry sleep for the JSON-RPC helper (tests record delays); real timer by default. */
  readonly sleep?: TxHistoryRpcSleep | undefined;
  readonly resolvePool: (poolAddress: string) => Promise<TxHistoryPoolInfo | null>;
}

/**
 * Token-decimals resolver for new-shape Helius enhanced payloads (which
 * omit `decimals`): reads the immutable per-mint decimals via JSON-RPC
 * `getTokenSupply`, cached per resolver instance (successes and failures).
 * Takes the RPC pool as a URL list (deduped through `parseRpcPoolUrls`,
 * rotated with the same parking/retry helper). Any transport/protocol
 * failure resolves to null (fail-closed: the caller rejects the row
 * rather than guessing).
 */
function createRpcTokenDecimalsResolverForPool(
  pool: RpcEndpointPool,
  fetchImpl: FetchLike,
  sleep?: TxHistoryRpcSleep,
): (mint: string) => Promise<number | null> {
  const decimalsCache = new Map<string, number | null>();
  return async (mint: string): Promise<number | null> => {
    const cached = decimalsCache.get(mint);
    if (cached !== undefined) return cached;
    let decimals: number | null = null;
    try {
      const result = await postJsonRpc(fetchImpl, pool, "getTokenSupply", [mint], sleep);
      decimals = decodeTokenSupplyDecimals(result.body);
    } catch {
      decimals = null;
    }
    decimalsCache.set(mint, decimals);
    return decimals;
  };
}

export function createRpcTokenDecimalsResolver(
  rpcUrls: readonly string[],
  fetchImpl: FetchLike = fetch,
  sleep?: TxHistoryRpcSleep,
  rpcMinIntervalMs?: number,
): (mint: string) => Promise<number | null> {
  const pool = createRpcEndpointPool(
    resolveTxHistoryRpcUrls(rpcUrls),
    resolveTxHistoryRpcMinIntervalMs(rpcMinIntervalMs),
  );
  return createRpcTokenDecimalsResolverForPool(pool, fetchImpl, sleep);
}

/**
 * Injectable production chain: plain JSON-RPC `getSignaturesForAddress` /
 * `getTransaction` (jsonParsed) rotating over the deduped `rpcUrls` pool,
 * enhanced transactions via the Helius batch helper ONLY when a Helius
 * host + key are configured (absent otherwise — the sweep then runs the
 * keyless standard-RPC scan), pool resolution injected by the caller (the
 * adapter's `getPoolState` in program wiring). Throws at construction
 * when the pool resolves empty.
 */
export function createHttpTxHistoryChain(input: HttpTxHistoryChainInput): TxHistoryChain {
  const fetchImpl = input.fetchImpl ?? fetch;
  const rpcUrls = resolveTxHistoryRpcUrls(input.rpcUrls);
  if (rpcUrls.length === 0) throw new Error("tx-history RPC pool is empty (no rpcUrls configured)");
  const minIntervalMs = resolveTxHistoryRpcMinIntervalMs(input.rpcMinIntervalMs);
  const pool = createRpcEndpointPool(rpcUrls, minIntervalMs);
  // Share the chain's pool so enhanced decimals lookups obey the same pacing
  // and endpoint parking state as the keyless scan.
  const resolveDecimals = createRpcTokenDecimalsResolverForPool(pool, fetchImpl, input.sleep);
  const signaturePin: SignatureEndpointPin = { endpointIndex: undefined };
  const enhancedEnabled = input.enhancedHost !== null && input.heliusApiKey !== "";
  const chain: TxHistoryChain = {
    getSignaturesForAddress: (wallet, opts) =>
      fetchSignaturesViaRpc(pool, signaturePin, input, fetchImpl, wallet, opts),
    fetchRawTransaction: (signature, walletAddress) =>
      fetchRawViaRpc(pool, input, fetchImpl, signature, walletAddress),
    resolvePool: input.resolvePool,
  };
  if (enhancedEnabled) {
    const enhancedHost = input.enhancedHost;
    const heliusApiKey = input.heliusApiKey;
    chain.fetchEnhanced = (signatures) =>
      fetchEnhancedTransactions({
        enhancedHost,
        apiKey: heliusApiKey,
        signatures,
        fetchImpl,
        resolveDecimals,
      });
  }
  return chain;
}
