import * as Schema from "effect/Schema";
import { AUTH_QUOTA_QUARANTINE_MS } from "../adapter-retry.js";
import { DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS, parseRpcPoolUrls } from "../config-service.js";
import type { FetchLike } from "../helius-transactions.js";
import { createLogger } from "../logger.js";
import type { JsonValue } from "../types.js";
import { computeWalletTokenDeltasFromBalances, type RawTokenBalanceEntry } from "./dlmm-decode.js";
import type {
  RawInstruction,
  RawWalletTransaction,
  SerializedTokenDelta,
  SignatureRef,
} from "./types.js";

const logger = createLogger("tx-history");

// ─── Production HTTP chain (JSON-RPC + Helius enhanced) ──────────────────────

const SignatureRefJsonSchema = Schema.Struct({
  signature: Schema.String,
  blockTime: Schema.NullOr(Schema.Number),
});
const SignaturesEnvelopeSchema = Schema.Struct({
  result: Schema.Array(SignatureRefJsonSchema),
});

const AccountKeyJsonSchema = Schema.Union([
  Schema.String,
  Schema.Struct({ pubkey: Schema.String }),
]);
type AccountKeyJson = Schema.Schema.Type<typeof AccountKeyJsonSchema>;

const ParsedInstructionObjectSchema = Schema.Struct({
  type: Schema.optional(Schema.String),
  info: Schema.optional(Schema.Struct({ type: Schema.optional(Schema.String) })),
});
const ParsedInstructionJsonSchema = Schema.Union([Schema.String, ParsedInstructionObjectSchema]);
type ParsedInstructionJson = Schema.Schema.Type<typeof ParsedInstructionJsonSchema>;

const RawInstructionJsonSchema = Schema.Struct({
  programId: Schema.String,
  accounts: Schema.optional(Schema.Array(AccountKeyJsonSchema)),
  data: Schema.optional(Schema.String),
  parsed: Schema.optional(ParsedInstructionJsonSchema),
});
type RawInstructionJson = Schema.Schema.Type<typeof RawInstructionJsonSchema>;

const TokenBalanceJsonSchema = Schema.Struct({
  accountIndex: Schema.optional(Schema.Number),
  mint: Schema.String,
  owner: Schema.optional(Schema.String),
  uiTokenAmount: Schema.NullOr(Schema.Struct({ amount: Schema.String, decimals: Schema.Number })),
});

const RawTransactionJsonSchema = Schema.Struct({
  transaction: Schema.Struct({
    message: Schema.Struct({
      instructions: Schema.Array(RawInstructionJsonSchema),
      accountKeys: Schema.optional(Schema.Array(AccountKeyJsonSchema)),
    }),
  }),
  meta: Schema.NullOr(
    Schema.Struct({
      fee: Schema.optional(Schema.Number),
      preBalances: Schema.optional(Schema.Array(Schema.Number)),
      postBalances: Schema.optional(Schema.Array(Schema.Number)),
      // Non-null when the transaction failed on-chain (instructions executed
      // nothing). Carried as Unknown: only null-ness matters here.
      err: Schema.optional(Schema.NullOr(Schema.Unknown)),
      innerInstructions: Schema.optional(
        Schema.NullOr(
          Schema.Array(
            Schema.Struct({
              index: Schema.optional(Schema.Number),
              instructions: Schema.Array(RawInstructionJsonSchema),
            }),
          ),
        ),
      ),
      preTokenBalances: Schema.optional(Schema.NullOr(Schema.Array(TokenBalanceJsonSchema))),
      postTokenBalances: Schema.optional(Schema.NullOr(Schema.Array(TokenBalanceJsonSchema))),
    }),
  ),
  blockTime: Schema.NullOr(Schema.Number),
});
type RawTransactionJson = Schema.Schema.Type<typeof RawTransactionJsonSchema>;

const TransactionEnvelopeSchema = Schema.Struct({
  result: Schema.NullOr(RawTransactionJsonSchema),
});

const TokenSupplyEnvelopeSchema = Schema.Struct({
  result: Schema.Struct({
    value: Schema.Struct({ decimals: Schema.Number }),
  }),
});

const JsonRpcErrorEnvelopeSchema = Schema.Struct({
  error: Schema.NullOr(
    Schema.Struct({ code: Schema.Number, message: Schema.optional(Schema.String) }),
  ),
});

const HttpErrorBodySchema = Schema.Struct({
  message: Schema.optional(Schema.String),
  error: Schema.optional(Schema.NullOr(Schema.Struct({ message: Schema.optional(Schema.String) }))),
});

interface JsonRpcErrorInfo {
  readonly code: number;
  readonly message: string | null;
}

/** JSON-RPC error code + message in a response body, or null when none parses. */
function jsonRpcErrorInfo<T>(body: T): JsonRpcErrorInfo | null {
  try {
    const decoded = Schema.decodeUnknownSync(JsonRpcErrorEnvelopeSchema)(body);
    if (decoded.error === null) return null;
    return { code: decoded.error.code, message: decoded.error.message ?? null };
  } catch {
    return null;
  }
}

function extractHttpErrorDetail(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  try {
    const decoded = Schema.decodeUnknownSync(HttpErrorBodySchema)(JSON.parse(trimmed));
    const nested = decoded.error?.message?.trim() ?? "";
    if (nested !== "") return nested.slice(0, 300);
    const top = decoded.message?.trim() ?? "";
    return top === "" ? null : top.slice(0, 300);
  } catch {
    // Plain-text error body.
    return trimmed.slice(0, 300);
  }
}

/** Best-effort error detail from a non-OK HTTP response body (never throws). */
async function readHttpErrorDetail(response: Response): Promise<string | null> {
  try {
    return extractHttpErrorDetail(await response.text());
  } catch {
    return null;
  }
}

/**
 * Transient node-level JSON-RPC errors (server-error range -32099..-32000,
 * e.g. -32005 node unhealthy, plus -32603 internal error) rotate like a
 * retryable HTTP status. Request-scoped codes (parse errors and invalid
 * params) fail every leg identically and throw immediately. Capability codes
 * (`isEndpointCapabilityJsonRpcCode`) rotate to an untried endpoint without
 * parking the leg:
 *   - -32601 method not found (per-METHOD);
 *   - -32015 transaction version not supported (per-request: the node refused
 *     the requested transaction version, e.g. a v1 tx without
 *     maxSupportedTransactionVersion >= 1). It is explicitly NOT transient —
 *     classifying it in the -32099..-32000 range would park every endpoint
 *     and retry the full budget for one unsupported transaction.
 */
function isTransientJsonRpcErrorCode(code: number): boolean {
  if (code === -32015) return false;
  return code === -32603 || (code <= -32000 && code >= -32099);
}

function isEndpointCapabilityJsonRpcCode(code: number): boolean {
  return code === -32601 || code === -32015;
}

interface MutableRawInstruction {
  programId: string;
  accounts: readonly string[];
  dataBase58?: string;
  parsedType?: string;
}

function accountKeyToString(key: AccountKeyJson): string {
  return Schema.is(Schema.String)(key) ? key : key.pubkey;
}

function parsedTypeOf(parsed: ParsedInstructionJson | undefined): string | undefined {
  if (parsed === undefined) return undefined;
  if (Schema.is(Schema.String)(parsed)) return parsed;
  return parsed.type ?? parsed.info?.type;
}

function instructionFromJson(ix: RawInstructionJson): RawInstruction {
  const instruction: MutableRawInstruction = {
    programId: ix.programId,
    accounts: (ix.accounts ?? []).map(accountKeyToString),
  };
  if (ix.data !== undefined) instruction.dataBase58 = ix.data;
  const parsedType = parsedTypeOf(ix.parsed);
  if (parsedType !== undefined) instruction.parsedType = parsedType;
  return instruction;
}

function instructionsFromJson(list: readonly RawInstructionJson[]): RawInstruction[] {
  return list.map(instructionFromJson);
}

/**
 * Wallet token deltas from a decoded transaction's pre/post balances.
 * `undefined` when the wallet is unknown or the RPC returned neither list
 * (enhanced-path callers supply deltas separately); a one-sided list or
 * malformed wallet entries throw — fail-closed, never a guessed delta.
 */
function knownBalanceList(
  list: readonly RawTokenBalanceEntry[] | null | undefined,
): readonly RawTokenBalanceEntry[] | undefined {
  return list ?? undefined;
}

function tokenDeltasFromMeta(
  raw: RawTransactionJson,
  walletAddress: string | undefined,
): readonly SerializedTokenDelta[] | undefined {
  if (walletAddress === undefined || walletAddress === "") return undefined;
  const pre = knownBalanceList(raw.meta?.preTokenBalances);
  const post = knownBalanceList(raw.meta?.postTokenBalances);
  if (pre === undefined && post === undefined) return undefined;
  if (pre === undefined || post === undefined)
    throw new Error(
      "tx-history RPC getTransaction returned only one of pre/postTokenBalances (malformed meta)",
    );
  return computeWalletTokenDeltasFromBalances(pre, post, walletAddress);
}

/**
 * Normalize a decoded `getTransaction` (jsonParsed) result into the leaf's
 * raw shape: top-level instructions plus every inner-instruction group,
 * flattened in order. Parsed-account objects contribute their `pubkey`.
 * When the wallet is known, keyless token deltas ride along from
 * `meta.preTokenBalances`/`postTokenBalances`.
 */
// oxlint-disable-next-line complexity -- interleaves top-level and inner instruction groups.
export function normalizeDecodedTransaction(
  raw: RawTransactionJson,
  signature: string,
  walletAddress?: string,
): RawWalletTransaction {
  const topLevel = instructionsFromJson(raw.transaction.message.instructions);
  const innerGroups = (raw.meta?.innerInstructions ?? []).map((group) => ({
    index: group.index,
    instructions: instructionsFromJson(group.instructions),
  }));
  // Inner instructions execute WITHIN their parent top-level instruction, so
  // interleave each group immediately after its parent (index = parent top-
  // level index) to preserve Solana execution order. Groups without a valid
  // index fall back to after the top-level list in their original order.
  const instructions: RawInstruction[] = [];
  for (let topIndex = 0; topIndex < topLevel.length; topIndex += 1) {
    const topInstruction = topLevel[topIndex];
    if (topInstruction !== undefined) instructions.push(topInstruction);
    for (const group of innerGroups) {
      if (group.index === topIndex) instructions.push(...group.instructions);
    }
  }
  for (const group of innerGroups) {
    if (
      group.index === undefined ||
      !Number.isInteger(group.index) ||
      group.index < 0 ||
      group.index >= topLevel.length
    ) {
      instructions.push(...group.instructions);
    }
  }
  const transaction: MutableRawWalletTransaction = {
    signature,
    blockTimeSec: raw.blockTime,
    instructions,
  };
  const tokenDeltas = tokenDeltasFromMeta(raw, walletAddress);
  if (tokenDeltas !== undefined) transaction.tokenDeltas = tokenDeltas;
  const native = nativeDeltaFromMeta(raw, walletAddress);
  if (native !== undefined) {
    transaction.nativeDeltaLamports = native.nativeDeltaLamports;
    transaction.feeLamports = native.feeLamports;
  }
  const errValue = raw.meta?.err;
  if (errValue !== undefined) transaction.failed = errValue !== null;
  return transaction;
}

interface MutableRawWalletTransaction {
  signature: string;
  blockTimeSec: number | null;
  instructions: readonly RawInstruction[];
  tokenDeltas?: readonly SerializedTokenDelta[] | undefined;
  nativeDeltaLamports?: string | undefined;
  feeLamports?: string | undefined;
  failed?: boolean | undefined;
}

/**
 * Wallet native-lamport delta from `meta.pre/postBalances` (paired by the
 * wallet's index in `message.accountKeys`) plus the fee the wallet paid
 * (only when it is the fee payer, `accountKeys[0]`). `undefined` when the
 * wallet is unknown, balances are absent/one-sided, or lengths disagree —
 * unknown, never a fabricated zero. Balance values must be safe integers;
 * anything else fails closed to unknown rather than rounding lamports.
 */
function walletAccountIndex(accountKeys: readonly AccountKeyJson[], walletAddress: string): number {
  for (let i = 0; i < accountKeys.length; i++) {
    const key = accountKeys[i];
    if (key !== undefined && accountKeyToString(key) === walletAddress) return i;
  }
  return -1;
}

function lamportsAt(balances: readonly number[], index: number): bigint | null {
  const value = balances[index];
  if (value === undefined || !Number.isSafeInteger(value)) return null;
  return BigInt(value);
}

function walletFeeLamports(fee: number | undefined, walletIndex: number): string {
  if (fee === undefined || walletIndex !== 0) return "0";
  return Number.isSafeInteger(fee) && fee >= 0 ? String(fee) : "0";
}

interface PairedBalances {
  readonly pre: readonly number[];
  readonly post: readonly number[];
}

function pairedBalances(
  meta: RawTransactionJson["meta"],
  accountCount: number,
): PairedBalances | null {
  if (meta === null || meta === undefined) return null;
  const pre = meta.preBalances;
  const post = meta.postBalances;
  if (pre === undefined || post === undefined || pre.length !== post.length) return null;
  if (pre.length !== accountCount) return null;
  return { pre, post };
}

function nativeDeltaFromMeta(
  raw: RawTransactionJson,
  walletAddress: string | undefined,
): { readonly nativeDeltaLamports: string; readonly feeLamports: string } | undefined {
  if (walletAddress === undefined || walletAddress === "") return undefined;
  const accountKeys = raw.transaction.message.accountKeys;
  if (accountKeys === undefined) return undefined;
  const paired = pairedBalances(raw.meta, accountKeys.length);
  if (paired === null || raw.meta === null || raw.meta === undefined) return undefined;
  const walletIndex = walletAccountIndex(accountKeys, walletAddress);
  if (walletIndex < 0) return undefined;
  const preLamports = lamportsAt(paired.pre, walletIndex);
  const postLamports = lamportsAt(paired.post, walletIndex);
  if (preLamports === null || postLamports === null) return undefined;
  return {
    nativeDeltaLamports: (postLamports - preLamports).toString(),
    feeLamports: walletFeeLamports(raw.meta.fee, walletIndex),
  };
}

export function decodeSignaturesEnvelope<T>(raw: T): readonly SignatureRef[] {
  try {
    const decoded = Schema.decodeUnknownSync(SignaturesEnvelopeSchema)(raw);
    return decoded.result.map((ref) => ({ signature: ref.signature, blockTimeSec: ref.blockTime }));
  } catch {
    throw new Error("tx-history RPC getSignaturesForAddress returned an error or malformed body");
  }
}

export function decodeTransactionEnvelope<T>(raw: T): RawTransactionJson | null {
  try {
    return Schema.decodeUnknownSync(TransactionEnvelopeSchema)(raw).result;
  } catch {
    throw new Error("tx-history RPC getTransaction returned an error or malformed body");
  }
}

export function decodeTokenSupplyDecimals<T>(raw: T): number | null {
  try {
    return Schema.decodeUnknownSync(TokenSupplyEnvelopeSchema)(raw).result.value.decimals;
  } catch {
    return null;
  }
}

export type TxHistoryRpcSleep = (ms: number) => Promise<void>;

const defaultRpcSleep: TxHistoryRpcSleep = (ms) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Retry rounds per logical RPC call (1 initial pass + up to 3 retries). A
 * round tries each pool endpoint at most once, so a single-endpoint pool
 * keeps the historic 4-attempt shape and a multi-endpoint pool attempts at
 * most `TX_HISTORY_RPC_MAX_ATTEMPTS × endpoints` requests before throwing.
 */
export const TX_HISTORY_RPC_MAX_ATTEMPTS = 4;
const TX_HISTORY_RPC_RETRY_AFTER_CAP_MS = 30_000;
/** Exponential fallback delays for rounds 1..3 when no Retry-After applies. */
const TX_HISTORY_RPC_BACKOFF_MS: readonly number[] = [250, 1_000, 4_000];

interface RpcEndpointState {
  readonly url: string;
  /** Wall-clock ms until this leg is skipped again (429/5xx parking). */
  parkedUntilMs: number;
  /**
   * Wall-clock ms until this leg's auth/quota quarantine expires (0 = none).
   * Distinct from `parkedUntilMs`: a short rate-limit parking on another leg
   * is a retryable alternative even while this one is auth-quarantined.
   */
  authQuarantinedUntilMs: number;
  /**
   * Wall-clock ms until this leg is deprioritized for `getTransaction`
   * (retention-shallow: returned JSON-RPC `result: null` for a signature a
   * sibling endpoint served with a real transaction). Soft only: the leg is
   * still used when no other eligible leg remains.
   */
  transactionShallowUntilMs: number;
}

export interface RpcEndpointPool {
  readonly endpoints: readonly RpcEndpointState[];
  cursor: number;
  /** Pool-wide minimum start-to-start interval between RPC requests (ms). */
  readonly minIntervalMs: number;
  /** Virtual-clock earliest next dispatch (pacing). */
  nextRequestAtMs: number;
  /** Serializes logical RPC calls on this pool so requests never overlap. */
  requestTail: Promise<void>;
}

/**
 * Canonicalize an explicit RPC URL list through `parseRpcPoolUrls` — the
 * same dedupe the adapter's pool uses (both Labs hostnames share one quota,
 * Helius keys stay distinct; comma-joined entries split), so tx-history
 * never double-legs one quota.
 */
export function resolveTxHistoryRpcUrls(urls: readonly string[]): readonly string[] {
  return parseRpcPoolUrls(urls.join(","), "");
}

export function resolveTxHistoryRpcMinIntervalMs(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_TX_HISTORY_RPC_MIN_INTERVAL_MS;
  }
  return Math.max(0, value);
}

export function createRpcEndpointPool(urls: readonly string[], minIntervalMs = 0): RpcEndpointPool {
  return {
    endpoints: urls.map((url) => ({
      url,
      parkedUntilMs: 0,
      authQuarantinedUntilMs: 0,
      transactionShallowUntilMs: 0,
    })),
    cursor: 0,
    minIntervalMs: Number.isFinite(minIntervalMs) ? Math.max(0, minIntervalMs) : 0,
    nextRequestAtMs: 0,
    requestTail: Promise.resolve(),
  };
}

function isTransactionShallow(endpoint: RpcEndpointState, nowMs: number, method: string): boolean {
  return method === "getTransaction" && endpoint.transactionShallowUntilMs > nowMs;
}

function pickRpcEndpoint(
  pool: RpcEndpointPool,
  nowMs: number,
  excluded?: ReadonlySet<number>,
  method = "",
): RpcEndpointState | null {
  const { endpoints } = pool;
  const eligible = (index: number): boolean => excluded?.has(index) !== true;
  const pickUnparked = (deprioritizeShallow: boolean): RpcEndpointState | null => {
    // Round-robin from the cursor over unparked legs first.
    for (let offset = 0; offset < endpoints.length; offset += 1) {
      const index = (pool.cursor + offset) % endpoints.length;
      if (!eligible(index)) continue;
      const endpoint = endpoints[index]!;
      if (endpoint.parkedUntilMs > nowMs) continue;
      if (deprioritizeShallow && isTransactionShallow(endpoint, nowMs, method)) continue;
      pool.cursor = index + 1;
      return endpoint;
    }
    return null;
  };
  const preferred = pickUnparked(true);
  if (preferred !== null) return preferred;
  const unparked = pickUnparked(false);
  if (unparked !== null) return unparked;
  // Every eligible leg is parked: take the one that frees soonest, scanning
  // in cursor order so every endpoint is compared and ties keep cursor order.
  const pickParked = (deprioritizeShallow: boolean): RpcEndpointState | null => {
    let best: RpcEndpointState | null = null;
    let bestIndex = -1;
    for (let offset = 0; offset < endpoints.length; offset += 1) {
      const index = (pool.cursor + offset) % endpoints.length;
      if (!eligible(index)) continue;
      const endpoint = endpoints[index]!;
      if (deprioritizeShallow && isTransactionShallow(endpoint, nowMs, method)) continue;
      if (best === null || endpoint.parkedUntilMs < best.parkedUntilMs) {
        best = endpoint;
        bestIndex = index;
      }
    }
    if (best === null) return null;
    pool.cursor = bestIndex + 1;
    return best;
  };
  return pickParked(true) ?? pickParked(false);
}

function hasUnparkedEndpoint(
  pool: RpcEndpointPool,
  nowMs: number,
  excluded?: ReadonlySet<number>,
): boolean {
  return pool.endpoints.some(
    (endpoint, index) => excluded?.has(index) !== true && endpoint.parkedUntilMs <= nowMs,
  );
}

/**
 * True when at least one leg can still serve this call: either it is
 * unparked, or it is parked only by transient backoff (its auth quarantine
 * has expired) and will free on its own. Auth/quota-quarantined legs are not
 * alternatives — waiting out their long window on every call starves the
 * sweep, so callers fail fast once no retryable leg remains.
 */
function hasRetryableEndpoint(
  pool: RpcEndpointPool,
  nowMs: number,
  excluded?: ReadonlySet<number>,
): boolean {
  return pool.endpoints.some(
    (endpoint, index) =>
      excluded?.has(index) !== true &&
      (endpoint.parkedUntilMs <= nowMs || endpoint.authQuarantinedUntilMs <= nowMs),
  );
}

function earliestParkedUntilMs(pool: RpcEndpointPool, excluded?: ReadonlySet<number>): number {
  let earliest = Infinity;
  for (let index = 0; index < pool.endpoints.length; index += 1) {
    if (excluded?.has(index) === true) continue;
    const endpoint = pool.endpoints[index]!;
    if (endpoint.parkedUntilMs < earliest) earliest = endpoint.parkedUntilMs;
  }
  return earliest;
}

function hasEligibleEndpoint(pool: RpcEndpointPool, excluded?: ReadonlySet<number>): boolean {
  if (excluded === undefined) return pool.endpoints.length > 0;
  return pool.endpoints.some((_endpoint, index) => excluded.has(index) !== true);
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const retryAt = Date.parse(header);
  if (Number.isFinite(retryAt)) return Math.max(0, retryAt - Date.now());
  return undefined;
}

function rpcRetryAfterHeader(response: Response): string | null {
  try {
    return response.headers.get("retry-after");
  } catch {
    return null;
  }
}

function isAuthQuotaHttpStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403;
}

function isRetryableRpcStatus(status: number): boolean {
  return status === 429 || isAuthQuotaHttpStatus(status) || (status >= 500 && status <= 599);
}

/**
 * Parking/sleep delay for one failed attempt: long quarantine for 401/402/403
 * (bad key / credits exhausted), capped Retry-After when the response carries
 * one, else the exponential backoff for this round (round 0 → 250ms, 1 → 1s,
 * 2+ → 4s).
 */
function rpcRetryDelayMs(response: Response | null, round: number): number {
  if (response !== null) {
    if (isAuthQuotaHttpStatus(response.status)) {
      return AUTH_QUOTA_QUARANTINE_MS;
    }
    const retryAfterMs = parseRetryAfterMs(rpcRetryAfterHeader(response));
    if (retryAfterMs !== undefined)
      return Math.min(retryAfterMs, TX_HISTORY_RPC_RETRY_AFTER_CAP_MS);
  }
  return TX_HISTORY_RPC_BACKOFF_MS[round] ?? 4_000;
}

interface RpcFailureContext {
  readonly status?: number;
  readonly rpcErrorCode?: number;
  readonly error?: string;
}

/**
 * Park a failed leg until failure-time + delay, then either rotate to an
 * unparked leg immediately (no sleep) or sleep until the soonest leg
 * frees. Returns the (possibly advanced) virtual clock. Cooldowns count
 * from failure time, not call start: a slow 429 must not appear
 * already-expired when it lands. Logs the pool index only — RPC URLs can
 * carry credentials in query or path and must never reach the logs.
 */
async function parkFailedEndpoint(args: {
  readonly pool: RpcEndpointPool;
  readonly failed: RpcEndpointState;
  readonly delayMs: number;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly method: string;
  readonly sleep: TxHistoryRpcSleep;
  readonly virtualNowMs: number;
  readonly context: RpcFailureContext;
  /** Auth/quota failures: fail the call once no eligible leg remains instead
   *  of sleeping through the 30-minute quarantine on every retry round. */
  readonly failFastWhenNoEndpointRemains?: boolean;
  /** This failure was 401/402/403 — mark the leg auth-quarantined, distinct
   *  from a transient rate-limit parking so short backoffs stay retryable. */
  readonly authQuarantine?: boolean;
  /** Endpoints already rejected for THIS logical call (capability). */
  readonly excluded?: ReadonlySet<number> | undefined;
}): Promise<number> {
  const virtualNowMs = Math.max(args.virtualNowMs, Date.now());
  args.failed.parkedUntilMs = virtualNowMs + args.delayMs;
  if (args.authQuarantine === true) {
    args.failed.authQuarantinedUntilMs = args.failed.parkedUntilMs;
  }
  const endpointIndex = args.pool.endpoints.indexOf(args.failed);
  if (
    args.failFastWhenNoEndpointRemains === true &&
    !hasRetryableEndpoint(args.pool, virtualNowMs, args.excluded)
  ) {
    const status = args.context.status;
    throw new Error(
      status === undefined
        ? `tx-history RPC ${args.method} failed — every endpoint is quarantined`
        : `tx-history RPC ${args.method} failed with HTTP ${status} — every endpoint is quarantined`,
    );
  }
  if (hasUnparkedEndpoint(args.pool, virtualNowMs, args.excluded)) {
    logger.warn("tx-history RPC endpoint failed, rotating to next", {
      method: args.method,
      endpointIndex,
      attempt: args.attempt,
      maxAttempts: args.maxAttempts,
      delayMs: args.delayMs,
      ...args.context,
    });
    return virtualNowMs;
  }
  const sleepMs = Math.max(0, earliestParkedUntilMs(args.pool, args.excluded) - virtualNowMs);
  logger.warn("tx-history RPC all endpoints parked, retrying after backoff", {
    method: args.method,
    endpointIndex,
    attempt: args.attempt,
    maxAttempts: args.maxAttempts,
    delayMs: sleepMs,
    ...args.context,
  });
  await args.sleep(sleepMs);
  return virtualNowMs + sleepMs;
}

/**
 * Wait out parked legs and the pool pacing slot before dispatching: when
 * every leg is parked (parked by an earlier attempt/call), sleep until the
 * soonest frees; independently, enforce the pool-wide minimum start-to-start
 * interval (`nextRequestAtMs`) so a sweep cannot burst a public endpoint.
 * Healthy, already-paced requests dispatch with no wait. Returns the
 * (possibly advanced) virtual clock.
 */
async function waitBeforeDispatch(args: {
  readonly pool: RpcEndpointPool;
  readonly virtualNowMs: number;
  readonly sleep: TxHistoryRpcSleep;
  readonly method: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  /** Endpoints already rejected for THIS logical call (capability). */
  readonly excluded?: ReadonlySet<number>;
}): Promise<number> {
  const nowMs = Math.max(args.virtualNowMs, Date.now());
  if (!hasEligibleEndpoint(args.pool, args.excluded)) {
    throw new Error(
      `tx-history RPC ${args.method} failed — every endpoint rejected the method (capability)`,
    );
  }
  const allParked = !hasUnparkedEndpoint(args.pool, nowMs, args.excluded);
  // Every eligible leg is auth/quota-quarantined: sleeping the 30-minute
  // window on every logical call would keep the sweep "active" while making
  // no progress. Fail promptly; a leg parked only by short transient backoff
  // is still retryable and keeps the normal wait below.
  if (allParked && !hasRetryableEndpoint(args.pool, nowMs, args.excluded)) {
    throw new Error(`tx-history RPC ${args.method} failed — every endpoint is auth-quarantined`);
  }
  const parkingWaitMs = allParked
    ? Math.max(0, earliestParkedUntilMs(args.pool, args.excluded) - nowMs)
    : 0;
  const pacingWaitMs =
    args.pool.minIntervalMs > 0 ? Math.max(0, args.pool.nextRequestAtMs - nowMs) : 0;
  const waitMs = Math.max(parkingWaitMs, pacingWaitMs);
  if (waitMs === 0) return nowMs;
  if (allParked && parkingWaitMs > 0) {
    logger.warn("tx-history RPC all endpoints parked, waiting before dispatch", {
      method: args.method,
      attempt: args.attempt,
      maxAttempts: args.maxAttempts,
      delayMs: waitMs,
    });
  }
  await args.sleep(waitMs);
  // A late timer wake means wall time has already passed the paced slot; the
  // next pacing deadline must start from the actual wake time, not the
  // pre-sleep virtual time, or the following dispatch gap shrinks below
  // minIntervalMs.
  return Math.max(nowMs + waitMs, Date.now());
}

/**
 * Serialize logical JSON-RPC calls on one pool: pacing/backoff sleeps and the
 * fetch itself run inside the lock, so concurrent callers can never overlap
 * requests or bypass the pacing slot.
 */
async function withPoolRequestLock<T>(pool: RpcEndpointPool, fn: () => Promise<T>): Promise<T> {
  const previous = pool.requestTail;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  pool.requestTail = previous.then(() => gate);
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Parse an HTTP 200 body as JSON; anything else is a malformed-body error. */
async function readJsonBody(response: Response, method: string): Promise<JsonValue> {
  try {
    const parsed: JsonValue = await response.json();
    return parsed;
  } catch {
    throw new Error(`tx-history RPC ${method} returned malformed JSON`);
  }
}

/**
 * Handle a transient JSON-RPC error envelope on HTTP 200: park the leg and
 * rotate like a retryable HTTP status. Returns the possibly advanced virtual
 * clock when the attempt was parked.
 *
 * Capability codes (-32601) never reach here: they are per-METHOD, so parking
 * the leg would also block every other method it supports (and a cooldown
 * sleep for a method it can never serve). The logical call rotates to an
 * untried endpoint instead and fails once none remains.
 */
async function handleJsonRpcErrorCode(args: {
  readonly code: number;
  readonly rpcMessage?: string | null;
  readonly endpoint: RpcEndpointState;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly method: string;
  readonly pool: RpcEndpointPool;
  readonly sleep: TxHistoryRpcSleep;
  readonly virtualNowMs: number;
  readonly round: number;
  readonly excluded?: ReadonlySet<number>;
}): Promise<number> {
  const detail =
    args.rpcMessage !== null && args.rpcMessage !== undefined && args.rpcMessage.trim() !== ""
      ? `: ${args.rpcMessage.trim().slice(0, 300)}`
      : "";
  const message = `tx-history RPC ${args.method} failed with JSON-RPC error ${args.code}${detail}`;
  if (!isTransientJsonRpcErrorCode(args.code) || args.attempt >= args.maxAttempts)
    throw new Error(message);
  return parkFailedEndpoint({
    pool: args.pool,
    failed: args.endpoint,
    delayMs: rpcRetryDelayMs(null, args.round),
    attempt: args.attempt,
    maxAttempts: args.maxAttempts,
    method: args.method,
    sleep: args.sleep,
    virtualNowMs: args.virtualNowMs,
    context: { rpcErrorCode: args.code },
    excluded: args.excluded,
  });
}

/**
 * Record a -32601 for THIS logical call. Does not park the leg (the method,
 * not the endpoint, is unsupported); throws once every endpoint has rejected
 * the method so the sweep fails immediately instead of sleeping a capability
 * cooldown per signature.
 */
function rejectCapabilityEndpoint(input: {
  readonly method: string;
  readonly code: number;
  readonly endpoint: RpcEndpointState;
  readonly pool: RpcEndpointPool;
  readonly rejected: Set<number>;
}): void {
  input.rejected.add(input.pool.endpoints.indexOf(input.endpoint));
  if (input.rejected.size >= input.pool.endpoints.length) {
    throw new Error(`tx-history RPC ${input.method} failed with JSON-RPC error ${input.code}`);
  }
}

interface JsonRpcCallResult {
  readonly body: JsonValue;
  /** Pool index of the endpoint that served the successful response. */
  readonly endpointIndex: number;
}

/**
 * One logical JSON-RPC call over the endpoint pool, with bounded retry on
 * transient failures only (HTTP 429 / 5xx, network throws, and transient
 * JSON-RPC error envelopes on HTTP 200 — server-error codes -32099..-32000
 * and -32603; request-scoped codes throw immediately):
 *
 * - Endpoints rotate round-robin; a failed leg parks until the failure
 *   time + delay (the response's `Retry-After`, seconds or HTTP-date,
 *   capped at 30s, or the round's exponential backoff 250ms → 1s → 4s)
 *   and the next attempt goes straight to an unparked leg — no sleep
 *   while a healthy leg exists, so an exhausted primary (the field
 *   failure: Helius free quota 429ing hourly) costs one parked attempt,
 *   not a backoff stall. A leg's parking clears only after an HTTP 200
 *   body also passes the error-envelope check.
 * - Only when every leg is parked does the call sleep, until the soonest
 *   leg frees — both after a failure and before dispatching a fresh
 *   logical call, so a parked leg is never sent to early. Sleeps advance
 *   a virtual clock (reconciled with wall time at every decision point)
 *   so parking stays exact even when the injected sleep doesn't move
 *   wall time (tests).
 * - Budget: `TX_HISTORY_RPC_MAX_ATTEMPTS` rounds × pool size attempts.
 *   Non-retryable 4xx and request-scoped JSON-RPC errors throw
 *   immediately. A capability code (-32601) rotates to an untried endpoint
 *   WITHOUT parking the leg (the method, not the endpoint, is unsupported)
 *   and throws once every endpoint has rejected the method. On exhaustion
 *   the failure throws (HTTP status error, JSON-RPC error, or the original
 *   network error), so the sweep still fails closed and the watermark is
 *   retained.
 * - Parking persists on the pool across logical calls, so a rate-limited
 *   leg isn't re-hammered by every `getTransaction` in a keyless sweep.
 * - Pacing (`minIntervalMs`) is enforced pool-wide between request start
 *   times (including retry/rotation attempts) and calls are serialized on
 *   the pool, so concurrent callers cannot burst or overlap requests.
 *   Warnings log the pool index only — RPC URLs can carry credentials in
 *   query or path and must never reach the logs.
 */
export async function postJsonRpc(
  fetchImpl: FetchLike,
  pool: RpcEndpointPool,
  method: string,
  params: readonly JsonValue[],
  sleep: TxHistoryRpcSleep = defaultRpcSleep,
  excludedEndpoints?: ReadonlySet<number>,
): Promise<JsonRpcCallResult> {
  if (pool.endpoints.length === 0)
    throw new Error(`tx-history RPC ${method} has no configured RPC endpoint`);
  return withPoolRequestLock(pool, () =>
    postJsonRpcLocked(fetchImpl, pool, method, params, sleep, excludedEndpoints),
  );
}

// oxlint-disable-next-line complexity -- per-attempt transport, HTTP, envelope and capability-rotation branches.
async function postJsonRpcLocked(
  fetchImpl: FetchLike,
  pool: RpcEndpointPool,
  method: string,
  params: readonly JsonValue[],
  sleep: TxHistoryRpcSleep,
  externalExcluded?: ReadonlySet<number>,
): Promise<JsonRpcCallResult> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const maxAttempts = TX_HISTORY_RPC_MAX_ATTEMPTS * pool.endpoints.length;
  const roundFor = (attempt: number): number => Math.floor((attempt - 1) / pool.endpoints.length);
  // Endpoints that answered -32601 for THIS logical call. Scoped to the call:
  // the endpoint is not parked, so another method can still use it next call.
  const capabilityRejected = new Set<number>();
  // Caller-excluded legs (e.g. getTransaction legs that returned result:null)
  // are skipped for THIS logical call only, without counting as capability
  // rejections or parking the leg.
  const excludedEndpoints = new Set<number>(externalExcluded ?? []);
  let virtualNowMs = Date.now();
  for (let attempt = 1; ; attempt++) {
    virtualNowMs = await waitBeforeDispatch({
      pool,
      virtualNowMs,
      sleep,
      method,
      attempt,
      maxAttempts,
      excluded: excludedEndpoints,
    });
    if (pool.minIntervalMs > 0) {
      pool.nextRequestAtMs = virtualNowMs + pool.minIntervalMs;
    }
    const endpoint = pickRpcEndpoint(pool, virtualNowMs, excludedEndpoints, method);
    if (endpoint === null) {
      throw new Error(
        `tx-history RPC ${method} failed — every endpoint rejected the method (capability)`,
      );
    }
    let response: Response;
    try {
      response = await fetchImpl(endpoint.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      virtualNowMs = await parkFailedEndpoint({
        pool,
        failed: endpoint,
        delayMs: rpcRetryDelayMs(null, roundFor(attempt)),
        attempt,
        maxAttempts,
        method,
        sleep,
        virtualNowMs,
        context: { error: String(err) },
        excluded: excludedEndpoints,
      });
      continue;
    }
    if (!response.ok) {
      const detail =
        !isRetryableRpcStatus(response.status) || attempt >= maxAttempts
          ? await readHttpErrorDetail(response)
          : null;
      if (!isRetryableRpcStatus(response.status) || attempt >= maxAttempts) {
        throw new Error(
          `tx-history RPC ${method} failed with HTTP ${response.status}${
            detail === null ? "" : `: ${detail}`
          }`,
        );
      }
      const authOrQuota = isAuthQuotaHttpStatus(response.status);
      virtualNowMs = await parkFailedEndpoint({
        pool,
        failed: endpoint,
        delayMs: rpcRetryDelayMs(response, roundFor(attempt)),
        attempt,
        maxAttempts,
        method,
        sleep,
        virtualNowMs,
        context: { status: response.status },
        failFastWhenNoEndpointRemains: authOrQuota,
        authQuarantine: authOrQuota,
        excluded: excludedEndpoints,
      });
      continue;
    }
    const parsed = await readJsonBody(response, method);
    const rpcError = jsonRpcErrorInfo(parsed);
    if (rpcError !== null) {
      if (isEndpointCapabilityJsonRpcCode(rpcError.code)) {
        // Rotate immediately: no parking, no cooldown sleep. Another method
        // served by this endpoint stays usable in the next logical call.
        rejectCapabilityEndpoint({
          method,
          code: rpcError.code,
          endpoint,
          pool,
          rejected: capabilityRejected,
        });
        excludedEndpoints.add(pool.endpoints.indexOf(endpoint));
        continue;
      }
      virtualNowMs = await handleJsonRpcErrorCode({
        code: rpcError.code,
        rpcMessage: rpcError.message,
        endpoint,
        attempt,
        maxAttempts,
        method,
        pool,
        sleep,
        virtualNowMs,
        round: roundFor(attempt),
        excluded: excludedEndpoints,
      });
      continue;
    }
    endpoint.parkedUntilMs = 0;
    endpoint.authQuarantinedUntilMs = 0;
    return { body: parsed, endpointIndex: pool.endpoints.indexOf(endpoint) };
  }
}
