/**
 * Base (EIP-155 8453) and BNB Smart Chain (EIP-155 56) chain descriptors and
 * read-only JSON-RPC contexts.
 *
 * Scope boundary: this module performs read-only JSON-RPC calls only. It has
 * no signer, no transaction construction, no submission RPC and no database
 * access. The EVM chain id is verified once per context and every read fails
 * closed to null on a mismatch, HTTP/RPC error, timeout or malformed payload.
 * Signing lives in `engine/evm-wallet-keystore.ts` (local `viem/accounts`
 * only) and the settlement-token metadata here is descriptor data, not an
 * approval or transaction helper.
 */
import type { ChainNativeAsset, EvmReadOnlyChainContext } from "../chain-context.js";
import type { EvmRpcFetch } from "./robinhood.js";
import { rpcUrlTransportError } from "../rpc-url.js";
import type { JsonValue } from "../types.js";

export type EvmBaseBscChainKey = "base" | "bsc";

interface EvmSettlementTokenDescriptor {
  readonly symbol: string;
  readonly address: `0x${string}`;
  readonly decimals: number;
  /** Canonical BSC USDT refuses a non-zero -> non-zero approve. */
  readonly requiresZeroResetApprove: boolean;
}

interface EvmWrappedNativeDescriptor {
  readonly symbol: string;
  readonly address: `0x${string}`;
  readonly decimals: 18;
}

interface EvmBaseBscChainDescriptor {
  /** Stable ledger chain tag persisted as `chain_id`. */
  readonly chainId: EvmBaseBscChainKey;
  readonly label: string;
  readonly eip155ChainId: number;
  readonly rpcEnvKey: "BASE_RPC_URL" | "BSC_RPC_URL";
  readonly nativeAsset: ChainNativeAsset & { readonly decimals: 18 };
  /** Canonical quote token a settlement sale converts into. */
  readonly settlementToken: EvmSettlementTokenDescriptor;
  readonly wrappedNative: EvmWrappedNativeDescriptor;
  /** Suggested micro-canary funding so the first live probe stays small. */
  readonly microCanaryFundingHint: string;
}

export const EVM_BASE_BSC_CHAINS: Readonly<Record<EvmBaseBscChainKey, EvmBaseBscChainDescriptor>> =
  {
    base: {
      chainId: "base",
      label: "Base",
      eip155ChainId: 8453,
      rpcEnvKey: "BASE_RPC_URL",
      nativeAsset: { symbol: "ETH", decimals: 18 },
      settlementToken: {
        symbol: "USDC",
        address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        decimals: 6,
        requiresZeroResetApprove: false,
      },
      wrappedNative: {
        symbol: "WETH",
        address: "0x4200000000000000000000000000000000000006",
        decimals: 18,
      },
      microCanaryFundingHint: "~$20 USDC + ~$5 ETH (gas)",
    },
    bsc: {
      chainId: "bsc",
      label: "BNB Smart Chain",
      eip155ChainId: 56,
      rpcEnvKey: "BSC_RPC_URL",
      nativeAsset: { symbol: "BNB", decimals: 18 },
      settlementToken: {
        symbol: "USDT",
        address: "0x55d398326f99059ff775485246999027b3197955",
        decimals: 18,
        requiresZeroResetApprove: true,
      },
      wrappedNative: {
        symbol: "WBNB",
        address: "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
        decimals: 18,
      },
      microCanaryFundingHint: "~$20 USDT + ~$5 BNB (gas)",
    },
  };

/**
 * Human funding plan printed by `prism wallet generate --chain evm`: the
 * canonical quote token and gas asset per chain plus the env-only RPC keys.
 * It never includes or derives any secret material.
 */
export function formatEvmFundingSummary(address: string): string {
  const base = EVM_BASE_BSC_CHAINS.base;
  const bsc = EVM_BASE_BSC_CHAINS.bsc;
  return [
    `Send micro-canary funds to ${address}:`,
    `  ${base.label} (${base.eip155ChainId}): ${base.microCanaryFundingHint} — set ${base.rpcEnvKey} in .env`,
    `  ${bsc.label} (${bsc.eip155ChainId}): ${bsc.microCanaryFundingHint} — set ${bsc.rpcEnvKey} in .env`,
  ].join("\n");
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const DEFAULT_TIMEOUT_MS = 10_000;

function parseEvmAddress(input: string): string | null {
  const trimmed = input.trim();
  if (!EVM_ADDRESS_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function isObject(value: JsonValue): value is { readonly [key: string]: JsonValue } {
  return Object.prototype.toString.call(value) === "[object Object]";
}

function asString(value: JsonValue | undefined): string | null {
  if (value === undefined) return null;
  // SAFETY: the tag check establishes a string primitive before the read.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function parseHexBigInt(value: JsonValue | undefined): bigint | null {
  const text = asString(value);
  if (text === null || !/^0x[0-9a-fA-F]+$/.test(text)) return null;
  try {
    return BigInt(text);
  } catch {
    return null;
  }
}

function parseHexSafeInt(value: JsonValue | undefined): number | null {
  const parsed = parseHexBigInt(value);
  if (parsed === null || parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(parsed);
}

function resolveRpcUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (rpcUrlTransportError(trimmed) !== null) return null;
  return trimmed;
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
      redirect: "error",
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

interface BaseBscReadOnlyContextOptions {
  readonly rpcUrl: string;
  readonly fetchImpl?: EvmRpcFetch | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Build the read-only Base or BSC context. Throws only on an invalid RPC URL
 * at construction; every RPC read afterwards fails closed to null.
 */
export function createBaseBscReadOnlyContext(
  chain: EvmBaseBscChainKey,
  options: BaseBscReadOnlyContextOptions,
): EvmReadOnlyChainContext {
  const descriptor = Object.prototype.hasOwnProperty.call(EVM_BASE_BSC_CHAINS, chain)
    ? EVM_BASE_BSC_CHAINS[chain]
    : undefined;
  if (descriptor === undefined) {
    throw new Error(`Unknown EVM chain '${String(chain)}'. Expected 'base' or 'bsc'.`);
  }
  const rpcUrl = resolveRpcUrl(options.rpcUrl);
  if (rpcUrl === null) {
    throw new Error(`${descriptor.label} RPC URL is missing or invalid`);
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
      verified = true;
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
