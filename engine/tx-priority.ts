import {
  ComputeBudgetProgram,
  PublicKey,
  TransactionInstruction,
  type AccountMeta,
  type VersionedMessage,
} from "@solana/web3.js";
import type { JsonValue } from "./types.js";
import { clampedPriorityFeeKernel } from "./blood-policy-kernels.js";

/** Default hard cap on total priority fee per transaction: 0.0001 SOL. */
const DEFAULT_MAX_PRIORITY_FEE_LAMPORTS = 100_000;
/** Default per-CU priority fee price: 0 = no priority-fee instruction added. */
const DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS = 0;
/** Solana's maximum transaction compute-unit limit; the conservative cap basis. */
export const MAX_TRANSACTION_COMPUTE_UNITS = 1_400_000;
/** Jito's read-only non-signer marker pubkey that opts a tx out of fronting. */
export const JITO_DONTFRONT_PUBKEY = new PublicKey("jitodontfront111111111111111111111111111111");
/** ComputeBudget instruction discriminant for SetComputeUnitLimit. */
const SET_COMPUTE_UNIT_LIMIT_DISCRIMINANT = 2;
/** Default TTL for the dynamic priority-fee estimate. */
const DEFAULT_PRIORITY_FEE_CACHE_TTL_MS = 10_000;
/** Default wall-clock timeout for one priority-fee RPC round trip. */
const PRIORITY_FEE_RPC_TIMEOUT_MS = 5_000;

interface CappedPriorityFeeParams {
  readonly computeUnitLimit: number;
  readonly microLamports: number;
  readonly maxFeeLamports?: number;
  readonly isExit?: boolean;
  readonly exitMicroLamports?: number;
}

function boundedPositiveInteger(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  const floored = Math.floor(value);
  if (floored <= 0) return null;
  return Math.min(floored, Number.MAX_SAFE_INTEGER);
}

function effectiveMicroLamports(params: CappedPriorityFeeParams): number | null {
  const exitFee = boundedPositiveInteger(params.exitMicroLamports);
  const useExitFee = params.isExit === true && exitFee !== null;
  return useExitFee ? exitFee : boundedPositiveInteger(params.microLamports);
}

/**
 * Compute the capped per-CU price (micro-lamports) such that the worst-case
 * transaction fee `computeUnitLimit * price / 1_000_000` never exceeds
 * `maxFeeLamports`. Returns 0 when priority fees are disabled, invalid, or the
 * cap leaves no room for a positive price.
 */
export function cappedPriorityFeeMicroLamports(params: CappedPriorityFeeParams): number | bigint {
  const computeUnitLimit = boundedPositiveInteger(params.computeUnitLimit);
  const maxFeeLamports = boundedPositiveInteger(
    params.maxFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS,
  );
  const requested = effectiveMicroLamports(params);
  if (computeUnitLimit === null || maxFeeLamports === null || requested === null) return 0;
  const allowed = (BigInt(maxFeeLamports) * 1_000_000n) / BigInt(computeUnitLimit);
  const requestedBig = BigInt(requested);
  const clamped = requestedBig < allowed ? requestedBig : allowed;
  if (clamped <= 0n) return 0;
  return clamped <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(clamped) : clamped;
}

/**
 * Build the optional ComputeBudget setComputeUnitPrice instruction for a live
 * transaction. Returns an empty array when the effective fee is zero/invalid,
 * so the default (`PRIORITY_FEE_MICRO_LAMPORTS=0`) adds no instructions at all.
 * The requested price is always clamped to the hard `maxFeeLamports` cap.
 */
function buildCappedPriorityFeeInstructions(
  params: CappedPriorityFeeParams,
): TransactionInstruction[] {
  const microLamports = cappedPriorityFeeMicroLamports(params);
  if (microLamports === 0) return [];
  return [ComputeBudgetProgram.setComputeUnitPrice({ microLamports })];
}

/** Inputs for the per-transaction priority-fee selection (legacy + compiled). */
export interface PriorityFeeSelection {
  /** Live RPC estimate; null = no valid estimate (use the static policy). */
  readonly dynamicMicroLamports: number | null;
  /** Configured base price per CU. */
  readonly microLamports: number;
  /** Configured EXIT price per CU (wins over `microLamports` for exits). */
  readonly exitMicroLamports: number;
  readonly maxFeeLamports: number;
  /** True for a position close: the exit-specific static price applies. */
  readonly isExit?: boolean;
}

/**
 * The ONE priority-fee instruction a transaction gets. The legacy instruction
 * path and the compiled (versioned) message path both call this, so a cached
 * dynamic estimate is applied identically to legacy and v0 transactions — a
 * static-price-only early return would silently skip the estimate on every
 * Jupiter/swap v0 message.
 *
 * A dynamic estimate (including a valid ZERO) always wins. A dynamic ZERO
 * returns an explicit zero-price instruction: both consumers REPLACE any
 * transaction-supplied `SetComputeUnitPrice` with it, so a previous nonzero
 * price cannot stay active when the estimate (or the lamport cap) says zero.
 * Without the explicit instruction the prior price would survive silently.
 * The static path keeps its disabled semantics: a zero static price adds no
 * instruction and leaves the transaction unchanged.
 */
export function selectedPriorityFeeInstruction(
  computeUnitLimit: number,
  selection: PriorityFeeSelection,
): TransactionInstruction | undefined {
  if (selection.dynamicMicroLamports !== null) {
    const capped = buildCappedPriorityFeeInstructions({
      computeUnitLimit,
      microLamports: selection.dynamicMicroLamports,
      maxFeeLamports: selection.maxFeeLamports,
    });
    return capped[0] ?? ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 0 });
  }
  if (selection.microLamports <= 0 && selection.exitMicroLamports <= 0) return undefined;
  return buildCappedPriorityFeeInstructions({
    computeUnitLimit,
    microLamports: selection.microLamports,
    maxFeeLamports: selection.maxFeeLamports,
    isExit: selection.isExit === true,
    exitMicroLamports: selection.exitMicroLamports,
  })[0];
}

/**
 * Cache transition for the adapter's dynamic-fee slot after one estimator run.
 *
 * Returns the price to cache, or null when the estimate must be RETIRED: a
 * provider failure or a `static-fallback` estimate means the RPC cannot price
 * the current market, so the configured static policy (including the
 * exit-specific price) takes over again instead of freezing a stale estimate
 * forever. A valid ZERO estimate is kept — it is a real "pay nothing" reading,
 * not a missing one.
 */
export function nextDynamicPriorityFeeRaw(
  estimate: { readonly source: string; readonly rawMicroLamports: number } | null | undefined,
): number | null {
  if (estimate === null || estimate === undefined) return null;
  if (estimate.source === "static-fallback") return null;
  if (!Number.isFinite(estimate.rawMicroLamports)) return null;
  const raw = Math.round(estimate.rawMicroLamports);
  return Number.isFinite(raw) && raw >= 0 ? raw : null;
}

/**
 * Append the Jito don't-front read-only non-signer account marker to an
 * instruction when enabled. Pure: never mutates the input instruction and
 * never duplicates the marker if it is already present. Returns the original
 * instruction when disabled or already marked.
 */
export function appendJitoDontFrontAccount(
  instruction: TransactionInstruction,
  enabled: boolean,
): TransactionInstruction {
  if (!enabled) return instruction;
  const alreadyPresent = instruction.keys.some((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY));
  if (alreadyPresent) return instruction;
  const marker: AccountMeta = {
    pubkey: JITO_DONTFRONT_PUBKEY,
    isSigner: false,
    isWritable: false,
  };
  return new TransactionInstruction({
    programId: instruction.programId,
    keys: [...instruction.keys, marker],
    data: instruction.data,
  });
}

/**
 * Conservative compute-unit limit for an instruction list: the LARGEST explicit
 * ComputeBudget limit found, or Solana's transaction maximum when absent.
 *
 * Why not the smallest: the fee must be priced against the WORST-CASE CU the
 * transaction can consume, so a larger explicit limit must win. If a compiled
 * list carries more than one SetComputeUnitLimit (Agave rejects that as a
 * duplicate instruction, so a well-formed transaction never does), the maximum
 * is still the only safe pricing basis.
 */
export function resolveComputeUnitLimit(
  instructions: ReadonlyArray<TransactionInstruction>,
): number {
  return scanComputeUnitLimits(instructions).conservativeLimit;
}

/** One scan of every explicit ComputeBudget limit. */
interface ComputeUnitLimitScan {
  /** Every decodable SetComputeUnitLimit value, in instruction order. */
  readonly limits: ReadonlyArray<number>;
  /**
   * Last explicit limit as scanned (0 preserved), or null when none was set.
   * Diagnostics only — this is NOT a runtime-effective budget: a compiled
   * transaction with two limits is invalid, and the runtime default for an
   * absent limit depends on the instruction mix.
   */
  readonly lastLimit: number | null;
  /** Conservative pricing cap: the LARGEST explicit limit (tx max if none). */
  readonly conservativeLimit: number;
}

function scannedLimit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(MAX_TRANSACTION_COMPUTE_UNITS, Math.max(0, Math.floor(value)));
}

function conservativeLimitOf(value: number): number {
  // An explicit 0 is not a usable pricing basis (it would allow unlimited
  // micro-lamports per CU): fall back to the transaction maximum.
  return value <= 0 ? MAX_TRANSACTION_COMPUTE_UNITS : value;
}

function scanFromLimits(limits: ReadonlyArray<number>): ComputeUnitLimitScan {
  if (limits.length === 0) {
    return { limits: [], lastLimit: null, conservativeLimit: MAX_TRANSACTION_COMPUTE_UNITS };
  }
  const bounded = limits.map(scannedLimit);
  return {
    limits: bounded,
    lastLimit: bounded[bounded.length - 1] ?? null,
    conservativeLimit: Math.max(...bounded.map(conservativeLimitOf)),
  };
}

/** Decode the u32 units out of a raw SetComputeUnitLimit instruction payload. */
export function decodeSetComputeUnitLimitData(data: Uint8Array): number | null {
  if (data.length < 5) return null;
  if (data[0] !== SET_COMPUTE_UNIT_LIMIT_DISCRIMINANT) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  return view.getUint32(1, true);
}

/**
 * Scan an instruction list (legacy `Transaction.instructions`) for every
 * explicit compute-unit limit. Malformed/foreign instructions are ignored.
 */
export function scanComputeUnitLimits(
  instructions: ReadonlyArray<TransactionInstruction>,
): ComputeUnitLimitScan {
  const limits: number[] = [];
  for (const instruction of instructions) {
    if (!instruction.programId.equals(ComputeBudgetProgram.programId)) continue;
    const units = decodeSetComputeUnitLimitData(instruction.data);
    if (units !== null) limits.push(units);
  }
  return scanFromLimits(limits);
}

/** Last explicit CU limit from a legacy instruction list (diagnostics only). */
export function resolveLastComputeUnitLimit(
  instructions: ReadonlyArray<TransactionInstruction>,
): number | null {
  return scanComputeUnitLimits(instructions).lastLimit;
}

/**
 * Scan a COMPILED message (legacy, v0, or v1) for every explicit compute-unit
 * limit, so callers that only hold signed/serialized bytes can price fees
 * without re-decoding instructions into `TransactionInstruction`s.
 *
 * v1 messages express the budget in `transactionConfig` instead of compute
 * budget instructions; that value is appended as the last scanned limit. Program
 * ids are static account keys — ComputeBudget can never live in an address
 * lookup table — so `staticAccountKeys[programIdIndex]` resolves it.
 */
export function scanMessageComputeUnitLimits(message: VersionedMessage): ComputeUnitLimitScan {
  const limits: number[] = [];
  for (const instruction of message.compiledInstructions) {
    const programId = message.staticAccountKeys[instruction.programIdIndex];
    if (programId === undefined || !programId.equals(ComputeBudgetProgram.programId)) continue;
    const units = decodeSetComputeUnitLimitData(instruction.data);
    if (units !== null) limits.push(units);
  }
  if (message.version === 1) {
    const configured = message.transactionConfig.computeUnitLimit;
    if (configured !== null && Number.isFinite(configured) && configured >= 0) {
      limits.push(configured);
    }
  }
  return scanFromLimits(limits);
}

/** Conservative CU cap from a compiled message (largest explicit limit). */
export function resolveComputeUnitLimitFromMessage(message: VersionedMessage): number {
  return scanMessageComputeUnitLimits(message).conservativeLimit;
}

/** Last explicit CU limit from a compiled message (diagnostics only). */
export function resolveLastComputeUnitLimitFromMessage(message: VersionedMessage): number | null {
  return scanMessageComputeUnitLimits(message).lastLimit;
}

// ─── Dynamic priority-fee estimator (10s TTL) ────────────────────────────────
//
// Two keyless-compatible providers share one seam:
// - portable JSON-RPC `getRecentPrioritizationFees` (any Solana RPC), sampled
//   into a p75/p90 percentile;
// - Helius `getPriorityFeeEstimate` (higher quality when the URL is Helius).
// Every estimate is clamped by the SAME `MAX_PRIORITY_FEE_LAMPORTS` ceiling as
// the static path, cached for 10s (priority-fee markets move on slot timescales,
// not per transaction), and degraded to the configured static price on ANY RPC
// error — a fee market outage must never block execution.

/** Named provider choice; "auto" detects Helius from the RPC URL. */
type PriorityFeeProvider = "auto" | "helius" | "portable";

/** One JSON-RPC request the estimator needs performed. */
export interface PriorityFeeRpcRequest {
  readonly url: string;
  readonly method: string;
  readonly params: ReadonlyArray<JsonValue>;
  readonly timeoutMs: number;
}

/** Injectable JSON-RPC transport. Returns the `result` member of the envelope. */
export type PriorityFeeRpcFetcher = (request: PriorityFeeRpcRequest) => Promise<JsonValue>;

function isJsonObject(
  value: JsonValue | undefined,
): value is { readonly [key: string]: JsonValue } {
  return (
    value !== null &&
    value !== undefined &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function jsonNumber(value: JsonValue | undefined): number | null {
  if (Object.prototype.toString.call(value) !== "[object Number]") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Default transport: POST a JSON-RPC envelope and surface `result`/`error`. */
export async function defaultPriorityFeeRpcFetcher(
  request: PriorityFeeRpcRequest,
): Promise<JsonValue> {
  const response = await fetch(request.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: request.method,
      params: request.params,
    }),
    signal: AbortSignal.timeout(request.timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`priority-fee RPC HTTP ${response.status}`);
  }
  // SAFETY: JSON-RPC replies are JSON by contract; malformed bodies are rejected
  // by the envelope validation below rather than trusted.
  const body = (await response.json()) as JsonValue;
  if (!isJsonObject(body)) throw new Error("priority-fee RPC returned a non-object envelope");
  if (body.error !== undefined && body.error !== null) {
    throw new Error("priority-fee RPC returned an error envelope");
  }
  return body.result ?? null;
}

/**
 * Linear-interpolated percentile of prioritization-fee samples (micro-lamports
 * per CU). Non-finite/negative samples are ignored; empty input returns null —
 * never a fabricated zero.
 */
export function prioritizationFeePercentile(
  samples: ReadonlyArray<number>,
  percentile: number,
): number | null {
  const usable = samples
    .filter((sample) => Number.isFinite(sample) && sample >= 0)
    .sort((a, b) => a - b);
  if (usable.length === 0) return null;
  if (usable.length === 1) return usable[0] ?? null;
  const clamped = Math.min(100, Math.max(0, percentile));
  const position = (clamped / 100) * (usable.length - 1);
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lower = usable[lowerIndex] ?? 0;
  const upper = usable[upperIndex] ?? lower;
  return lower + (upper - lower) * (position - lowerIndex);
}

interface CachedPriorityFeeEstimate {
  readonly rawMicroLamports: number;
  readonly source: "helius" | "percentile";
  readonly sampleCount: number;
  readonly expiresAtMs: number;
}

const priorityFeeEstimateCache = new Map<string, CachedPriorityFeeEstimate>();

/** Test/maintenance hook; production callers rely on the 10s TTL. */
export function clearDynamicPriorityFeeCache(): void {
  priorityFeeEstimateCache.clear();
}

/** Current number of cached estimate entries (bounded; diagnostics/tests). */
export function dynamicPriorityFeeCacheSize(): number {
  return priorityFeeEstimateCache.size;
}

/** Full estimator inputs; every config value arrives as a plain number. */
interface DynamicPriorityFeeParams {
  readonly rpcUrl: string;
  /** Required for the lamport cap: worst-case CU the price will apply to. */
  readonly computeUnitLimit: number;
  readonly maxFeeLamports?: number;
  /** Static configured price used on RPC failure (default: fees disabled). */
  readonly fallbackMicroLamports?: number;
  readonly percentile?: 75 | 90;
  readonly provider?: PriorityFeeProvider;
  readonly accountKeys?: ReadonlyArray<string>;
  readonly ttlMs?: number;
  readonly nowMs?: number;
  readonly fetchImpl?: PriorityFeeRpcFetcher;
}

/** Detailed estimate (source, sample count, clamp provenance) for diagnostics. */
export interface DynamicPriorityFeeEstimate {
  /** Clamped per-CU price; 0 means "do not add an instruction". */
  readonly microLamports: number | bigint;
  /** Provider price before the lamport cap. */
  readonly rawMicroLamports: number;
  readonly source: "helius" | "percentile" | "static-fallback";
  readonly clamped: boolean;
  readonly sampleCount: number;
  readonly cacheHit: boolean;
  readonly fallbackReason: string | null;
}

function resolveProvider(
  rpcUrl: string,
  provider: PriorityFeeProvider | undefined,
): "helius" | "portable" {
  if (provider === "helius") return "helius";
  if (provider === "portable") return "portable";
  return /helius/i.test(rpcUrl) ? "helius" : "portable";
}

/**
 * Helius REQUEST enum values are PascalCase (`High`, `VeryHigh`); lowercase
 * values are rejected by the API. Response `priorityFeeLevels` keys are
 * lowercase, which is why `heliusLevelKey` below stays lowercase.
 */
function heliusPriorityLevel(percentile: number): "High" | "VeryHigh" {
  return percentile >= 85 ? "VeryHigh" : "High";
}

function heliusLevelKey(percentile: number): string {
  if (percentile <= 25) return "low";
  if (percentile <= 50) return "medium";
  if (percentile <= 80) return "high";
  return "veryHigh";
}

function estimateCacheKey(
  params: DynamicPriorityFeeParams,
  provider: "helius" | "portable",
): string {
  const percentile = params.percentile ?? 75;
  const accounts = [...(params.accountKeys ?? [])].sort().join(",");
  return `${provider}|${params.rpcUrl}|${percentile}|${accounts}`;
}

/** Upper bound on distinct cached estimate keys (one per account-set/rpc/percentile). */
const PRIORITY_FEE_CACHE_MAX_ENTRIES = 256;

function storeEstimate(
  key: string,
  raw: RawPriorityFeeEstimate,
  nowMs: number,
  ttlMs: number,
): void {
  // Prune logically expired entries on every insertion: they are otherwise
  // only dropped when their own key is queried again, so a long-running process
  // would accumulate one-off account-set keys forever.
  for (const [existingKey, entry] of priorityFeeEstimateCache) {
    if (entry.expiresAtMs <= nowMs) priorityFeeEstimateCache.delete(existingKey);
  }
  while (priorityFeeEstimateCache.size >= PRIORITY_FEE_CACHE_MAX_ENTRIES) {
    const oldest = priorityFeeEstimateCache.keys().next();
    if (oldest.done === true) break;
    priorityFeeEstimateCache.delete(oldest.value);
  }
  priorityFeeEstimateCache.set(key, { ...raw, expiresAtMs: nowMs + ttlMs });
}

function cachedEstimate(key: string, nowMs: number): CachedPriorityFeeEstimate | null {
  const cached = priorityFeeEstimateCache.get(key);
  if (cached === undefined) return null;
  if (cached.expiresAtMs <= nowMs) {
    priorityFeeEstimateCache.delete(key);
    return null;
  }
  return cached;
}

interface RawPriorityFeeEstimate {
  readonly rawMicroLamports: number;
  readonly source: "helius" | "percentile";
  readonly sampleCount: number;
}

function parseHeliusEstimate(result: JsonValue, percentile: number): RawPriorityFeeEstimate | null {
  if (!isJsonObject(result)) return null;
  const levels = result.priorityFeeLevels;
  if (isJsonObject(levels)) {
    const levelValue = jsonNumber(levels[heliusLevelKey(percentile)]);
    if (levelValue !== null && levelValue >= 0) {
      return { rawMicroLamports: levelValue, source: "helius", sampleCount: 0 };
    }
  }
  const estimate = jsonNumber(result.priorityFeeEstimate);
  if (estimate === null || estimate < 0) return null;
  return { rawMicroLamports: estimate, source: "helius", sampleCount: 0 };
}

function percentileFromSamples(
  result: JsonValue,
  percentile: number,
): RawPriorityFeeEstimate | null {
  if (!Array.isArray(result)) return null;
  const samples: number[] = [];
  for (const row of result) {
    if (!isJsonObject(row)) continue;
    const fee = jsonNumber(row.prioritizationFee);
    if (fee !== null) samples.push(fee);
  }
  const value = prioritizationFeePercentile(samples, percentile);
  if (value === null) return null;
  return { rawMicroLamports: value, source: "percentile", sampleCount: samples.length };
}

async function fetchProviderEstimate(
  params: DynamicPriorityFeeParams,
  provider: "helius" | "portable",
  percentile: number,
  fetcher: PriorityFeeRpcFetcher,
): Promise<RawPriorityFeeEstimate | null> {
  const timeoutMs = PRIORITY_FEE_RPC_TIMEOUT_MS;
  if (provider === "helius") {
    const accountKeys = params.accountKeys ?? [];
    const options = {
      priorityLevel: heliusPriorityLevel(percentile),
      includeAllPriorityFeeLevels: true,
    };
    const heliusParams = accountKeys.length > 0 ? { accountKeys, options } : { options };
    const request: PriorityFeeRpcRequest = {
      url: params.rpcUrl,
      method: "getPriorityFeeEstimate",
      params: [heliusParams],
      timeoutMs,
    };
    return parseHeliusEstimate(await fetcher(request), percentile);
  }
  const accountAddresses = params.accountKeys ?? [];
  const request: PriorityFeeRpcRequest = {
    url: params.rpcUrl,
    method: "getRecentPrioritizationFees",
    // Standard JSON-RPC takes the address array directly (max 128 entries).
    // `{ lockedWritableAccounts }` is the web3.js client-side argument shape,
    // not the wire shape — sending it errors and silently disables dynamic
    // account-scoped estimates. The caller canonicalizes/bounds this list, so
    // the request and cache key always describe the same accounts.
    params: accountAddresses.length > 0 ? [accountAddresses] : [],
    timeoutMs,
  };
  return percentileFromSamples(await fetcher(request), percentile);
}

interface ClampedPriorityFee {
  readonly microLamports: number | bigint;
  readonly clamped: boolean;
}

async function clampEstimate(
  rawMicroLamports: number,
  params: DynamicPriorityFeeParams,
): Promise<ClampedPriorityFee> {
  const requested = Math.max(0, Math.round(rawMicroLamports));
  const result = await clampedPriorityFeeKernel({
    computeUnitLimit: params.computeUnitLimit,
    microLamports: requested,
    maxFeeLamports: params.maxFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS,
  });
  const clamped: number | bigint = result.microLamports;
  return { microLamports: clamped, clamped: Number(clamped) < requested };
}

async function fallbackEstimate(
  params: DynamicPriorityFeeParams,
  reason: string,
): Promise<DynamicPriorityFeeEstimate> {
  const fallback = Math.max(
    0,
    Math.floor(params.fallbackMicroLamports ?? DEFAULT_PRIORITY_FEE_MICRO_LAMPORTS),
  );
  const { microLamports, clamped } = await clampEstimate(fallback, params);
  return {
    microLamports,
    rawMicroLamports: fallback,
    source: "static-fallback",
    clamped,
    sampleCount: 0,
    cacheHit: false,
    fallbackReason: reason,
  };
}

async function estimateFromCache(
  cached: CachedPriorityFeeEstimate,
  params: DynamicPriorityFeeParams,
): Promise<DynamicPriorityFeeEstimate> {
  const { microLamports, clamped } = await clampEstimate(cached.rawMicroLamports, params);
  return {
    microLamports,
    rawMicroLamports: cached.rawMicroLamports,
    source: cached.source,
    clamped,
    sampleCount: cached.sampleCount,
    cacheHit: true,
    fallbackReason: null,
  };
}

async function estimateFromRaw(
  raw: RawPriorityFeeEstimate,
  params: DynamicPriorityFeeParams,
): Promise<DynamicPriorityFeeEstimate> {
  const { microLamports, clamped } = await clampEstimate(raw.rawMicroLamports, params);
  return {
    microLamports,
    rawMicroLamports: raw.rawMicroLamports,
    source: raw.source,
    clamped,
    sampleCount: raw.sampleCount,
    cacheHit: false,
    fallbackReason: null,
  };
}

async function resolveWithCache(
  params: DynamicPriorityFeeParams,
  provider: "helius" | "portable",
  percentile: number,
  nowMs: number,
  ttlMs: number,
): Promise<DynamicPriorityFeeEstimate> {
  const key = estimateCacheKey(params, provider);
  const cached = cachedEstimate(key, nowMs);
  if (cached !== null) return await estimateFromCache(cached, params);
  try {
    const raw = await fetchProviderEstimate(
      params,
      provider,
      percentile,
      params.fetchImpl ?? defaultPriorityFeeRpcFetcher,
    );
    if (raw === null) return await fallbackEstimate(params, "no usable samples");
    storeEstimate(key, raw, nowMs, ttlMs);
    return await estimateFromRaw(raw, params);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "priority-fee rpc failed";
    return await fallbackEstimate(params, reason);
  }
}

/**
 * Resolve a dynamic priority-fee estimate with full provenance. RPC failure,
 * a malformed response, or an empty sample set degrades to the configured
 * static price; the result is always clamped by the lamport ceiling.
 *
 * Helius without account keys cannot price a request (it needs either a
 * transaction or account keys), so that shape transparently uses the portable
 * percentile endpoint instead of issuing a doomed call.
 */
/** Standard getRecentPrioritizationFees accepts at most 128 account addresses. */
const PORTABLE_MAX_ACCOUNTS = 128;

/** Deduplicate + sort once so request order and cache key describe one set. */
function canonicalAccountKeys(
  keys: ReadonlyArray<string> | undefined,
  maxCount: number | undefined,
): string[] {
  const unique = [...new Set(keys ?? [])].sort();
  return maxCount === undefined ? unique : unique.slice(0, maxCount);
}

export async function resolveDynamicPriorityFeeEstimate(
  params: DynamicPriorityFeeParams,
): Promise<DynamicPriorityFeeEstimate> {
  if (params.rpcUrl.trim().length === 0) {
    return await fallbackEstimate(params, "no rpc url");
  }
  const nowMs = params.nowMs ?? Date.now();
  const ttlMs = params.ttlMs ?? DEFAULT_PRIORITY_FEE_CACHE_TTL_MS;
  const percentile = params.percentile ?? 75;
  const provider = resolveProvider(params.rpcUrl, params.provider);
  const effectiveProvider =
    provider === "helius" && (params.accountKeys ?? []).length === 0 ? "portable" : provider;
  // Canonicalize and bound the accounts ONCE so the RPC request and the cache
  // key always describe the same selected set. Truncating only at request time
  // let a reversed >128-key list reuse another subset's cached estimate.
  const accountKeys = canonicalAccountKeys(
    params.accountKeys,
    effectiveProvider === "portable" ? PORTABLE_MAX_ACCOUNTS : undefined,
  );
  return resolveWithCache({ ...params, accountKeys }, effectiveProvider, percentile, nowMs, ttlMs);
}

/**
 * Convenience wrapper: the clamped per-CU micro-lamport price (or 0 when the
 * static fallback is 0 / the cap leaves no room). Callers that need provenance
 * use `resolveDynamicPriorityFeeEstimate` directly.
 */
export async function estimateDynamicPriorityFeeMicroLamports(
  params: DynamicPriorityFeeParams,
): Promise<number | bigint> {
  const estimate = await resolveDynamicPriorityFeeEstimate(params);
  return estimate.microLamports;
}

export interface TxGuardConfig {
  readonly priorityFeeMicroLamports: number;
  readonly exitPriorityFeeMicroLamports: number;
  readonly maxPriorityFeeLamports: number;
  readonly jitoDontFrontEnabled: boolean;
  readonly outboundGuardsEnabled: boolean;
}

/** Resolve the outbound guard config (exported for the wiring tests). */
export function resolveTxGuardConfig(config: {
  readonly priorityFeeMicroLamports?: number;
  readonly exitPriorityFeeMicroLamports?: number;
  readonly maxPriorityFeeLamports?: number;
  readonly jitoDontFrontEnabled?: boolean;
  readonly dynamicPriorityFeeEnabled?: boolean;
}): TxGuardConfig {
  const priorityFeeMicroLamports = config.priorityFeeMicroLamports ?? 0;
  const exitPriorityFeeMicroLamports = config.exitPriorityFeeMicroLamports ?? 0;
  const maxPriorityFeeLamports = config.maxPriorityFeeLamports ?? DEFAULT_MAX_PRIORITY_FEE_LAMPORTS;
  const jitoDontFrontEnabled = config.jitoDontFrontEnabled === true;
  const dynamicPriorityFeeEnabled = config.dynamicPriorityFeeEnabled === true;
  return {
    priorityFeeMicroLamports,
    exitPriorityFeeMicroLamports,
    maxPriorityFeeLamports,
    jitoDontFrontEnabled,
    // The dynamic estimator adds a ComputeBudget instruction on its own, so
    // the outbound guard pass must run even when both static prices are 0.
    outboundGuardsEnabled:
      priorityFeeMicroLamports > 0 ||
      exitPriorityFeeMicroLamports > 0 ||
      jitoDontFrontEnabled ||
      dynamicPriorityFeeEnabled,
  };
}
