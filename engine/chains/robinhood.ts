/**
 * Robinhood Chain read-only EVM chain descriptor + JSON-RPC chain context.
 *
 * Robinhood Chain is an Arbitrum Orbit L2 on Ethereum (EIP-155 chain ids 4663
 * mainnet / 46630 testnet, ETH gas with 18 decimals, 18-decimal ERC-20 stock
 * tokens). The RPC URL is read from `ROBINHOOD_RPC_URL` (or passed directly);
 * no endpoint is fabricated when it is absent.
 *
 * Scope boundary (docs/robinhood-chain.md §1): this module performs read-only
 * JSON-RPC calls only. It has no signer, no key handling, no nonce/gas
 * mutation, no transaction construction, no submission RPC and no database
 * access. The EVM chain id is verified once per context and every read fails
 * closed to null on a mismatch, HTTP/RPC error, timeout or malformed payload.
 */
import type { EvmReadOnlyChainContext, ChainNativeAsset } from "../chain-context.js";
import type { JsonValue } from "../types.js";

const ROBINHOOD_CHAIN_ID = "robinhood" as const;
export const ROBINHOOD_MAINNET_CHAIN_ID = 4663;
export const ROBINHOOD_TESTNET_CHAIN_ID = 46630;
export const ROBINHOOD_STOCK_TOKEN_DECIMALS = 18;

export type RobinhoodNetwork = "mainnet" | "testnet";

export interface RobinhoodChainDescriptor {
  /** Stable ledger chain tag persisted as `chain_id`. */
  readonly chainId: typeof ROBINHOOD_CHAIN_ID;
  readonly network: RobinhoodNetwork;
  readonly label: string;
  readonly eip155ChainId: number;
  readonly nativeAsset: ChainNativeAsset & { readonly symbol: "ETH"; readonly decimals: 18 };
  readonly stockTokenDecimals: 18;
}

const NATIVE_ETH: RobinhoodChainDescriptor["nativeAsset"] = { symbol: "ETH", decimals: 18 };

function robinhoodNetworkChainId(network: RobinhoodNetwork): number {
  return network === "mainnet" ? ROBINHOOD_MAINNET_CHAIN_ID : ROBINHOOD_TESTNET_CHAIN_ID;
}

export function robinhoodChainDescriptor(
  network: RobinhoodNetwork = "mainnet",
): RobinhoodChainDescriptor {
  const eip155ChainId = robinhoodNetworkChainId(network);
  return {
    chainId: ROBINHOOD_CHAIN_ID,
    network,
    label: network === "mainnet" ? "Robinhood Chain" : "Robinhood Chain Testnet",
    eip155ChainId,
    nativeAsset: NATIVE_ETH,
    stockTokenDecimals: ROBINHOOD_STOCK_TOKEN_DECIMALS,
  };
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/** EVM address boundary: canonical lowercase `0x` + 40 hex chars, else null. */
export function parseEvmAddress(input: string): string | null {
  const trimmed = input.trim();
  if (!EVM_ADDRESS_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export type EvmRpcFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface RobinhoodChainContextOptions {
  readonly rpcUrl: string;
  readonly network?: RobinhoodNetwork | undefined;
  readonly fetchImpl?: EvmRpcFetch | undefined;
  readonly timeoutMs?: number | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;

function isObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function asString(value: JsonValue): string | null {
  // SAFETY: the tag check establishes a string primitive before the read.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function parseHexBigInt(value: JsonValue): bigint | null {
  const text = asString(value);
  if (text === null || !/^0x[0-9a-fA-F]+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function parseHexSafeInt(value: JsonValue): number | null {
  const parsed = parseHexBigInt(value);
  if (parsed === null || parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(parsed);
}

function resolveRpcUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

async function jsonRpcCall(
  fetchImpl: EvmRpcFetch,
  rpcUrl: string,
  timeoutMs: number,
  method: string,
  params: ReadonlyArray<JsonValue>,
): Promise<JsonValue> {
  try {
    const response = await fetchImpl(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    // SAFETY: Response.json() returns JSON primitives/arrays/objects — exactly JsonValue.
    const body = (await response.json()) as JsonValue;
    if (
      !isObject(body) ||
      body["jsonrpc"] !== "2.0" ||
      body["id"] !== 1 ||
      body["error"] !== undefined
    ) {
      return null;
    }
    return body["result"] ?? null;
  } catch {
    return null;
  }
}

/**
 * Build the read-only Robinhood Chain context. Throws only on an invalid RPC
 * URL at construction; every RPC read afterwards fails closed to null.
 */
export function createRobinhoodEvmChainContext(
  options: RobinhoodChainContextOptions,
): EvmReadOnlyChainContext {
  const network = options.network ?? "mainnet";
  const descriptor = robinhoodChainDescriptor(network);
  const rpcUrl = resolveRpcUrl(options.rpcUrl);
  if (rpcUrl === null) {
    throw new Error("Robinhood Chain RPC URL is missing or invalid");
  }
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const rpc = (method: string, params: ReadonlyArray<JsonValue>): Promise<JsonValue> =>
    jsonRpcCall(fetchImpl, rpcUrl, timeoutMs, method, params);

  let verified = false;

  const verifyChainId = async (): Promise<boolean> => {
    if (verified) return true;
    const returned = parseHexSafeInt(await rpc("eth_chainId", []));
    if (returned !== descriptor.eip155ChainId) return false;
    verified = true;
    return true;
  };

  return {
    kind: "evm",
    readOnly: true,
    chainId: descriptor.chainId,
    eip155ChainId: descriptor.eip155ChainId,
    nativeAsset: descriptor.nativeAsset,
    parseAddress: parseEvmAddress,
    readChainId: async () => {
      const returned = parseHexSafeInt(await rpc("eth_chainId", []));
      if (returned !== descriptor.eip155ChainId) {
        verified = false;
        return null;
      }
      return returned;
    },
    readBaseFeePerGasWei: async () => {
      if (!(await verifyChainId())) return null;
      const block = await rpc("eth_getBlockByNumber", ["latest", false]);
      if (!isObject(block)) return null;
      return parseHexBigInt(block["baseFeePerGas"] ?? null);
    },
    call: async (to, data) => {
      const target = parseEvmAddress(to);
      if (target === null) return null;
      if (!(await verifyChainId())) return null;
      const result = asString((await rpc("eth_call", [{ to: target, data }, "latest"])) ?? null);
      if (result === null || !/^0x[0-9a-fA-F]*$/.test(result)) return null;
      return result;
    },
  };
}
