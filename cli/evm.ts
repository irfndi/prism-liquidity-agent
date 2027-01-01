import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { Command } from "commander";
import * as Effect from "effect/Effect";
import { EVM_BASE_BSC_CHAINS } from "../engine/chains/evm-base-bsc.js";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { createDatabase } from "../engine/db.js";
import {
  EVM_CANARY_PROTOCOL_BY_CHAIN,
  createEvmCanaryLedger,
  readEvmCanaryLedgerSnapshotReadOnly,
  summarizeEvmCanaryDay,
  type EvmCanaryChain,
  type EvmCanaryDailyCaps,
  type EvmCanaryTradeRecord,
} from "../engine/evm-canary-ledger.js";
import { evmCanaryCapsFromConfig, type EvmCanaryCapsView } from "../engine/evm-canary-status.js";
import { loadEvmLocalAccount, resolveEffectiveEvmWallet } from "../engine/evm-wallet-keystore.js";
import {
  EVM_LIVE_DEFAULT_MAX_GAS_USD,
  EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
  EVM_LIVE_HARD_MAX_SIZE_USD,
  EVM_LIVE_SETTLEMENT_TOKENS,
  createSequentialNonceManager,
} from "../engine/venues/evm-live-guardrails.js";
import { dryRunMicroCanaryOpen } from "../engine/venues/evm-clmm-live.js";
import type {
  EvmMicroCanaryDryRunResult,
  EvmMicroCanaryDryRunSuccess,
} from "../engine/venues/evm-clmm-result.js";
import type { EvmMicroCanaryDryRunInput } from "../engine/venues/evm-clmm-live.js";
import { utcDayStartMs } from "../engine/venues/evm-canary-lane.js";
import { EVM_CLMM_CHAINS } from "../engine/venues/evm-clmm-paper-eval.js";
import {
  EVM_DISCOVERY_DEFAULT_THRESHOLDS,
  fetchEvmPoolDiscovery,
  fetchEvmPoolOhlcv,
  fetchEvmTokenDecimals,
  type EvmDiscoveryOhlcvTimeframe,
  type EvmDiscoveryRankedCandidate,
  type EvmDiscoveryReport,
  type EvmDiscoveryThresholds,
} from "../engine/venues/evm-pool-discovery.js";
import type { EvmCanaryPolicy } from "../engine/venues/evm-canary-decision.js";
import {
  evaluateEvmPaperShadow,
  type EvmPaperShadowEvaluation,
  type EvmPaperShadowObservation,
  type EvmPaperShadowPool,
} from "../engine/venues/evm-paper-shadow.js";
import { EVM_CLMM_CONTRACTS, createViemEvmExecutionPort } from "../engine/venues/evm-viem-port.js";

/**
 * `prism evm status|dry-run` — read-only Base (Uniswap V3) / BSC (PancakeSwap
 * V3) micro-canary surface.
 *
 * Neither command signs, approves or broadcasts: `status` reads balances and
 * `dry-run` runs the shared executor plan through `eth_call` /
 * `eth_estimateGas`. RPC URLs are env-only and are never printed (they can
 * embed provider API keys); only the env key name is shown.
 *
 * With `--json` every failure is machine-readable on stdout, never a bare
 * `Error:` line: pre-flight rejections emit `{ ok: false, error: { code,
 * message } }` and executor plan rejections emit the executor's own failure
 * envelope. Exit code 1 in every failure case.
 */

type EvmChainKey = EvmCanaryChain;

interface EvmCommandOptions {
  readonly chain?: string | undefined;
  readonly json?: boolean | undefined;
}

interface EvmDryRunOptions extends EvmCommandOptions {
  readonly pool?: string | undefined;
  readonly size?: string | undefined;
  readonly lowerDrop?: string | undefined;
  readonly upperDrop?: string | undefined;
  readonly nativePriceUsd?: string | undefined;
  readonly maxGasUsd?: string | undefined;
}

type EvmErrorCode =
  | "invalid_chain"
  | "invalid_pool"
  | "wallet_missing"
  | "rpc_missing"
  | "invalid_option"
  | "not_found"
  | "not_pending"
  | "ambiguous_broadcast"
  | "needs_force"
  | "position_exists"
  | "owner_unknown"
  | "ledger_unavailable"
  | "discovery_unavailable"
  | "evm_error";

interface EvmErrorEnvelope {
  readonly ok: false;
  readonly error: { readonly code: EvmErrorCode; readonly message: string };
}

interface ChainStatus {
  readonly chain: EvmChainKey;
  readonly chainId: number;
  readonly label: string;
  readonly rpc: { readonly configured: boolean; readonly envKey: string };
  readonly native: { readonly symbol: string; readonly wei: string | null };
  readonly settlement: {
    readonly symbol: string;
    readonly address: string;
    readonly decimals: number;
    readonly atomic: string | null;
  };
  readonly funding: { readonly ready: boolean } | null;
  /** Pending nonce read without reserving it; null when the read failed. */
  readonly nextNonce: number | null;
  readonly readError: string | null;
}

interface StatusWallet {
  readonly address: `0x${string}` | "";
  /** Where the address came from; null when no wallet exists at all. */
  readonly source: "env" | "keystore" | null;
  readonly signerReady: boolean;
  readonly signerSource: "env" | "keystore" | null;
  readonly signerError: string | null;
}

interface EvmStatusPayload {
  readonly ok: boolean;
  readonly wallet: StatusWallet;
  readonly caps: {
    readonly maxEntryUsd: number;
    readonly maxOpenPositions: number;
    readonly defaultMaxGasUsd: number;
  };
  readonly chains: ReadonlyArray<ChainStatus>;
}

const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const MISSING_WALLET_MESSAGE =
  "No EVM wallet found. Run 'prism wallet generate --chain evm' first, or set EVM_PRIVATE_KEY.";

/** The single JSON error shape both commands use; the text path stays on stderr. */
function emitEvmError(json: boolean, code: EvmErrorCode, message: string): void {
  if (json) {
    const envelope: EvmErrorEnvelope = { ok: false, error: { code, message } };
    console.log(JSON.stringify(envelope, null, 2));
    return;
  }
  console.error(`Error: ${message}`);
}

function parseChain(raw: string | undefined): EvmChainKey | null {
  const value = (raw ?? "base").trim().toLowerCase();
  if (value === "base" || value === "bsc") return value;
  return null;
}

function parseEvmAddress(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  return EVM_ADDRESS_RE.test(value) ? value : null;
}

interface NumericOption {
  readonly ok: true;
  readonly value: number;
}

type NumericOptionResult = NumericOption | { readonly ok: false; readonly message: string };

/**
 * Resolve a numeric option WITHOUT collapsing a malformed value into the
 * default: `--size abc` must fail, not silently become $20.
 */
function numericOption(
  raw: string | undefined,
  flag: string,
  fallback: number,
): NumericOptionResult {
  if (raw === undefined) return { ok: true, value: fallback };
  return parseNumericValue(raw, flag);
}

/** Resolve an optional numeric option; an absent flag stays null. */
function optionalNumericOption(
  raw: string | undefined,
  flag: string,
): NumericOptionResult | { readonly ok: true; readonly value: null } {
  if (raw === undefined) return { ok: true, value: null };
  return parseNumericValue(raw, flag);
}

function parseNumericValue(raw: string, flag: string): NumericOptionResult {
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (trimmed.length === 0 || !Number.isFinite(value)) {
    return { ok: false, message: `${flag} must be a finite number (received "${raw}")` };
  }
  return { ok: true, value };
}

function formatUnits(value: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const fraction = value % base;
  if (fraction === 0n) return whole.toString();
  const padded = fraction.toString().padStart(decimals, "0").replace(/0+$/u, "");
  return `${whole.toString()}.${padded}`;
}

function rpcUrlFor(chain: EvmChainKey) {
  const envKey = EVM_BASE_BSC_CHAINS[chain].rpcEnvKey;
  const raw = process.env[envKey]?.trim() ?? "";
  return { envKey, url: raw.length === 0 ? null : raw };
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "unknown error";
}

function capsView() {
  return {
    maxEntryUsd: EVM_LIVE_HARD_MAX_SIZE_USD,
    maxOpenPositions: EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
    defaultMaxGasUsd: EVM_LIVE_DEFAULT_MAX_GAS_USD,
  };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

type StatusWalletResolution =
  | { readonly ok: true; readonly wallet: StatusWallet }
  | { readonly ok: false; readonly message: string };

function resolveStatusWallet(): StatusWalletResolution {
  const effective = resolveEffectiveEvmWallet();
  if (effective === null) return { ok: false, message: MISSING_WALLET_MESSAGE };
  if (effective.error !== undefined) return { ok: false, message: effective.error };
  if (effective.address === "") return { ok: false, message: MISSING_WALLET_MESSAGE };
  const signer = loadEvmLocalAccount({ live: true });
  return {
    ok: true,
    wallet: {
      address: effective.address,
      source: effective.source,
      signerReady: signer.ok,
      signerSource: signer.ok ? signer.source : null,
      signerError: signer.ok ? null : signer.error,
    },
  };
}

async function readChainStatus(chain: EvmChainKey, ownerAddress: string): Promise<ChainStatus> {
  const descriptor = EVM_BASE_BSC_CHAINS[chain];
  const rpc = rpcUrlFor(chain);
  const base: ChainStatus = {
    chain,
    chainId: descriptor.eip155ChainId,
    label: descriptor.label,
    rpc: { configured: rpc.url !== null, envKey: rpc.envKey },
    native: { symbol: descriptor.nativeAsset.symbol, wei: null },
    settlement: {
      symbol: descriptor.settlementToken.symbol,
      address: descriptor.settlementToken.address,
      decimals: descriptor.settlementToken.decimals,
      atomic: null,
    },
    funding: null,
    nextNonce: null,
    readError: null,
  };
  if (rpc.url === null) return base;
  try {
    const port = createViemEvmExecutionPort({ chain, rpcUrl: rpc.url });
    // `submitted: false` reads the pending nonce WITHOUT reserving it, so a
    // status probe can never advance (or desynchronize) the live nonce lane.
    const nonceManager = createSequentialNonceManager({
      chainId: descriptor.eip155ChainId,
      ownerAddress,
      port,
    });
    const [chainId, nativeWei, atomic, nextNonce] = await Promise.all([
      port.getChainId(),
      port.readNativeBalance(ownerAddress),
      port.readErc20Balance(descriptor.settlementToken.address, ownerAddress),
      nonceManager.withNextNonce(async (nonce) => ({ submitted: false, result: nonce })),
    ]);
    if (chainId !== descriptor.eip155ChainId) {
      return { ...base, readError: `chain id mismatch (expected ${descriptor.eip155ChainId})` };
    }
    const capAtomic =
      BigInt(EVM_LIVE_HARD_MAX_SIZE_USD) * 10n ** BigInt(descriptor.settlementToken.decimals);
    return {
      ...base,
      native: { symbol: descriptor.nativeAsset.symbol, wei: nativeWei.toString() },
      settlement: { ...base.settlement, atomic: atomic.toString() },
      funding: { ready: atomic >= capAtomic && nativeWei > 0n },
      nextNonce,
    };
  } catch (cause) {
    return { ...base, readError: errorText(cause) };
  }
}

async function readChainStatuses(
  chains: ReadonlyArray<EvmChainKey>,
  ownerAddress: string,
): Promise<ReadonlyArray<ChainStatus>> {
  const statuses: ChainStatus[] = [];
  for (const chain of chains) {
    statuses.push(await readChainStatus(chain, ownerAddress));
  }
  return statuses;
}

function printChainHuman(status: ChainStatus): void {
  console.log("");
  console.log(`${status.label} (chain id ${status.chainId})`);
  console.log(
    `  RPC: ${status.rpc.configured ? `configured (${status.rpc.envKey}; URL redacted)` : `not configured — set ${status.rpc.envKey}`}`,
  );
  console.log(`  Position manager: ${EVM_CLMM_CONTRACTS[status.chain].nonfungiblePositionManager}`);
  if (status.readError !== null) {
    console.log(`  Read failed: ${status.readError}`);
    return;
  }
  if (status.native.wei === null) return;
  console.log(`  ${status.native.symbol} balance: ${formatUnits(BigInt(status.native.wei), 18)}`);
  console.log(
    `  ${status.settlement.symbol} balance: ${formatUnits(BigInt(status.settlement.atomic ?? "0"), status.settlement.decimals)}`,
  );
  if (status.nextNonce !== null) console.log(`  Next nonce: ${status.nextNonce}`);
  if (status.funding !== null) {
    console.log(
      status.funding.ready
        ? `  Funding: READY (settlement covers the $${EVM_LIVE_HARD_MAX_SIZE_USD} cap and gas is funded)`
        : `  Funding: NOT ready (settlement >= $${EVM_LIVE_HARD_MAX_SIZE_USD} and native gas are both required)`,
    );
  }
}

function keySourceText(source: StatusWallet["source"]): string {
  if (source === null) return "none";
  return source === "env" ? "EVM_PRIVATE_KEY" : "evm-wallet.json keystore";
}

function printStatusHuman(payload: EvmStatusPayload): void {
  console.log("EVM wallet");
  console.log(`  Address: ${payload.wallet.address === "" ? "none" : payload.wallet.address}`);
  console.log(`  Key source: ${keySourceText(payload.wallet.source)}`);
  console.log(
    payload.wallet.signerReady
      ? `  Signer: ready (${payload.wallet.signerSource === "env" ? "EVM_PRIVATE_KEY" : "keystore"})`
      : `  Signer: NOT ready — ${payload.wallet.signerError ?? "unknown error"}`,
  );
  console.log(
    `Micro-canary caps: $${payload.caps.maxEntryUsd} max entry, ${payload.caps.maxOpenPositions} open position, $${payload.caps.defaultMaxGasUsd} default gas cap`,
  );
  for (const status of payload.chains) printChainHuman(status);
}

function statusFailed(payload: EvmStatusPayload): boolean {
  return !payload.wallet.signerReady || payload.chains.some((chain) => chain.readError !== null);
}

function reportMissingWallet(options: EvmCommandOptions, message: string): void {
  if (options.json === true) {
    // Both contracts on purpose: the error envelope names the failure code and
    // the wallet block reports `source: null` (no invented keystore).
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: { code: "wallet_missing", message },
          wallet: {
            address: "",
            source: null,
            signerReady: false,
            signerSource: null,
            signerError: message,
          },
          caps: capsView(),
          chains: [],
        },
        null,
        2,
      ),
    );
    return;
  }
  console.error(`Error: ${message}`);
}

/** `null` means the failure was already reported on the right channel. */
async function readStatusesOrReport(
  options: EvmCommandOptions,
  chains: ReadonlyArray<EvmChainKey>,
  ownerAddress: string,
): Promise<ReadonlyArray<ChainStatus> | null> {
  try {
    return await readChainStatuses(chains, ownerAddress);
  } catch (cause) {
    emitEvmError(options.json === true, "evm_error", errorText(cause));
    process.exitCode = 1;
    return null;
  }
}

function emitStatus(options: EvmCommandOptions, payload: EvmStatusPayload): void {
  if (options.json === true) {
    console.log(JSON.stringify({ ...payload, ok: !statusFailed(payload) }, null, 2));
    return;
  }
  printStatusHuman(payload);
  if (!payload.wallet.signerReady) console.error(`\nSigner: ${payload.wallet.signerError ?? ""}`);
}

async function evmStatus(options: EvmCommandOptions): Promise<void> {
  const requested = options.chain === undefined ? null : parseChain(options.chain);
  if (options.chain !== undefined && requested === null) {
    emitEvmError(
      options.json === true,
      "invalid_chain",
      `Unknown chain '${options.chain}'. Use 'base' or 'bsc'.`,
    );
    process.exitCode = 1;
    return;
  }
  const resolution = resolveStatusWallet();
  if (!resolution.ok) {
    reportMissingWallet(options, resolution.message);
    process.exitCode = 1;
    return;
  }
  const chains: ReadonlyArray<EvmChainKey> = requested === null ? ["base", "bsc"] : [requested];
  const statuses = await readStatusesOrReport(options, chains, resolution.wallet.address);
  if (statuses === null) return;
  const payload: EvmStatusPayload = {
    ok: true,
    wallet: resolution.wallet,
    caps: capsView(),
    chains: statuses,
  };
  emitStatus(options, payload);
  if (statusFailed(payload)) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// dry-run
// ---------------------------------------------------------------------------

interface ResolvedDryRun {
  readonly chain: EvmChainKey;
  readonly poolAddress: string;
  readonly ownerAddress: `0x${string}`;
  readonly rpcUrl: string;
  readonly sizeUsd: number;
  readonly lowerDropPct: number;
  readonly upperDropPct: number;
  readonly nativePriceUsd: number | null;
  readonly maxGasUsd: number;
}

type DryRunResolution =
  | { readonly ok: true; readonly value: ResolvedDryRun }
  | { readonly ok: false; readonly code: EvmErrorCode; readonly message: string };

interface DryRunTarget {
  readonly chain: EvmChainKey;
  readonly poolAddress: string;
}

interface DryRunAccount {
  readonly ownerAddress: `0x${string}`;
  readonly rpcUrl: string;
}

type DryRunTargetResolution =
  | { readonly ok: true; readonly value: DryRunTarget }
  | { readonly ok: false; readonly code: EvmErrorCode; readonly message: string };

type DryRunAccountResolution =
  | { readonly ok: true; readonly value: DryRunAccount }
  | { readonly ok: false; readonly code: EvmErrorCode; readonly message: string };

/** Pure input validation: chain and pool shape, before touching the environment. */
function resolveDryRunTarget(options: EvmDryRunOptions): DryRunTargetResolution {
  const chain = options.chain === undefined ? null : parseChain(options.chain);
  if (chain === null) {
    return {
      ok: false,
      code: "invalid_chain",
      message: "--chain must be 'base' or 'bsc'.",
    };
  }
  const poolAddress = parseEvmAddress(options.pool);
  if (poolAddress === null) {
    return {
      ok: false,
      code: "invalid_pool",
      message: "--pool must be a 0x-prefixed 20-byte EVM address.",
    };
  }
  return { ok: true, value: { chain, poolAddress } };
}

function resolveDryRunAccount(chain: EvmChainKey): DryRunAccountResolution {
  const effective = resolveEffectiveEvmWallet();
  if (effective === null || effective.error !== undefined || effective.address === "") {
    return {
      ok: false,
      code: "wallet_missing",
      message: effective?.error ?? MISSING_WALLET_MESSAGE,
    };
  }
  const rpc = rpcUrlFor(chain);
  if (rpc.url === null) {
    return {
      ok: false,
      code: "rpc_missing",
      message: `${rpc.envKey} is not configured; dry-run needs a read-only RPC endpoint.`,
    };
  }
  return { ok: true, value: { ownerAddress: effective.address, rpcUrl: rpc.url } };
}

function resolveNumericDryRunOptions(options: EvmDryRunOptions):
  | {
      readonly ok: true;
      readonly sizeUsd: number;
      readonly lowerDropPct: number;
      readonly upperDropPct: number;
      readonly nativePriceUsd: number | null;
      readonly maxGasUsd: number;
    }
  | { readonly ok: false; readonly code: EvmErrorCode; readonly message: string } {
  const size = numericOption(options.size, "--size", EVM_LIVE_HARD_MAX_SIZE_USD);
  if (!size.ok) return { ok: false, code: "invalid_option", message: size.message };
  const lower = numericOption(options.lowerDrop, "--lower-drop", 0.25);
  if (!lower.ok) return { ok: false, code: "invalid_option", message: lower.message };
  const upper = numericOption(options.upperDrop, "--upper-drop", 0.01);
  if (!upper.ok) return { ok: false, code: "invalid_option", message: upper.message };
  const nativePrice = optionalNumericOption(options.nativePriceUsd, "--native-price-usd");
  if (!nativePrice.ok) return { ok: false, code: "invalid_option", message: nativePrice.message };
  const maxGas = numericOption(options.maxGasUsd, "--max-gas-usd", EVM_LIVE_DEFAULT_MAX_GAS_USD);
  if (!maxGas.ok) return { ok: false, code: "invalid_option", message: maxGas.message };
  return {
    ok: true,
    sizeUsd: size.value,
    lowerDropPct: lower.value,
    upperDropPct: upper.value,
    nativePriceUsd: nativePrice.value,
    maxGasUsd: maxGas.value,
  };
}

function resolveDryRun(options: EvmDryRunOptions): DryRunResolution {
  const target = resolveDryRunTarget(options);
  if (!target.ok) return target;
  // Validate every supplied numeric option BEFORE reading the environment: a
  // malformed flag must never be masked by (or mask) a missing RPC/wallet.
  const numbers = resolveNumericDryRunOptions(options);
  if (!numbers.ok) return numbers;
  const account = resolveDryRunAccount(target.value.chain);
  if (!account.ok) return account;
  return { ok: true, value: { ...target.value, ...account.value, ...numbers } };
}

function dryRunInput(
  request: ResolvedDryRun,
  port: ReturnType<typeof createViemEvmExecutionPort>,
): EvmMicroCanaryDryRunInput {
  return {
    chain: request.chain,
    // The dry-run simulates the lane at its hard ceilings; the lane's enable
    // flag is a separate, operator-owned config surface.
    enabled: true,
    poolAddress: request.poolAddress,
    ownerAddress: request.ownerAddress,
    sizeUsd: request.sizeUsd,
    openPositions: 0,
    lowerDropPct: request.lowerDropPct,
    upperDropPct: request.upperDropPct,
    nativePriceUsd: request.nativePriceUsd,
    configMaxSizeUsd: EVM_LIVE_HARD_MAX_SIZE_USD,
    configMaxOpenPositions: EVM_LIVE_HARD_MAX_OPEN_POSITIONS,
    maxGasUsd: request.maxGasUsd,
    port,
  };
}

function printDryRunHuman(result: EvmMicroCanaryDryRunSuccess): void {
  console.log(`Dry run (no signature, no broadcast): ${result.chain} chain id ${result.chainId}`);
  console.log(
    `  Pool: ${result.poolAddress} (fee ${result.pool.fee}, tick spacing ${result.pool.tickSpacing})`,
  );
  console.log(`  Tokens: token0 ${result.pool.token0} / token1 ${result.pool.token1}`);
  console.log(
    `  Settlement: ${result.settlementToken.symbol} ${result.settlementToken.address} (quote is ${result.quoteIsToken0 ? "token0" : "token1"})`,
  );
  console.log(`  Active tick: ${result.currentTick} (sqrtPriceX96 ${result.sqrtPriceX96})`);
  console.log(
    `  Single-sided band: [${result.ticks.tickLower}, ${result.ticks.tickUpper}] — zero entry swap`,
  );
  console.log(
    `  Deposit: $${result.sizeUsd} = ${result.quoteAmountAtomic} atomic ${result.settlementToken.symbol}`,
  );
  console.log(
    `  Balances: ${result.settlementToken.symbol} ${result.quoteBalanceAtomic} atomic, native ${result.gas.nativeBalanceWei} wei`,
  );
  console.log(`  Current allowance: ${result.allowanceAtomic} atomic`);
  console.log(
    result.approvalPlan.steps.length === 0
      ? "  Approve plan: none (allowance already covers the deposit)"
      : `  Approve plan: ${result.approvalPlan.steps.map((step) => `${step.kind}=${step.amountAtomic}`).join(", ")}${result.approvalPlan.zeroResetRequired ? " (USDT zero-reset first)" : ""}`,
  );
  if (result.gas.approvalSimulationDeferred) {
    console.log("  Approve simulation: deferred until the zero-reset lands");
  }
  if (result.gas.mintSimulationDeferred) {
    console.log("  Mint simulation: deferred until the exact approval lands");
  }
  const usd = (value: number | null) => (value === null ? "unknown" : `$${value.toFixed(6)}`);
  console.log(
    `  Gas: approvals ${usd(result.gas.approvalUsd)}, mint ${usd(result.gas.mintUsd)}, total ${usd(result.gas.totalUsd)}`,
  );
  console.log(
    `  Guard: ${result.gasCapEvaluated ? "pass (caps + measured gas)" : "pass (caps; gas cap deferred to execution)"} — max $${result.guard.effectiveMaxSizeUsd}, ${result.guard.effectiveMaxOpenPositions} open position, gas cap $${result.guard.maxGasUsd}`,
  );
  for (const warning of result.warnings) console.log(`  Warning: ${warning}`);
}

// ---------------------------------------------------------------------------
// lane status (read-only)
// ---------------------------------------------------------------------------

interface EvmLanePositionView {
  readonly tradeId: string;
  readonly status: EvmCanaryTradeRecord["status"];
  readonly tokenId: string | null;
  readonly poolAddress: string;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
  readonly depositedUsd: number;
  readonly liveNetPnlUsd: number | null;
  readonly liveGasUsd: number | null;
  readonly openTxHash: string | null;
  readonly closeTxHash: string | null;
  /** Pending with no tokenId and no mint hash: needs `prism evm lane resolve`. */
  readonly needsResolution: boolean;
}

interface EvmLaneStatusPayload {
  readonly ok: boolean;
  readonly paperTrading: boolean;
  readonly enabled: boolean;
  readonly chain: EvmChainKey;
  readonly chainId: number;
  readonly protocol: string;
  readonly pools: ReadonlyArray<string>;
  readonly caps: EvmCanaryCapsView;
  readonly today: {
    readonly entries: number;
    readonly gasUsd: number | null;
    readonly realizedLossUsd: number | null;
  };
  readonly positions: {
    readonly open: ReadonlyArray<EvmLanePositionView>;
    readonly pending: ReadonlyArray<EvmLanePositionView>;
  };
  /** Exits stay sovereign even when entries are paused/disabled. */
  readonly exitState: "active" | "idle";
  readonly strandedPendingCount: number;
  readonly readiness: {
    readonly rpcConfigured: boolean;
    readonly rpcEnvKey: string;
    readonly signerReady: boolean;
    readonly signerSource: "env" | "keystore" | null;
    readonly signerAddress: string | null;
    readonly signerError: string | null;
    readonly nativePriceUsd: number;
    readonly dbPath: string;
    readonly ledgerTablePresent: boolean;
    readonly ledgerError: string | null;
  };
  readonly blockers: ReadonlyArray<string>;
  readonly nextEligibleAtMs: number | null;
}

function lanePositionView(trade: EvmCanaryTradeRecord): EvmLanePositionView {
  return {
    tradeId: trade.tradeId,
    status: trade.status,
    tokenId: trade.tokenId,
    poolAddress: trade.poolAddress,
    openedAtMs: trade.openedAtMs,
    closedAtMs: trade.closedAtMs,
    depositedUsd: trade.depositedUsd,
    liveNetPnlUsd: trade.liveNetPnlUsd,
    liveGasUsd: trade.liveGasUsd,
    openTxHash: trade.openTxHash,
    closeTxHash: trade.closeTxHash,
    needsResolution:
      trade.status === "pending" && trade.tokenId === null && trade.openTxHash === null,
  };
}

function latestActivityByPool(
  trades: ReadonlyArray<EvmCanaryTradeRecord>,
): ReadonlyMap<string, number> {
  const activity = new Map<string, number>();
  for (const trade of trades) {
    const at = Math.max(trade.openedAtMs, trade.closedAtMs ?? 0);
    const current = activity.get(trade.poolAddress);
    if (current === undefined || at > current) activity.set(trade.poolAddress, at);
  }
  return activity;
}

function dailyCapBlockers(caps: EvmCanaryDailyCaps, view: EvmCanaryCapsView): string[] {
  const blockers: string[] = [];
  if (caps.entriesToday >= view.maxDailyEntries) blockers.push("daily-entry-cap");
  if (caps.gasUsdToday === null) blockers.push("daily-gas-unknown");
  else if (caps.gasUsdToday + view.maxGasUsd > view.maxDailyGasUsd) {
    blockers.push("daily-gas-cap");
  }
  if (caps.realizedLossUsdToday === null) blockers.push("daily-loss-unknown");
  else {
    const lossBreached =
      view.maxDailyLossUsd === 0
        ? caps.realizedLossUsdToday > 0
        : caps.realizedLossUsdToday >= view.maxDailyLossUsd;
    if (lossBreached) blockers.push("daily-loss-cap");
  }
  return blockers;
}

interface EvmLaneSignerReadiness {
  readonly ready: boolean;
  readonly source: "env" | "keystore" | null;
  readonly address: string | null;
  readonly error: string | null;
}

function resolveLaneSigner(): EvmLaneSignerReadiness {
  const effective = resolveEffectiveEvmWallet();
  if (effective === null || effective.error !== undefined || effective.address === "") {
    return {
      ready: false,
      source: effective?.source ?? null,
      address: null,
      error: effective?.error ?? MISSING_WALLET_MESSAGE,
    };
  }
  try {
    const loaded = loadEvmLocalAccount({ live: true });
    return loaded.ok
      ? { ready: true, source: loaded.source, address: effective.address, error: null }
      : { ready: false, source: effective.source, address: effective.address, error: loaded.error };
  } catch (cause) {
    return {
      ready: false,
      source: effective.source,
      address: effective.address,
      error: errorText(cause),
    };
  }
}

// oxlint-disable-next-line complexity -- straight-line read-model assembly over config, ledger and readiness inputs.
function buildLaneStatus(config: AppConfig, nowMs: number): EvmLaneStatusPayload {
  const chain: EvmChainKey = config.evmLiveChain === "bsc" ? "bsc" : "base";
  const settlement = EVM_LIVE_SETTLEMENT_TOKENS[chain];
  const pools = config.evmLivePools ?? [];
  const capsView = evmCanaryCapsFromConfig(config);
  const signer = resolveLaneSigner();
  const rpc = rpcUrlFor(chain);

  let trades: ReadonlyArray<EvmCanaryTradeRecord> = [];
  let tablePresent = false;
  let ledgerError: string | null = null;
  try {
    const snapshot = readEvmCanaryLedgerSnapshotReadOnly(config.sqliteDbPath, chain);
    trades = snapshot.trades;
    tablePresent = snapshot.tablePresent;
  } catch (cause) {
    ledgerError = errorText(cause);
  }
  const caps = summarizeEvmCanaryDay(trades, utcDayStartMs(nowMs));
  const open = trades.filter((trade) => trade.status === "open").map(lanePositionView);
  const pending = trades.filter((trade) => trade.status === "pending").map(lanePositionView);
  const blockers: string[] = [];
  if (config.paperTrading === true) blockers.push("paper-mode");
  if (config.evmLiveEnabled !== true) blockers.push("lane-disabled");
  if (pools.length === 0) blockers.push("no-pools");
  if (capsView.nativePriceUsd <= 0) blockers.push("native-price-unset");
  if (rpc.url === null) blockers.push("rpc-not-configured");
  if (!signer.ready) blockers.push("signer-not-ready");
  if (ledgerError !== null) blockers.push("ledger-unavailable");
  if (open.length > 0) blockers.push("position-open");
  if (pending.length > 0) blockers.push("pending-recovery");
  if (pending.some((position) => position.needsResolution)) blockers.push("pending-unresolvable");
  if ((open.length > 0 || pending.length > 0) && capsView.nativePriceUsd <= 0) {
    blockers.push("close-blocked-no-price");
  }
  blockers.push(...dailyCapBlockers(caps, capsView));

  const cooldownMs = capsView.entryCooldownMs;
  const activity = latestActivityByPool(trades);
  let nextEligibleAtMs: number | null =
    open.length > 0 || pending.length > 0 || ledgerError !== null ? null : nowMs;
  if (nextEligibleAtMs !== null && pools.length > 0) {
    let earliest: number | null = null;
    for (const pool of pools) {
      const latest = activity.get(pool.toLowerCase());
      const eligibleAt = latest === undefined ? nowMs : latest + cooldownMs;
      if (earliest === null || eligibleAt < earliest) earliest = eligibleAt;
    }
    nextEligibleAtMs = earliest === null ? nowMs : Math.max(nowMs, earliest);
    if (nextEligibleAtMs > nowMs) blockers.push("entry-cooldown");
  }

  const blockable = blockers.some((blocker) => blocker !== "entry-cooldown");
  return {
    ok: ledgerError === null,
    paperTrading: config.paperTrading === true,
    enabled: config.evmLiveEnabled === true,
    chain,
    chainId: settlement.chainId,
    protocol: EVM_CANARY_PROTOCOL_BY_CHAIN[chain],
    pools,
    caps: capsView,
    today: {
      entries: caps.entriesToday,
      gasUsd: caps.gasUsdToday,
      realizedLossUsd: caps.realizedLossUsdToday,
    },
    positions: { open, pending },
    exitState: open.length + pending.length > 0 ? "active" : "idle",
    strandedPendingCount: pending.filter((position) => position.needsResolution).length,
    readiness: {
      rpcConfigured: rpc.url !== null,
      rpcEnvKey: rpc.envKey,
      signerReady: signer.ready,
      signerSource: signer.source,
      signerAddress: signer.address,
      signerError: signer.error,
      nativePriceUsd: capsView.nativePriceUsd,
      dbPath: config.sqliteDbPath,
      ledgerTablePresent: tablePresent,
      ledgerError,
    },
    blockers,
    nextEligibleAtMs: blockable ? null : nextEligibleAtMs,
  };
}

function formatUsd(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(2)}`;
}

function formatTime(ms: number | null): string {
  return ms === null ? "blocked" : new Date(ms).toISOString();
}

// oxlint-disable-next-line complexity -- human report formatting over a fixed payload shape.
function printLaneHuman(payload: EvmLaneStatusPayload): void {
  console.log(
    `EVM micro-canary lane (${payload.chain} chain id ${payload.chainId}, ${payload.protocol})`,
  );
  const entryState = payload.paperTrading
    ? "ENTRIES PAUSED (PAPER_TRADING=true)"
    : payload.enabled
      ? "ENTRIES ENABLED"
      : "ENTRIES DISABLED";
  console.log(
    `  State: ${entryState} | EXITS ${payload.exitState === "active" ? "ACTIVE (sovereign)" : "idle"}`,
  );
  if (payload.exitState === "active") {
    console.log(
      "  Exits: open positions still close on timebox / loss / adverse-side / external vanish",
    );
  }
  console.log(
    `  Pools (${payload.pools.length}): ${payload.pools.length === 0 ? "none — EVM_LIVE_POOLS is empty" : payload.pools.join(", ")}`,
  );
  console.log(
    `  Caps: $${payload.caps.maxSizeUsd} ticket, ${payload.caps.maxOpenPositions} open, $${payload.caps.maxGasUsd} tx gas, ${payload.caps.scanIntervalMs}ms cadence`,
  );
  console.log(
    `  Timeboxes: hold ${payload.caps.maxHoldMs}ms, re-entry cooldown ${payload.caps.entryCooldownMs}ms, exit loss ${(payload.caps.exitLossPct * 100).toFixed(1)}%`,
  );
  console.log(
    `  Today: ${payload.today.entries}/${payload.caps.maxDailyEntries} entries, gas ${formatUsd(payload.today.gasUsd)}/$${payload.caps.maxDailyGasUsd}, realized loss ${formatUsd(payload.today.realizedLossUsd)}/$${payload.caps.maxDailyLossUsd}`,
  );
  console.log(
    `  Readiness: RPC ${payload.readiness.rpcConfigured ? `configured (${payload.readiness.rpcEnvKey}; URL redacted)` : `missing ${payload.readiness.rpcEnvKey}`}, signer ${payload.readiness.signerReady ? "ready" : "NOT ready"}${payload.readiness.signerError === null ? "" : ` (${payload.readiness.signerError})`}, native price ${payload.readiness.nativePriceUsd > 0 ? `$${payload.readiness.nativePriceUsd}` : "unset"}`,
  );
  console.log(
    `  Ledger: ${payload.readiness.dbPath} (${payload.readiness.ledgerTablePresent ? "v67 table present" : "no v67 table"}${payload.readiness.ledgerError === null ? "" : `; ${payload.readiness.ledgerError}`})`,
  );
  console.log(
    `  Positions: open ${payload.positions.open.length}, pending ${payload.positions.pending.length}`,
  );
  for (const position of payload.positions.open) {
    console.log(
      `    - OPEN ${position.tradeId} ${position.poolAddress} tokenId ${position.tokenId ?? "unknown"} deposited ${formatUsd(position.depositedUsd)} gas ${formatUsd(position.liveGasUsd)} tx ${position.openTxHash ?? "unknown"}`,
    );
  }
  for (const position of payload.positions.pending) {
    console.log(
      `    - PENDING ${position.tradeId} ${position.poolAddress} mint ${position.openTxHash ?? "unknown"}${position.needsResolution ? ` — NEEDS RESOLUTION (no mint hash): prism evm lane resolve ${position.tradeId}` : " (recovery blocks new entries)"}`,
    );
  }
  if (payload.strandedPendingCount > 0) {
    console.log(
      `  Stranded pending rows: ${payload.strandedPendingCount} (no tokenId/hash; use 'prism evm lane resolve <tradeId>')`,
    );
  }
  console.log(
    `  Next eligible: ${formatTime(payload.nextEligibleAtMs)}${payload.blockers.length === 0 ? "" : ` | blockers: ${payload.blockers.join(", ")}`}`,
  );
}

async function evmLaneStatus(options: EvmCommandOptions): Promise<void> {
  const json = options.json === true;
  let config: AppConfig;
  try {
    config = await Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    process.exitCode = 1;
    return;
  }
  let payload: EvmLaneStatusPayload;
  try {
    payload = buildLaneStatus(config, Date.now());
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    process.exitCode = 1;
    return;
  }
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    printLaneHuman(payload);
  }
  if (!payload.ok) process.exitCode = 1;
}

interface EvmLaneResolveOptions extends EvmCommandOptions {
  readonly force?: boolean | undefined;
}

interface EvmLaneResolveResult {
  readonly ok: true;
  readonly tradeId: string;
  readonly status: "failed";
  readonly reason: string;
}

/**
 * `prism evm lane resolve <tradeId>` — operator escape hatch for a pending row
 * that cannot recover automatically (no mint hash). It only ever marks a row
 * FAILED, and only after proving no position exists: either nothing was
 * broadcast (no hash, no tokenId), or `ownerOf` structurally reports the token
 * as nonexistent. A recorded mint hash without a tokenId is left untouched
 * (the mint may have landed) — reconcile it on chain first.
 */
// oxlint-disable-next-line complexity -- operator resolve: storage, ownership proof and refusal branches.
async function evmLaneResolve(tradeIdRaw: string, options: EvmLaneResolveOptions): Promise<void> {
  const json = options.json === true;
  const tradeId = tradeIdRaw.trim();
  if (tradeId.length === 0) {
    emitEvmError(json, "invalid_option", "tradeId is required");
    process.exitCode = 1;
    return;
  }
  let config: AppConfig;
  try {
    config = await Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    process.exitCode = 1;
    return;
  }
  if (!existsSync(config.sqliteDbPath)) {
    emitEvmError(json, "ledger_unavailable", `EVM canary ledger not found: ${config.sqliteDbPath}`);
    process.exitCode = 1;
    return;
  }
  let db: Database | null = null;
  try {
    // Resolve writes the ledger, so open through the migrating composition
    // root: a pre-v69 database gains the pre-mint gas column first.
    db = createDatabase(config.sqliteDbPath);
    const ledger = createEvmCanaryLedger(db);
    const trade = await Effect.runPromise(ledger.getEvmCanaryTrade(tradeId));
    if (trade === null) {
      emitEvmError(json, "not_found", `pending trade ${tradeId} was not found`);
      process.exitCode = 1;
      return;
    }
    if (trade.status !== "pending") {
      emitEvmError(
        json,
        "not_pending",
        `trade ${tradeId} is ${trade.status}; only pending rows resolve`,
      );
      process.exitCode = 1;
      return;
    }
    let reason: string;
    if (trade.tokenId !== null) {
      let tokenId: bigint;
      try {
        tokenId = BigInt(trade.tokenId);
      } catch {
        emitEvmError(json, "not_pending", `trade ${tradeId} tokenId is not an integer`);
        process.exitCode = 1;
        return;
      }
      const rpc = rpcUrlFor(trade.chain);
      if (rpc.url === null) {
        emitEvmError(
          json,
          "rpc_missing",
          `${rpc.envKey} is not configured; cannot prove the position is gone`,
        );
        process.exitCode = 1;
        return;
      }
      const port = createViemEvmExecutionPort({ chain: trade.chain, rpcUrl: rpc.url });
      const ownerStatus = await port.readNpmOwnerStatus(
        EVM_CLMM_CONTRACTS[trade.chain].nonfungiblePositionManager,
        tokenId,
      );
      if (ownerStatus === "owned") {
        emitEvmError(
          json,
          "position_exists",
          `token ${trade.tokenId} still has an owner on chain; refusing to mark failed`,
        );
        process.exitCode = 1;
        return;
      }
      if (ownerStatus === "unknown") {
        emitEvmError(
          json,
          "owner_unknown",
          `ownerOf(${trade.tokenId}) could not be decided; refusing to guess`,
        );
        process.exitCode = 1;
        return;
      }
      reason = `ownerOf(${trade.tokenId}) reports the token does not exist`;
    } else if (trade.openTxHash !== null) {
      emitEvmError(
        json,
        "ambiguous_broadcast",
        `trade ${tradeId} recorded mint hash ${trade.openTxHash}; it may have landed. Reconcile that mint on chain before resolving.`,
      );
      process.exitCode = 1;
      return;
    } else if (options.force !== true) {
      // A missing hash is NOT proof that no mint ran: a lost submission
      // response can land. Marking it failed would orphan a live position.
      emitEvmError(
        json,
        "needs_force",
        `trade ${tradeId} has no mint hash or tokenId. The mint may have landed; re-run with --force ONLY after reconciling the wallet/NPM on chain.`,
      );
      process.exitCode = 1;
      return;
    } else {
      reason =
        "operator FORCED resolution of a no-hash pending row. The mint may have landed: reconcile the signer wallet and the NPM positions on chain before relying on this ledger row.";
    }
    await Effect.runPromise(
      ledger.updateEvmCanaryTrade(tradeId, {
        status: "failed",
        depositedUsd: 0,
        notes: `manually resolved${options.force === true ? " (FORCED)" : ""}: ${reason}`,
      }),
    );
    const result: EvmLaneResolveResult = { ok: true, tradeId, status: "failed", reason };
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Resolved ${tradeId} -> failed (${reason}).`);
      console.log("No transaction was signed or broadcast.");
    }
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}

async function evmDryRun(options: EvmDryRunOptions): Promise<void> {
  const json = options.json === true;
  const resolution = resolveDryRun(options);
  if (!resolution.ok) {
    emitEvmError(json, resolution.code, resolution.message);
    process.exitCode = 1;
    return;
  }
  let port: ReturnType<typeof createViemEvmExecutionPort>;
  try {
    port = createViemEvmExecutionPort({
      chain: resolution.value.chain,
      rpcUrl: resolution.value.rpcUrl,
      senderAddress: resolution.value.ownerAddress,
    });
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    process.exitCode = 1;
    return;
  }
  let result: EvmMicroCanaryDryRunResult;
  try {
    result = await dryRunMicroCanaryOpen(dryRunInput(resolution.value, port));
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    process.exitCode = 1;
    return;
  }
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    printDryRunHuman(result);
  } else {
    console.error(`Dry-run rejected at ${result.stage}: ${result.reason}`);
  }
  if (!result.ok) process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// discover + paper-shadow (read-only evidence; never enables live entries)
// ---------------------------------------------------------------------------

interface EvmDiscoverOptions extends EvmCommandOptions {
  readonly limit?: string | undefined;
  readonly minLiquidityUsd?: string | undefined;
  readonly minVolumeUsd?: string | undefined;
}

interface EvmPaperShadowOptions extends EvmDiscoverOptions {
  readonly pools?: string | undefined;
  readonly interval?: string | undefined;
  readonly bars?: string | undefined;
}

interface EvmDiscoverPayload {
  readonly ok: boolean;
  readonly chain: EvmChainKey;
  readonly fetchedAtMs: number;
  readonly thresholds: EvmDiscoveryThresholds;
  readonly sources: EvmDiscoveryReport["sources"];
  readonly candidates: ReadonlyArray<EvmDiscoveryRankedCandidate>;
  readonly allowlistCandidates: ReadonlyArray<string>;
  readonly note: string;
}

const EVM_DISCOVERY_NOTE =
  "read-only discovery — EVM_LIVE_ENABLED is unchanged and EVM_LIVE_POOLS is never written; copy allowlistCandidates into the allowlist yourself";

const EVM_PAPER_SHADOW_NOTE =
  "read-only paper shadow — market data fetched from GeckoTerminal, no signing, no RPC, no ledger write; EVM_LIVE_ENABLED is unchanged";

interface DiscoverArgs {
  readonly chain: EvmChainKey;
  readonly limit: number;
  readonly thresholds: EvmDiscoveryThresholds;
}

type DiscoverArgsResult =
  | { readonly ok: true; readonly value: DiscoverArgs }
  | { readonly ok: false; readonly code: EvmErrorCode; readonly message: string };

function nonNegativeOption(
  raw: string | undefined,
  flag: string,
  fallback: number,
): NumericOptionResult {
  const parsed = numericOption(raw, flag, fallback);
  if (!parsed.ok) return parsed;
  if (parsed.value < 0) return { ok: false, message: `${flag} must be >= 0` };
  return parsed;
}

function positiveIntegerOption(
  raw: string | undefined,
  flag: string,
  fallback: number,
): NumericOptionResult {
  const parsed = numericOption(raw, flag, fallback);
  if (!parsed.ok) return parsed;
  if (!Number.isSafeInteger(parsed.value) || parsed.value < 1) {
    return { ok: false, message: `${flag} must be a positive integer` };
  }
  return parsed;
}

function discoverArgsFrom(options: EvmDiscoverOptions): DiscoverArgsResult {
  const chain = parseChain(options.chain);
  if (chain === null) {
    return {
      ok: false,
      code: "invalid_chain",
      message: `unknown chain "${options.chain ?? ""}" (expected base or bsc)`,
    };
  }
  const limit = positiveIntegerOption(options.limit, "--limit", 10);
  if (!limit.ok) return { ok: false, code: "invalid_option", message: limit.message };
  const minLiquidity = nonNegativeOption(
    options.minLiquidityUsd,
    "--min-liquidity-usd",
    EVM_DISCOVERY_DEFAULT_THRESHOLDS.minLiquidityUsd,
  );
  if (!minLiquidity.ok) {
    return { ok: false, code: "invalid_option", message: minLiquidity.message };
  }
  const minVolume = nonNegativeOption(
    options.minVolumeUsd,
    "--min-volume-usd",
    EVM_DISCOVERY_DEFAULT_THRESHOLDS.minVolume24hUsd,
  );
  if (!minVolume.ok) return { ok: false, code: "invalid_option", message: minVolume.message };
  return {
    ok: true,
    value: {
      chain,
      limit: limit.value,
      thresholds: {
        minLiquidityUsd: minLiquidity.value,
        minVolume24hUsd: minVolume.value,
      },
    },
  };
}

function describeSourceFailures(sources: EvmDiscoveryReport["sources"]): string {
  return sources
    .filter((source) => !source.ok)
    .map((source) => `${source.source}${source.error === null ? "" : ` (${source.error})`}`)
    .join("; ");
}

function printDiscoverHuman(payload: EvmDiscoverPayload): void {
  console.log(`EVM CLMM discovery (${payload.chain}) — read-only, nothing enabled`);
  console.log(
    `  Thresholds: liquidity >= $${payload.thresholds.minLiquidityUsd}, 24h volume >= $${payload.thresholds.minVolume24hUsd}`,
  );
  console.log(
    `  Sources: ${payload.sources.map((source) => `${source.source}=${source.ok ? `${source.candidateCount} candidates` : `failed${source.error === null ? "" : ` (${source.error})`}`}`).join(", ")}`,
  );
  if (payload.candidates.length === 0) {
    console.log("  No candidate survived the allowlist/filter discipline.");
    return;
  }
  for (const candidate of payload.candidates) {
    const fee = candidate.feeTierPct === null ? "fee ?" : `${candidate.feeTierPct}%`;
    const spacing =
      candidate.tickSpacing === null ? "spacing ?" : `spacing ${candidate.tickSpacing}`;
    console.log(
      `  #${candidate.rank} ${candidate.poolAddress} ${candidate.protocol} ${candidate.base.symbol ?? "?"}/${candidate.quote.symbol ?? "?"} quoteIsToken0=${String(candidate.quoteIsToken0)} liquidity=$${candidate.liquidityUsd.toFixed(0)} vol24h=$${candidate.volume24hUsd.toFixed(0)} ${fee} ${spacing} score=${candidate.score}`,
    );
  }
  console.log(`  Allowlist candidates: ${payload.allowlistCandidates.join(",")}`);
  console.log(`  Note: ${payload.note}`);
}

async function evmDiscover(options: EvmDiscoverOptions): Promise<void> {
  const json = options.json === true;
  const args = discoverArgsFrom(options);
  if (!args.ok) {
    emitEvmError(json, args.code, args.message);
    process.exitCode = 1;
    return;
  }
  const report = await fetchEvmPoolDiscovery({
    chain: args.value.chain,
    thresholds: args.value.thresholds,
  });
  if (!report.sources.some((source) => source.ok)) {
    emitEvmError(
      json,
      "discovery_unavailable",
      `no discovery provider responded: ${describeSourceFailures(report.sources) || "unknown error"}`,
    );
    process.exitCode = 1;
    return;
  }
  const candidates = report.ranked.slice(0, args.value.limit);
  const payload: EvmDiscoverPayload = {
    ok: true,
    chain: args.value.chain,
    fetchedAtMs: report.fetchedAtMs,
    thresholds: report.thresholds,
    sources: report.sources,
    candidates,
    allowlistCandidates: candidates.map((candidate) => candidate.poolAddress),
    note: EVM_DISCOVERY_NOTE,
  };
  if (json) console.log(JSON.stringify(payload, null, 2));
  else printDiscoverHuman(payload);
}

interface PreparedPaperPool {
  readonly pool: EvmPaperShadowPool;
  readonly observations: ReadonlyArray<EvmPaperShadowObservation>;
  readonly bars: number;
}

interface SkippedPaperPool {
  readonly poolAddress: string;
  readonly reason: string;
}

interface PaperShadowPrepareContext {
  readonly chain: EvmChainKey;
  readonly interval: EvmDiscoveryOhlcvTimeframe;
  readonly bars: number;
  readonly skipped: SkippedPaperPool[];
}

function settlementPriceUsdFor(candidate: EvmDiscoveryRankedCandidate): number {
  const { basePriceUsd, basePriceSettlement } = candidate;
  if (
    basePriceUsd !== null &&
    basePriceSettlement !== null &&
    basePriceUsd > 0 &&
    basePriceSettlement > 0
  ) {
    const price = basePriceUsd / basePriceSettlement;
    if (Number.isFinite(price) && price > 0) return price;
  }
  return 1;
}

function candidateStaticSkipReason(candidate: EvmDiscoveryRankedCandidate): string | null {
  if (candidate.tickSpacing === null) return "tick-spacing-unknown";
  if (candidate.feeTierPct === null) return "fee-tier-unknown";
  if (candidate.basePriceSettlement === null) return "settlement-price-unknown";
  return null;
}

function paperObservationsFor(
  candidate: EvmDiscoveryRankedCandidate,
  bars: ReadonlyArray<{
    readonly atMs: number;
    readonly closeUsd: number;
    readonly volumeQuote: number;
  }>,
  settlementPriceUsd: number,
): ReadonlyArray<EvmPaperShadowObservation> {
  const observations: EvmPaperShadowObservation[] = [];
  for (const bar of bars) {
    const basePriceSettlement = bar.closeUsd / settlementPriceUsd;
    if (!Number.isFinite(basePriceSettlement) || basePriceSettlement <= 0) continue;
    observations.push({
      atMs: bar.atMs,
      poolAddress: candidate.poolAddress,
      basePriceSettlement,
      volumeUsd: bar.volumeQuote * settlementPriceUsd,
    });
  }
  return observations;
}

async function preparePaperPool(
  candidate: EvmDiscoveryRankedCandidate,
  context: PaperShadowPrepareContext,
): Promise<PreparedPaperPool | null> {
  const skip = (reason: string): null => {
    context.skipped.push({ poolAddress: candidate.poolAddress, reason });
    return null;
  };
  const staticReason = candidateStaticSkipReason(candidate);
  if (staticReason !== null) return skip(staticReason);
  const baseDecimals = await fetchEvmTokenDecimals({
    chain: context.chain,
    tokenAddress: candidate.base.address,
  });
  if (baseDecimals === null) return skip("base-token-decimals-unavailable");
  const series = await fetchEvmPoolOhlcv({
    chain: context.chain,
    poolAddress: candidate.poolAddress,
    timeframe: context.interval,
    limit: context.bars,
  });
  if (series === null || series.bars.length === 0) return skip("ohlcv-unavailable");
  const observations = paperObservationsFor(
    candidate,
    series.bars,
    settlementPriceUsdFor(candidate),
  );
  if (observations.length === 0) return skip("ohlcv-unusable");
  const tickSpacing = candidate.tickSpacing;
  const feeTierPct = candidate.feeTierPct;
  if (tickSpacing === null || feeTierPct === null) return skip("discovery-metadata-missing");
  return {
    pool: {
      poolAddress: candidate.poolAddress,
      chain: context.chain,
      protocol: candidate.protocol,
      quoteIsToken0: candidate.quoteIsToken0,
      baseDecimals,
      settlementDecimals: EVM_LIVE_SETTLEMENT_TOKENS[context.chain].decimals,
      tickSpacing,
      baseSymbol: candidate.base.symbol,
      quoteSymbol: candidate.quote.symbol,
      liquidityUsd: candidate.liquidityUsd,
      volume24hUsd: candidate.volume24hUsd,
      feeTierPct,
    },
    observations,
    bars: series.bars.length,
  };
}

function paperPolicyFromConfig(
  config: AppConfig,
  chain: EvmChainKey,
  pools: ReadonlyArray<string>,
): EvmCanaryPolicy {
  const caps = evmCanaryCapsFromConfig(config);
  return {
    // The paper-shadow decision table ignores the live readiness gates; these
    // mirror config for transparency and never enable a live entry.
    enabled: config.evmLiveEnabled === true,
    paperTrading: config.paperTrading === true,
    chain,
    pools,
    maxSizeUsd: caps.maxSizeUsd,
    maxGasUsd: caps.maxGasUsd,
    maxHoldMs: caps.maxHoldMs,
    entryCooldownMs: caps.entryCooldownMs,
    maxDailyEntries: caps.maxDailyEntries,
    maxDailyLossUsd: caps.maxDailyLossUsd,
    maxDailyGasUsd: caps.maxDailyGasUsd,
    exitLossPct: caps.exitLossPct,
    lowerDropPct: caps.rangeLowerDropPct,
    upperDropPct: caps.rangeUpperDropPct,
    nativePriceUsd: caps.nativePriceUsd,
  };
}

interface EvmPaperShadowPayload {
  readonly ok: boolean;
  readonly chain: EvmChainKey;
  readonly interval: EvmDiscoveryOhlcvTimeframe;
  readonly bars: number;
  readonly discovery: {
    readonly fetchedAtMs: number;
    readonly sources: EvmDiscoveryReport["sources"];
  };
  readonly pools: ReadonlyArray<EvmPaperShadowPool & { readonly bars: number }>;
  readonly skipped: ReadonlyArray<SkippedPaperPool>;
  readonly paperShadow: EvmPaperShadowEvaluation;
  readonly note: string;
}

function usdOrNa(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(4)}`;
}

function printPaperShadowPools(evaluation: Extract<EvmPaperShadowEvaluation, { ok: true }>): void {
  console.log(
    `  Pools: ${evaluation.pools.map((pool) => `#${pool.rank} ${pool.poolAddress}${pool.selected ? ` (${pool.entries} entries)` : " (not selected)"}`).join(", ") || "none"}`,
  );
  console.log(
    `  Totals: ${evaluation.totals.entries} entries, ${evaluation.totals.closed} closed, ${evaluation.totals.wins} wins / ${evaluation.totals.losses} losses, gas $${evaluation.totals.gasUsd.toFixed(4)}, fees ${usdOrNa(evaluation.totals.feesUsd)}, net PnL ${usdOrNa(evaluation.totals.netPnlUsd)}`,
  );
}

function printPaperShadowEntries(
  evaluation: Extract<EvmPaperShadowEvaluation, { ok: true }>,
): void {
  for (const entry of evaluation.entries) {
    console.log(
      `    - ${entry.poolAddress} quoteIsToken0=${String(entry.quoteIsToken0)} ticks [${entry.tickLower},${entry.tickUpper}] entry $${entry.entryPriceSettlement} exit ${entry.exitPriceSettlement === null ? "n/a" : `$${entry.exitPriceSettlement}`} reason ${entry.exitReason ?? "open"} principal ${usdOrNa(entry.principalPnlUsd)} net ${usdOrNa(entry.netPnlUsd)}`,
    );
  }
  if (evaluation.idleCodes.length > 0) {
    console.log(
      `  Idle codes: ${evaluation.idleCodes.map((entry) => `${entry.code}=${entry.count}`).join(", ")}`,
    );
  }
  for (const warning of evaluation.warnings) console.log(`  Warning: ${warning}`);
}

function printPaperShadowHuman(payload: EvmPaperShadowPayload): void {
  console.log(
    `EVM CLMM paper shadow (${payload.chain}, ${payload.interval} bars x${payload.bars})`,
  );
  console.log(`  Note: ${payload.note}`);
  if (payload.skipped.length > 0) {
    console.log(
      `  Skipped: ${payload.skipped.map((entry) => `${entry.poolAddress} (${entry.reason})`).join(", ")}`,
    );
  }
  if (!payload.paperShadow.ok) {
    console.log(
      `  Rejected (${payload.paperShadow.rejection}): ${payload.paperShadow.reasons.join("; ")}`,
    );
    return;
  }
  printPaperShadowPools(payload.paperShadow);
  printPaperShadowEntries(payload.paperShadow);
}

interface PaperCandidateSelection {
  readonly candidates: ReadonlyArray<EvmDiscoveryRankedCandidate>;
  readonly fetchedAtMs: number;
  readonly sources: EvmDiscoveryReport["sources"];
}

async function selectPaperCandidates(
  options: EvmPaperShadowOptions,
  args: DiscoverArgs,
  skipped: SkippedPaperPool[],
): Promise<PaperCandidateSelection | null> {
  const report = await fetchEvmPoolDiscovery({
    chain: args.chain,
    thresholds: args.thresholds,
  });
  if (!report.sources.some((source) => source.ok)) {
    emitEvmError(
      options.json === true,
      "discovery_unavailable",
      `no discovery provider responded: ${describeSourceFailures(report.sources) || "unknown error"}`,
    );
    return null;
  }
  const requested = (options.pools ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  const candidates =
    requested.length === 0
      ? report.ranked.slice(0, args.limit)
      : requested.flatMap((poolAddress) => {
          const match = report.ranked.find((candidate) => candidate.poolAddress === poolAddress);
          if (match === undefined) {
            skipped.push({ poolAddress, reason: "not-in-discovery-ranking" });
            return [];
          }
          return [match];
        });
  return { candidates, fetchedAtMs: report.fetchedAtMs, sources: report.sources };
}

interface PaperShadowRunArgs {
  readonly args: DiscoverArgs;
  readonly interval: EvmDiscoveryOhlcvTimeframe;
  readonly bars: number;
}

type PaperShadowRunArgsResult =
  | { readonly ok: true; readonly value: PaperShadowRunArgs }
  | { readonly ok: false; readonly code: EvmErrorCode; readonly message: string };

function paperShadowRunArgs(options: EvmPaperShadowOptions): PaperShadowRunArgsResult {
  const args = discoverArgsFrom(options);
  if (!args.ok) return args;
  const intervalRaw = (options.interval ?? "hour").trim().toLowerCase();
  if (intervalRaw !== "hour" && intervalRaw !== "day") {
    return { ok: false, code: "invalid_option", message: "--interval must be hour or day" };
  }
  const bars = positiveIntegerOption(options.bars, "--bars", 24);
  if (!bars.ok) return { ok: false, code: "invalid_option", message: bars.message };
  return {
    ok: true,
    value: { args: args.value, interval: intervalRaw, bars: bars.value },
  };
}

async function preparePaperPools(
  candidates: ReadonlyArray<EvmDiscoveryRankedCandidate>,
  context: PaperShadowPrepareContext,
): Promise<ReadonlyArray<PreparedPaperPool>> {
  const prepared: PreparedPaperPool[] = [];
  for (const candidate of candidates) {
    const pool = await preparePaperPool(candidate, context);
    if (pool !== null) prepared.push(pool);
  }
  return prepared;
}

async function loadConfigOrEmit(json: boolean): Promise<AppConfig | null> {
  try {
    return await Effect.runPromise(Effect.provide(ConfigService, ConfigLive));
  } catch (cause) {
    emitEvmError(json, "evm_error", errorText(cause));
    return null;
  }
}

async function evmPaperShadow(options: EvmPaperShadowOptions): Promise<void> {
  const json = options.json === true;
  const runArgs = paperShadowRunArgs(options);
  if (!runArgs.ok) {
    emitEvmError(json, runArgs.code, runArgs.message);
    process.exitCode = 1;
    return;
  }
  const { args, interval, bars } = runArgs.value;
  const skipped: SkippedPaperPool[] = [];
  const selection = await selectPaperCandidates(options, args, skipped);
  if (selection === null) {
    process.exitCode = 1;
    return;
  }
  const config = await loadConfigOrEmit(json);
  if (config === null) {
    process.exitCode = 1;
    return;
  }
  const prepared = await preparePaperPools(selection.candidates, {
    chain: args.chain,
    interval,
    bars,
    skipped,
  });
  if (prepared.length === 0) {
    emitEvmError(
      json,
      "discovery_unavailable",
      `no candidate could be prepared for the paper shadow (${skipped.map((entry) => `${entry.poolAddress}:${entry.reason}`).join(", ") || "empty discovery"})`,
    );
    process.exitCode = 1;
    return;
  }
  const pools = prepared.map((entry) => entry.pool);
  const observations = prepared
    .flatMap((entry) => entry.observations)
    .slice()
    .sort((left, right) => left.atMs - right.atMs);
  const chainGas = EVM_CLMM_CHAINS[args.chain].defaultGasUsd;
  const evaluation = evaluateEvmPaperShadow({
    policy: paperPolicyFromConfig(
      config,
      args.chain,
      pools.map((pool) => pool.poolAddress),
    ),
    pools,
    observations,
    gasUsd: { openUsd: chainGas.mintUsd, closeUsd: chainGas.closeUsd },
  });
  const payload: EvmPaperShadowPayload = {
    ok: evaluation.ok,
    chain: args.chain,
    interval,
    bars,
    discovery: { fetchedAtMs: selection.fetchedAtMs, sources: selection.sources },
    pools: prepared.map((entry) => ({ ...entry.pool, bars: entry.bars })),
    skipped,
    paperShadow: evaluation,
    note: EVM_PAPER_SHADOW_NOTE,
  };
  if (json) console.log(JSON.stringify(payload, null, 2));
  else printPaperShadowHuman(payload);
  if (!evaluation.ok) process.exitCode = 1;
}

export const evmCommand = new Command("evm")
  .description("Inspect and dry-run the Base/BSC EVM CLMM micro-canary executor")
  .addCommand(
    new Command("status")
      .description("Show EVM wallet, RPC and micro-canary funding readiness (read-only)")
      .option("--chain <chain>", "Only this chain: base or bsc")
      .option("--json", "Machine-readable JSON output")
      .action(async (options: EvmCommandOptions) => {
        await evmStatus(options);
      })
      .exitOverride(),
  )
  .addCommand(
    new Command("dry-run")
      .description("Simulate a single-sided micro-canary entry (never signs or broadcasts)")
      // Not `requiredOption`: a missing/invalid flag must produce the JSON
      // error envelope, and commander's own parser write would bypass it.
      .option("--chain <chain>", "Chain: base or bsc")
      .option("--pool <address>", "CLMM pool address (0x...)")
      .option("--size <usd>", `Entry size in USD (default ${EVM_LIVE_HARD_MAX_SIZE_USD})`)
      .option("--lower-drop <pct>", "Far band edge as a drop from spot (default 0.25)")
      .option("--upper-drop <pct>", "Near band edge as a drop from spot (default 0.01)")
      .option("--native-price-usd <usd>", "Native asset USD price for gas pricing (optional)")
      .option("--max-gas-usd <usd>", `Gas cap in USD (default ${EVM_LIVE_DEFAULT_MAX_GAS_USD})`)
      .option("--json", "Machine-readable JSON output")
      .action(async (options: EvmDryRunOptions) => {
        await evmDryRun(options);
      })
      .exitOverride(),
  )
  .addCommand(
    new Command("lane")
      .description("Autonomous EVM micro-canary lane (inspection + operator recovery; never signs)")
      .addCommand(
        new Command("status")
          .description("Show lane readiness, caps and open/pending positions (never signs)")
          .option("--json", "Machine-readable JSON output")
          .action(async (options: EvmCommandOptions) => {
            await evmLaneStatus(options);
          })
          .exitOverride(),
      )
      .addCommand(
        new Command("resolve")
          .description("Mark a pending row FAILED after proving no position exists (never signs)")
          .argument("<tradeId>", "Pending trade id")
          .option(
            "--force",
            "Allow a no-hash pending row after on-chain reconciliation (loud note)",
          )
          .option("--json", "Machine-readable JSON output")
          .action(async (tradeId: string, options: EvmLaneResolveOptions) => {
            await evmLaneResolve(tradeId, options);
          })
          .exitOverride(),
      )
      .exitOverride(),
  )
  .addCommand(
    new Command("discover")
      .description("Read-only Base/BSC CLMM pool discovery + ranking (never enables live entries)")
      .option("--chain <chain>", "Chain: base or bsc (default base)")
      .option("--limit <n>", "Maximum ranked candidates to return (default 10)")
      .option("--min-liquidity-usd <usd>", "Minimum measured pool liquidity in USD")
      .option("--min-volume-usd <usd>", "Minimum measured 24h volume in USD")
      .option("--json", "Machine-readable JSON output")
      .action(async (options: EvmDiscoverOptions) => {
        await evmDiscover(options);
      })
      .exitOverride(),
  )
  .addCommand(
    new Command("paper-shadow")
      .description("Read-only paper-shadow evaluation of the EVM lane over real market data")
      .option("--chain <chain>", "Chain: base or bsc (default base)")
      .option(
        "--pools <addresses>",
        "Comma-separated pool addresses (default: top ranked discovery)",
      )
      .option("--limit <n>", "Top ranked candidates to evaluate (default 3)")
      .option("--interval <hour|day>", "OHLCV bar size (default hour)")
      .option("--bars <n>", "OHLCV bars to evaluate (default 24)")
      .option("--min-liquidity-usd <usd>", "Minimum measured pool liquidity in USD")
      .option("--min-volume-usd <usd>", "Minimum measured 24h volume in USD")
      .option("--json", "Machine-readable JSON output")
      .action(async (options: EvmPaperShadowOptions) => {
        await evmPaperShadow(options);
      })
      .exitOverride(),
  )
  // Subcommands do not inherit the root exitOverride; this makes usage errors
  // throw into the envelope catch in cli/index.ts so `--json` is never bypassed.
  .exitOverride();
