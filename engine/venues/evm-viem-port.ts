/**
 * viem-backed transport port for the Base / BSC EVM CLMM micro-canary executor.
 *
 * One adapter implements the pure guardrails' `EvmTxExecutionPort` and
 * `EvmPendingNoncePort` contracts plus the ERC-20 / Uniswap-V3-shaped reads the
 * executor plans with, so the guardrails and the executor never need a second
 * RPC client.
 *
 * Boundaries:
 *  - signing is LOCAL `viem/accounts` only; a configured account signs and the
 *    node sees `eth_sendRawTransaction`, never `eth_sendTransaction`;
 *  - the RPC URL is validated by `rpcUrlTransportError` before any request and
 *    its text is never echoed back — URL paths can embed provider API keys;
 *  - `http://` redirects are refused, every request is bounded to 15s, and the
 *    read helpers fail closed on transport/protocol errors instead of
 *    returning a fabricated zero;
 *  - `slot0` is decoded as seven 32-byte words, which is the layout BOTH
 *    Uniswap V3 and PancakeSwap V3 return (`sqrtPriceX96` word 0, `tick` word
 *    1; feeProtocol is uint8 on Uniswap, uint32 on Pancake — same word).
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  ExecutionRevertedError,
  RawContractError,
  createPublicClient,
  createWalletClient,
  erc20Abi,
  http,
  parseAbi,
  type Address,
  type Hex,
  type ReplacementReturnType,
} from "viem";
import { base, bsc } from "viem/chains";
import type { PrivateKeyAccount } from "viem/accounts";
import { rpcUrlTransportError } from "../rpc-url.js";
import type {
  EvmLiveChainKey,
  EvmPendingNoncePort,
  EvmSimulationResult,
  EvmTransactionRequest,
  EvmTransactionWithFees,
  EvmTxExecutionPort,
} from "./evm-live-guardrails.js";
import { replacementRejection } from "./evm-tx-replacement.js";

export interface EvmClmmContracts {
  readonly chainId: number;
  readonly factory: Address;
  readonly nonfungiblePositionManager: Address;
  readonly swapRouter: Address;
}

/**
 * Verified official mainnet contract addresses. Base = Uniswap V3,
 * BSC = PancakeSwap V3. Frozen so no caller can retarget an approval or a mint.
 */
export const EVM_CLMM_CONTRACTS: Readonly<Record<EvmLiveChainKey, EvmClmmContracts>> =
  Object.freeze({
    base: Object.freeze({
      chainId: 8453,
      factory: "0x33128a8fc17869897dce68ed026d694621f6fdfd",
      nonfungiblePositionManager: "0x03a520b32c04bf3beef7beb72e919cf822ed34f1",
      swapRouter: "0x2626664c2603336e57b271c5c0b26f421741e481",
    }),
    bsc: Object.freeze({
      chainId: 56,
      factory: "0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865",
      nonfungiblePositionManager: "0x46a15b0b27311cedf172ab29e4f4766fbe7f4364",
      swapRouter: "0x13f4ea83d0bd40e75c8222255bc855a974568dd4",
    }),
  });

export interface EvmPoolSlot0 {
  readonly sqrtPriceX96: bigint;
  readonly tick: number;
}

export interface EvmPoolMeta {
  readonly token0: Address;
  readonly token1: Address;
  readonly fee: number;
  readonly tickSpacing: number;
}

export interface EvmNpmPositionState {
  readonly token0: Address;
  readonly token1: Address;
  readonly fee: number;
  readonly tickLower: number;
  readonly tickUpper: number;
  readonly liquidity: bigint;
  readonly tokensOwed0: bigint;
  readonly tokensOwed1: bigint;
}

export interface EvmTxLog {
  readonly address: Address;
  readonly topics: ReadonlyArray<Hex>;
  readonly data: Hex;
}

export interface EvmTxReceipt {
  readonly status: "success" | "reverted";
  /** The hash that actually mined; a replacement's hash when the tx was repriced. */
  readonly transactionHash: string;
  readonly gasUsed: bigint;
  readonly effectiveGasPriceWei: bigint;
  /**
   * OP-stack L1 data fee in wei. `null` when the node/chain did not report one
   * (BSC charges no L1 fee; Base receipts normally carry it and an absent value
   * is treated as unmeasured by the executor, never as zero).
   */
  readonly l1FeeWei: bigint | null;
  readonly logs: ReadonlyArray<EvmTxLog>;
  readonly blockNumber: bigint;
}

/**
 * Sender/nonce/calldata of the awaited transaction so the receipt waiter can
 * still find a replacement that was mined before the wait started.
 */
export interface EvmReceiptReplacementHint {
  readonly from: string;
  readonly nonce: number;
  readonly to: string;
  readonly input: string;
  readonly valueWei: bigint;
}

/** Read surface the executor plans with; all methods reject on failure. */
export interface EvmClmmReadPort {
  readErc20Allowance(token: string, owner: string, spender: string): Promise<bigint>;
  readErc20Balance(token: string, owner: string): Promise<bigint>;
  readNativeBalance(owner: string): Promise<bigint>;
  /**
   * ERC-20 decimals. Required so every read port can value a position; a port
   * that cannot answer must reject rather than guess a scale.
   */
  readErc20Decimals(token: string): Promise<number>;
  readPoolSlot0(poolAddress: string): Promise<EvmPoolSlot0>;
  readPoolMeta(poolAddress: string): Promise<EvmPoolMeta>;
  /** Canonical pool for `(token0, token1, fee)` per the CLMM factory. */
  readFactoryPool(
    factoryAddress: string,
    token0: string,
    token1: string,
    fee: number,
  ): Promise<string>;
  readNpmPosition(npmAddress: string, tokenId: bigint): Promise<EvmNpmPositionState>;
  /** ERC-721 owner; rejects for a tokenId that does not exist. */
  readNpmOwner(npmAddress: string, tokenId: bigint): Promise<string>;
  /**
   * Structured ERC-721 existence probe. `missing` is proven from the decoded
   * `ERC721NonexistentToken` revert (or its selector), never from transport
   * text; a transport failure is `unknown`, so a real outage is never mistaken
   * for an externally closed position.
   */
  readNpmOwnerStatus(npmAddress: string, tokenId: bigint): Promise<"owned" | "missing" | "unknown">;
  waitForReceipt(txHash: string, replacement?: EvmReceiptReplacementHint): Promise<EvmTxReceipt>;
}

export interface EvmViemExecutionPort
  extends EvmTxExecutionPort, EvmPendingNoncePort, EvmClmmReadPort {
  readonly chain: EvmLiveChainKey;
  readonly chainId: number;
  /** Local signer address; null for a read-only port. */
  readonly signerAddress: Address | null;
}

export interface EvmViemPortOptions {
  readonly chain: EvmLiveChainKey;
  readonly rpcUrl: string;
  /** Local signing account. Omit for read-only use. */
  readonly account?: PrivateKeyAccount | null | undefined;
  /**
   * Read-only identity used as `from` for `eth_call` / `eth_estimateGas` when
   * no signing account is configured (the `prism evm dry-run` path).
   */
  readonly senderAddress?: Address | null | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const RPC_TIMEOUT_MS = 15_000;
const RECEIPT_TIMEOUT_MS = 120_000;
const REVERT_REASON_MAX_CHARS = 200;

const POOL_META_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function tickSpacing() view returns (int24)",
]);

// PancakeSwap V3's feeProtocol is uint32 where Uniswap V3's is uint8; both are
// one 32-byte word, so the wider type decodes both protocols' slot0 payload.
const POOL_SLOT0_ABI = parseAbi([
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint32 feeProtocol, bool unlocked)",
]);

const NPM_POSITIONS_ABI = parseAbi([
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
]);

const NPM_OWNER_ABI = parseAbi(["function ownerOf(uint256 tokenId) view returns (address)"]);
/** OpenZeppelin ERC-721 `ERC721NonexistentToken(uint256)` selector. */
const ERC721_NONEXISTENT_TOKEN_SELECTOR = "0x7e273289";

/** Classify an `ownerOf` failure structurally (decoded revert data only). */
// oxlint-disable-next-line complexity -- structured error-chain walk (viem wraps reverts in causes).
function ownerStatusFromError(cause: unknown): "missing" | "unknown" {
  let current: Error | undefined = cause instanceof Error ? cause : undefined;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (current instanceof ContractFunctionRevertedError) {
      if (current.data?.errorName === "ERC721NonexistentToken") return "missing";
      const raw = current.raw ?? current.signature;
      if (
        raw !== undefined &&
        raw.slice(0, 10).toLowerCase() === ERC721_NONEXISTENT_TOKEN_SELECTOR
      ) {
        return "missing";
      }
      return "unknown";
    }
    const next: unknown = current.cause;
    current = next instanceof Error ? next : undefined;
  }
  return "unknown";
}

const FACTORY_ABI = parseAbi([
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
]);

function isEvmAddress(value: string): value is Address {
  return EVM_ADDRESS_RE.test(value) && value.toLowerCase() !== ZERO_ADDRESS;
}

function requireAddress(value: string): Address {
  if (!isEvmAddress(value)) throw new Error("invalid or zero EVM address");
  return value;
}

function isHexBytes(value: string): value is Hex {
  return HEX_BYTES_RE.test(value);
}

function requireHexBytes(value: string): Hex {
  if (!isHexBytes(value)) throw new Error("invalid hex byte string");
  return value;
}

function describeCause(cause: unknown): string {
  return cause instanceof BaseError ? cause.name : "transport error";
}

async function readOrThrow<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw new Error(`evm ${action} failed: ${describeCause(cause)}`);
  }
}

/** Strip control characters and cap a contract-supplied revert string. */
function sanitizeRevertText(value: string): string {
  let cleaned = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    cleaned += code < 32 || code === 127 ? " " : char;
  }
  cleaned = cleaned.replace(/\s+/gu, " ").trim();
  if (cleaned.length === 0) return "reverted without a reason";
  if (/https?:\/\/|:\/\//iu.test(cleaned)) return "revert reason redacted";
  return cleaned.slice(0, REVERT_REASON_MAX_CHARS);
}

/**
 * Recover a human-readable revert reason from a viem `call` failure. Returns
 * null when the failure was transport/protocol level (not a revert), so the
 * guardrails' pre-flight treats only real reverts as rejections.
 */
function revertReasonFrom(cause: Error): string | null {
  let current: Error | undefined = cause;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (current instanceof ExecutionRevertedError) {
      return sanitizeRevertText(current.shortMessage);
    }
    if (current instanceof RawContractError) {
      return "eth_call reverted without a node-supplied reason";
    }
    const next: unknown = current.cause;
    current = next instanceof Error ? next : undefined;
  }
  return null;
}

function resolveChainDefinition(chain: EvmLiveChainKey) {
  return chain === "base" ? base : bsc;
}

function resolvePortSender(
  signer: PrivateKeyAccount | null,
  declaredSender: Address | null,
): Address | null {
  if (signer === null) return declaredSender;
  if (declaredSender !== null && signer.address.toLowerCase() !== declaredSender.toLowerCase()) {
    throw new Error("EVM senderAddress does not match the configured signing account");
  }
  return signer.address;
}

function resolvePortConfig(options: EvmViemPortOptions) {
  const rawRpcUrl = options.rpcUrl.trim();
  if (rawRpcUrl.length === 0) throw new Error(`EVM ${options.chain} RPC URL is not configured`);
  const transportError = rpcUrlTransportError(rawRpcUrl);
  if (transportError !== null) {
    throw new Error(`EVM ${options.chain} RPC URL rejected: ${transportError}`);
  }
  const signer = options.account ?? null;
  const senderAddress = resolvePortSender(signer, options.senderAddress ?? null);
  const chainDefinition = resolveChainDefinition(options.chain);
  const transport = http(rawRpcUrl, {
    fetchFn: options.fetchFn,
    fetchOptions: { redirect: "error" },
    timeout: RPC_TIMEOUT_MS,
  });
  return {
    contracts: EVM_CLMM_CONTRACTS[options.chain],
    signer,
    senderAddress,
    chainDefinition,
    transport,
    publicClient: createPublicClient({ chain: chainDefinition, transport }),
    walletClient:
      signer === null
        ? null
        : createWalletClient({ account: signer, chain: chainDefinition, transport }),
  };
}

/**
 * The awaited transaction was replaced by a different call (or a cancellation)
 * that consumed its nonce. The replacement did execute, so its receipt and gas
 * travel with the failure for reconciliation.
 */
export class EvmReplacementRejectedError extends Error {
  readonly reason: string;
  readonly receipt: EvmTxReceipt;

  constructor(reason: string, receipt: EvmTxReceipt) {
    super("evm receipt wait failed: the awaited transaction was replaced");
    this.name = "EvmReplacementRejectedError";
    this.reason = reason;
    this.receipt = receipt;
  }
}

/**
 * Create the viem transport port. Throws before any request when the RPC URL is
 * unsafe/missing, the sender is ambiguous, or the chain is unsupported.
 */
export function createViemEvmExecutionPort(options: EvmViemPortOptions): EvmViemExecutionPort {
  const config = resolvePortConfig(options);
  const { contracts, signer, senderAddress, chainDefinition, publicClient, walletClient } = config;

  return {
    chain: options.chain,
    chainId: contracts.chainId,
    signerAddress: signer === null ? null : signer.address,

    async getChainId(): Promise<number> {
      return readOrThrow("chain id read", () => publicClient.getChainId());
    },

    async ethCall(tx: EvmTransactionRequest): Promise<EvmSimulationResult> {
      try {
        const response = await publicClient.call({
          to: requireAddress(tx.to),
          data: requireHexBytes(tx.data),
          value: tx.valueWei,
          account: senderAddress ?? undefined,
        });
        return { ok: true, returnData: response.data ?? "0x" };
      } catch (cause) {
        if (cause instanceof Error) {
          const reason = revertReasonFrom(cause);
          if (reason !== null) return { ok: false, revertReason: reason };
        }
        throw new Error(`evm eth_call failed: ${describeCause(cause)}`);
      }
    },

    async estimateGas(tx: EvmTransactionRequest): Promise<bigint> {
      return readOrThrow("gas estimation", () =>
        publicClient.estimateGas({
          to: requireAddress(tx.to),
          data: requireHexBytes(tx.data),
          value: tx.valueWei,
          account: senderAddress ?? undefined,
        }),
      );
    },

    async getGasPriceWei(): Promise<bigint> {
      return readOrThrow("gas price read", () => publicClient.getGasPrice());
    },

    async sendTransaction(tx: EvmTransactionWithFees): Promise<{ readonly txHash: string }> {
      if (walletClient === null) {
        throw new Error("evm submission requires a configured local signing account");
      }
      const txHash = await readOrThrow("broadcast", () =>
        walletClient.sendTransaction({
          to: requireAddress(tx.to),
          data: requireHexBytes(tx.data),
          value: tx.valueWei,
          nonce: tx.nonce,
          gas: tx.gasLimit,
          gasPrice: tx.gasPriceWei,
        }),
      );
      return { txHash };
    },

    async getPendingTransactionCount(ownerAddress: string): Promise<number> {
      return readOrThrow("pending nonce read", () =>
        publicClient.getTransactionCount({
          address: requireAddress(ownerAddress),
          blockTag: "pending",
        }),
      );
    },

    async readErc20Allowance(token: string, owner: string, spender: string): Promise<bigint> {
      return readOrThrow("allowance read", () =>
        publicClient.readContract({
          address: requireAddress(token),
          abi: erc20Abi,
          functionName: "allowance",
          args: [requireAddress(owner), requireAddress(spender)],
        }),
      );
    },

    async readErc20Balance(token: string, owner: string): Promise<bigint> {
      return readOrThrow("token balance read", () =>
        publicClient.readContract({
          address: requireAddress(token),
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [requireAddress(owner)],
        }),
      );
    },

    async readErc20Decimals(token: string): Promise<number> {
      const decimals = await readOrThrow("token decimals read", () =>
        publicClient.readContract({
          address: requireAddress(token),
          abi: erc20Abi,
          functionName: "decimals",
        }),
      );
      if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 36) {
        throw new Error("evm token decimals read returned an unusable value");
      }
      return decimals;
    },

    async readNativeBalance(owner: string): Promise<bigint> {
      return readOrThrow("native balance read", () =>
        publicClient.getBalance({ address: requireAddress(owner) }),
      );
    },

    async readPoolSlot0(poolAddress: string): Promise<EvmPoolSlot0> {
      const slot0 = await readOrThrow("pool slot0 read", () =>
        publicClient.readContract({
          address: requireAddress(poolAddress),
          abi: POOL_SLOT0_ABI,
          functionName: "slot0",
        }),
      );
      return { sqrtPriceX96: slot0[0], tick: slot0[1] };
    },

    async readPoolMeta(poolAddress: string): Promise<EvmPoolMeta> {
      const pool = requireAddress(poolAddress);
      const [token0, token1, fee, tickSpacing] = await readOrThrow("pool metadata read", () =>
        Promise.all([
          publicClient.readContract({
            address: pool,
            abi: POOL_META_ABI,
            functionName: "token0",
          }),
          publicClient.readContract({
            address: pool,
            abi: POOL_META_ABI,
            functionName: "token1",
          }),
          publicClient.readContract({
            address: pool,
            abi: POOL_META_ABI,
            functionName: "fee",
          }),
          publicClient.readContract({
            address: pool,
            abi: POOL_META_ABI,
            functionName: "tickSpacing",
          }),
        ]),
      );
      return { token0, token1, fee: Number(fee), tickSpacing: Number(tickSpacing) };
    },

    async readFactoryPool(
      factoryAddress: string,
      token0: string,
      token1: string,
      fee: number,
    ): Promise<string> {
      return readOrThrow("factory pool read", () =>
        publicClient.readContract({
          address: requireAddress(factoryAddress),
          abi: FACTORY_ABI,
          functionName: "getPool",
          args: [requireAddress(token0), requireAddress(token1), fee],
        }),
      );
    },

    async readNpmPosition(npmAddress: string, tokenId: bigint): Promise<EvmNpmPositionState> {
      const position = await readOrThrow("position read", () =>
        publicClient.readContract({
          address: requireAddress(npmAddress),
          abi: NPM_POSITIONS_ABI,
          functionName: "positions",
          args: [tokenId],
        }),
      );
      return {
        token0: position[2],
        token1: position[3],
        fee: Number(position[4]),
        tickLower: Number(position[5]),
        tickUpper: Number(position[6]),
        liquidity: position[7],
        tokensOwed0: position[10],
        tokensOwed1: position[11],
      };
    },

    async readNpmOwner(npmAddress: string, tokenId: bigint): Promise<string> {
      return readOrThrow("position owner read", () =>
        publicClient.readContract({
          address: requireAddress(npmAddress),
          abi: NPM_OWNER_ABI,
          functionName: "ownerOf",
          args: [tokenId],
        }),
      );
    },

    async readNpmOwnerStatus(
      npmAddress: string,
      tokenId: bigint,
    ): Promise<"owned" | "missing" | "unknown"> {
      try {
        await publicClient.readContract({
          address: requireAddress(npmAddress),
          abi: NPM_OWNER_ABI,
          functionName: "ownerOf",
          args: [tokenId],
        });
        return "owned";
      } catch (cause) {
        return ownerStatusFromError(cause);
      }
    },

    async waitForReceipt(txHash: string, hint?: EvmReceiptReplacementHint): Promise<EvmTxReceipt> {
      const hash = requireHexBytes(txHash);
      let replacement: ReplacementReturnType<typeof chainDefinition> | undefined;
      const baseParameters = {
        hash,
        confirmations: 1 as const,
        timeout: RECEIPT_TIMEOUT_MS,
        onReplaced: (event: ReplacementReturnType<typeof chainDefinition>) => {
          replacement = event;
        },
      };
      const parameters =
        hint === undefined
          ? baseParameters
          : {
              ...baseParameters,
              replacement: {
                from: requireAddress(hint.from),
                nonce: hint.nonce,
                to: requireAddress(hint.to),
                input: requireHexBytes(hint.input),
                value: hint.valueWei,
              },
            };
      const receipt = await readOrThrow("receipt wait", () =>
        publicClient.waitForTransactionReceipt(parameters),
      );
      // A repriced/re-broadcast replacement carries the same calldata and its
      // receipt IS this call's receipt; a cancel or a different call means the
      // awaited transaction never executed, so never book it.
      const mappedReceipt: EvmTxReceipt = {
        status: receipt.status,
        transactionHash: receipt.transactionHash,
        gasUsed: receipt.gasUsed,
        effectiveGasPriceWei: receipt.effectiveGasPrice,
        // OP-stack receipts carry `l1Fee`; other chains' receipts have no field.
        l1FeeWei: "l1Fee" in receipt ? (receipt.l1Fee ?? null) : null,
        blockNumber: receipt.blockNumber,
        logs: receipt.logs.map((log) => ({
          address: log.address,
          topics: log.topics,
          data: log.data,
        })),
      };
      const rejected = replacementRejection(replacement);
      if (rejected !== null) {
        throw new EvmReplacementRejectedError(rejected, mappedReceipt);
      }
      return mappedReceipt;
    },
  };
}
