#!/usr/bin/env bun
/**
 * Paper-only forward recorder for Meteora DAMM v2 pools. This ops script owns
 * a separate SQLite database and has no engine, wallet, or trading imports.
 *
 * Phase-1 audit: at $50, age-1h/hold-1h clone mean was -4.2% and median was
 * -5.4%; all 15/15 top clones drained below $25 liquidity. The established
 * sample was n=2 (beta). The 7-30d launch cohort cannot be estimated from
 * today's pool lists because survivors are overrepresented, so this recorder
 * discovers pools as they launch and follows them forward.
 *
 * GeckoTerminal supplies discovery and OHLCV; its reserve and 24h volume are
 * retained as raw diagnostics. reserve_in_usd has shown 1000x errors on
 * clones, so DexScreener liquidityUSD is the only reserve truth recorded.
 * DAMM v2's Dex identity is Gecko dex_id `meteora-damm-v2`, DexScreener label
 * `DYN2`, and program `cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG`. This
 * recorder does not capture vault reserves.
 *
 * Fee capture comes from the Meteora DAMM v2 Data API and is additive:
 * `pools.fee_rate_ppm` records the published `pool_config.base_fee_pct` ONLY
 * once it is a steady-state/floor rate — never a transient launch sniper-tax
 * print — while `pools.fee_rate_current_ppm` records the current published
 * rate regardless (`bars.fees_usd` records the measured trailing-1h
 * `fees["1h"]` USD only when the observation lands within a bounded post-close
 * window of the just-closed hourly bar). The API does not publish the
 * scheduler's opening/final bps or curve parameters, so those are never
 * synthesized; the recorder persists what it does expose: `has_fee_scheduler`,
 * `is_fee_scheduler_active` (recomputed against now by the API),
 * `base_fee_mode`, `activation_type`/`activation_point`, the observation-time
 * pool age when the activation unit is a timestamp, and a `sniper_tax` flag.
 * Every fee/scheduler field stays strictly NULL when the API omits or
 * malforms it — never fabricated. Existing captures without the additive
 * columns keep reading with their recorded `fee_rate_ppm`; that value cannot
 * be reclassified retroactively, so the steady-state-only write is the
 * guarantee for observations captured after this change.
 *
 * Usage: bun run ops/damm-recorder.ts [--once] [--db <path>] [--status]
 *   [--prune [--retention-days <n>]]
 * Default DB: PRISM_DAMM_RECORDER_DB or ./damm-recorder.db
 * --prune deletes bars older than the retention horizon and pools created
 * and last seen before it, in bounded 2,000-row chunks (default 90 days).
 */
import { Database, type Statement } from "bun:sqlite";
import * as Schema from "effect/Schema";

const GECKO_BASE = "https://api.geckoterminal.com/api/v2";
const DEXSCREENER_BASE = "https://api.dexscreener.com/latest/dex/pairs/solana";
const DAMM_V2_API_BASE = "https://damm-v2.datapi.meteora.ag";
const DAMM_V2_DEX_ID = "meteora-damm-v2";
const DAMM_V2_PROGRAM_ID = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const HOUR_MS = 3_600_000;
const BAR_FEE_ALIGNMENT_TOLERANCE_MS = 15 * 60_000;
const GECKO_MIN_INTERVAL_MS = 2_500;
const GECKO_429_BACKOFF_BASE_MS = 15_000;
const GECKO_429_BACKOFF_MAX_MS = 120_000;
const GECKO_429_BREAKER_THRESHOLD = 3;
const GECKO_429_BREAKER_COOLDOWN_MS = 10 * 60_000;
const DEXSCREENER_MIN_INTERVAL_MS = 1_000;
const DEXSCREENER_429_BACKOFF_BASE_MS = 2_000;
const DEXSCREENER_429_BACKOFF_MAX_MS = 30_000;
const DEXSCREENER_429_BREAKER_THRESHOLD = 3;
const DEXSCREENER_429_BREAKER_COOLDOWN_MS = 2 * 60_000;
const DAMM_API_MIN_INTERVAL_MS = 1_000;
const DAMM_API_429_BACKOFF_BASE_MS = 2_000;
const DAMM_API_429_BACKOFF_MAX_MS = 30_000;
const DAMM_API_429_BREAKER_THRESHOLD = 3;
const DAMM_API_429_BREAKER_COOLDOWN_MS = 2 * 60_000;
const MAX_DISCOVERY_PAGES = 3;
const MAX_OHLCV_PAGES = 3;
const MAX_TRACKED_POOLS = 120;
const MAX_AGE_MS = 31 * 24 * 60 * 60 * 1_000;
const OHLCV_LIMIT = 1_000;
const DEXSCREENER_BATCH_SIZE = 30;

const NumericInputSchema = Schema.Union([Schema.Number, Schema.String]);
const NumericSchema = Schema.Union([Schema.Number, Schema.NumberFromString]);
const RelationshipSchema = Schema.Struct({
  data: Schema.optional(Schema.Struct({ id: Schema.optional(Schema.String) })),
});
const GeckoPoolResourceSchema = Schema.Struct({
  id: Schema.optional(Schema.String),
  attributes: Schema.optional(
    Schema.Struct({
      address: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      pool_created_at: Schema.optional(Schema.String),
      reserve_in_usd: Schema.optional(NumericInputSchema),
      volume_usd: Schema.optional(Schema.Struct({ h24: Schema.optional(NumericInputSchema) })),
    }),
  ),
  relationships: Schema.optional(
    Schema.Struct({
      dex: Schema.optional(RelationshipSchema),
      base_token: Schema.optional(RelationshipSchema),
      quote_token: Schema.optional(RelationshipSchema),
    }),
  ),
});
const GeckoPoolPageSchema = Schema.Struct({
  data: Schema.optional(Schema.Array(GeckoPoolResourceSchema)),
});
const OhlcvRowSchema = Schema.Array(NumericInputSchema);
const OhlcvPayloadSchema = Schema.Struct({
  data: Schema.optional(
    Schema.Struct({
      attributes: Schema.optional(
        Schema.Struct({ ohlcv_list: Schema.optional(Schema.Array(OhlcvRowSchema)) }),
      ),
    }),
  ),
});
const DexPairSchema = Schema.Struct({
  chainId: Schema.optional(Schema.String),
  pairAddress: Schema.optional(Schema.String),
  labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  liquidity: Schema.optional(Schema.Struct({ usd: Schema.optional(NumericInputSchema) })),
  priceUsd: Schema.optional(NumericInputSchema),
});
const DexPairsPayloadSchema = Schema.Struct({
  pairs: Schema.optional(Schema.Array(DexPairSchema)),
});
const DammPoolFeesSchema = Schema.Struct({
  "1h": Schema.optional(NumericInputSchema),
});
const DammPoolObservationSchema = Schema.Struct({
  address: Schema.optional(Schema.NullOr(Schema.String)),
  programId: Schema.optional(Schema.NullOr(Schema.String)),
  pool_config: Schema.optional(Schema.Json),
  fees: Schema.optional(Schema.Json),
});

type GeckoPoolResource = Schema.Schema.Type<typeof GeckoPoolResourceSchema>;
type OhlcvPayload = Schema.Schema.Type<typeof OhlcvPayloadSchema>;
type DexPairResource = Schema.Schema.Type<typeof DexPairSchema>;

export interface DiscoveredPool {
  readonly address: string;
  readonly name: string;
  readonly createdAtMs: number | null;
  readonly token0Mint: string | null;
  readonly token1Mint: string | null;
  readonly geckoReserveUsd: number | null;
  readonly geckoVolume24hUsd: number | null;
}

export interface OhlcvBar {
  readonly tsSec: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volumeUsd: number;
}

export interface DexPairObservation {
  readonly address: string;
  readonly liquidityUsd: number | null;
  readonly priceUsd: number | null;
}

export interface DammPoolObservation {
  readonly address: string;
  readonly programId: string | null;
  /**
   * Current published `pool_config.base_fee_pct` in ppm (the API's live rate).
   * May be a transient launch sniper-tax print while a scheduler is active.
   */
  readonly feeRatePpm: number | null;
  /**
   * Steady-state/floor base fee in ppm. Equals `feeRatePpm` only when the
   * pool has no fee scheduler or the scheduler is no longer active; NULL
   * while a decaying scheduler is active (a launch sniper tax) or when a
   * scheduler-enabled pool's activity is unknown. Legacy manually-built
   * observations omit this field, which the persistence treats as the old
   * "current rate" behavior.
   */
  readonly feeRateSteadyStatePpm?: number | null;
  readonly fees1hUsd: number | null;
  readonly observedAtMs: number;
  /** `pool_config.has_fee_scheduler`; null = unknown/absent. */
  readonly feeSchedulerHas?: boolean | null;
  /** `pool_config.is_fee_scheduler_active`; null = unknown/absent. */
  readonly feeSchedulerActive?: boolean | null;
  /**
   * `pool_config.base_fee_mode` (DAMM v2 `BaseFeeMode`): 0/1 time-scheduler
   * linear/exponential, 2 rate limiter, 3/4 market-cap scheduler
   * linear/exponential. Null = unknown/absent/out of range.
   */
  readonly feeSchedulerMode?: number | null;
  /** `pool_config.activation_type`: 0 = slot, 1 = timestamp; null = unknown. */
  readonly feeSchedulerActivationType?: number | null;
  /** `pool_config.activation_point` (slot or unix seconds); null = unknown. */
  readonly feeSchedulerActivationPoint?: number | null;
  /** Observation time minus a timestamp activation point, in seconds. */
  readonly feeSchedulerAgeSeconds?: number | null;
  /** True when the pool is currently paying a decaying launch sniper tax. */
  readonly feeSchedulerSniperTax?: boolean | null;
}

export interface FeeObservationSummary {
  /** Pools whose row matched an UPDATE with a valid published fee rate. */
  readonly poolsRateMatched: number;
  /** Bars filled with a measured fee for the first time (existing fees kept). */
  readonly barsNewlyFilled: number;
  /** Aligned observations queued because their target bar was not stored yet. */
  readonly barFeesPending: number;
}

interface BarFeePersistence {
  readonly filled: number;
  readonly pending: number;
}

interface CliArgs {
  readonly dbPath: string;
  readonly statusOnly: boolean;
  readonly pruneOnly: boolean;
  readonly retentionDays: number;
}

export interface PruneResult {
  readonly prunedBars: number;
  readonly prunedPools: number;
}

const PRUNE_CHUNK_SIZE = 2_000;
const DEFAULT_RETENTION_DAYS = 90;

interface PoolSweepRow {
  readonly address: string;
  readonly created_at_ms: number;
}

interface MaxBarRow {
  readonly max_ts_sec: number | null;
}

interface StatusRow {
  readonly age_bucket: string;
  readonly pool_count: number;
  readonly bar_count: number;
}

interface StatusBucket {
  readonly label: string;
  readonly poolCount: number;
  readonly barCount: number;
}

interface DbCounts {
  readonly poolCount: number;
  readonly barCount: number;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Parse a Retry-After header (seconds or HTTP date) into a delay in ms.
 * Returns null when the header is absent or unusable.
 */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (headerValue === null) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds * 1_000) : null;
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return null;
  return Math.max(0, dateMs - nowMs);
}

export interface RateLimitedClientOptions {
  readonly name: string;
  readonly minIntervalMs: number;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly breakerThreshold: number;
  readonly breakerCooldownMs: number;
  readonly fetchImpl?: FetchLike | undefined;
  readonly sleep?: ((durationMs: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
  readonly warn?: ((message: string) => void) | undefined;
}

export interface RateLimitedClient {
  get(url: string, label: string): Promise<Response | null>;
}

function sleep(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

/**
 * Paced HTTP GET client with 429 retry/backoff, Retry-After support, and a
 * process-local circuit breaker. The breaker fails fast instead of hammering
 * a rate-limited endpoint for every remaining pool in the sweep; the next
 * hourly sweep starts with fresh state and catches up from stored bars.
 */
export function createRateLimitedClient(options: RateLimitedClientOptions): RateLimitedClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleep ?? sleep;
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const maxAttempts = Math.max(1, options.maxAttempts);

  // Next time a request may START (start-to-start pacing).
  let nextRequestAtMs = 0;
  // Shared cooldown after any 429; respected by every caller on this client.
  let cooldownUntilMs = 0;
  let breakerUntilMs = 0;
  let breakerTripped = false;
  let consecutive429 = 0;

  function resetExpiredBreaker(nowMs: number): void {
    if (breakerUntilMs > 0 && nowMs >= breakerUntilMs) {
      breakerUntilMs = 0;
      breakerTripped = false;
      consecutive429 = 0;
    }
  }

  async function waitForSlot(): Promise<void> {
    const nowMs = now();
    const scheduledAtMs = Math.max(nowMs, nextRequestAtMs, cooldownUntilMs);
    nextRequestAtMs = scheduledAtMs + options.minIntervalMs;
    const delayMs = scheduledAtMs - nowMs;
    if (delayMs > 0) await sleepImpl(delayMs);
  }

  function enterRateLimitCooldown(
    nowMs: number,
    attempt: number,
    label: string,
    response: Response,
  ): void {
    consecutive429 += 1;
    const retryAfterMs = parseRetryAfterMs(response.headers?.get("retry-after") ?? null, nowMs);
    const backoffMs = Math.min(options.baseBackoffMs * 2 ** attempt, options.maxBackoffMs);
    const delayMs = Math.min(Math.max(retryAfterMs ?? backoffMs, 0), options.maxBackoffMs);
    cooldownUntilMs = Math.max(cooldownUntilMs, nowMs + delayMs);
    if (consecutive429 < options.breakerThreshold) return;
    breakerUntilMs = nowMs + options.breakerCooldownMs;
    if (breakerTripped) return;
    breakerTripped = true;
    warn(
      `[damm-recorder] ${label}: HTTP 429 on ${options.name} — pausing requests for ` +
        `${Math.round(options.breakerCooldownMs / 1_000)}s (retry-after ${Math.round(delayMs / 1_000)}s)`,
    );
  }

  return {
    async get(url: string, label: string): Promise<Response | null> {
      const initialNow = now();
      resetExpiredBreaker(initialNow);
      if (initialNow < breakerUntilMs) return null;

      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        await waitForSlot();
        const response = await fetchImpl(url, {
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        if (response.status !== 429) {
          consecutive429 = 0;
          return response;
        }
        enterRateLimitCooldown(now(), attempt, label, response);
        if (breakerUntilMs > 0 || attempt === maxAttempts - 1) return response;
      }
      return null;
    },
  };
}

const geckoClient = createRateLimitedClient({
  name: "GeckoTerminal",
  minIntervalMs: GECKO_MIN_INTERVAL_MS,
  timeoutMs: 20_000,
  maxAttempts: 3,
  baseBackoffMs: GECKO_429_BACKOFF_BASE_MS,
  maxBackoffMs: GECKO_429_BACKOFF_MAX_MS,
  breakerThreshold: GECKO_429_BREAKER_THRESHOLD,
  breakerCooldownMs: GECKO_429_BREAKER_COOLDOWN_MS,
});

const dexScreenerClient = createRateLimitedClient({
  name: "DexScreener",
  minIntervalMs: DEXSCREENER_MIN_INTERVAL_MS,
  timeoutMs: 20_000,
  maxAttempts: 2,
  baseBackoffMs: DEXSCREENER_429_BACKOFF_BASE_MS,
  maxBackoffMs: DEXSCREENER_429_BACKOFF_MAX_MS,
  breakerThreshold: DEXSCREENER_429_BREAKER_THRESHOLD,
  breakerCooldownMs: DEXSCREENER_429_BREAKER_COOLDOWN_MS,
});

const dammApiClient = createRateLimitedClient({
  name: "Meteora DAMM v2 API",
  minIntervalMs: DAMM_API_MIN_INTERVAL_MS,
  timeoutMs: 20_000,
  maxAttempts: 2,
  baseBackoffMs: DAMM_API_429_BACKOFF_BASE_MS,
  maxBackoffMs: DAMM_API_429_BACKOFF_MAX_MS,
  breakerThreshold: DAMM_API_429_BREAKER_THRESHOLD,
  breakerCooldownMs: DAMM_API_429_BREAKER_COOLDOWN_MS,
});

function stringValue(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function numericValue<T>(value: T): number | null {
  if (Schema.is(Schema.String)(value) && value.trim().length === 0) return null;
  try {
    const parsed = Schema.decodeUnknownSync(NumericSchema)(value);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function positiveNumberValue<T>(value: T): number | null {
  const parsed = numericValue(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function parseCreatedAtMs(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function relationshipId(
  value: GeckoPoolResource,
  relationship: "dex" | "base_token" | "quote_token",
): string | null {
  return stringValue(value.relationships?.[relationship]?.data?.id);
}

function tokenMint(id: string | null): string | null {
  if (id === null) return null;
  return id.startsWith("solana_") ? id.slice("solana_".length) : null;
}

function poolAddress(value: GeckoPoolResource): string | null {
  const attributeAddress = stringValue(value.attributes?.address);
  if (attributeAddress !== null) return attributeAddress;
  const id = stringValue(value.id);
  return id?.startsWith("solana_") ? id.slice("solana_".length) : null;
}

function decodeGeckoPool<T>(raw: T): GeckoPoolResource | null {
  try {
    return Schema.decodeUnknownSync(GeckoPoolResourceSchema)(raw);
  } catch {
    return null;
  }
}

function hasDammV2Identity(pool: GeckoPoolResource, allowMissingRelationship: boolean): boolean {
  const dexId = relationshipId(pool, "dex");
  return dexId === DAMM_V2_DEX_ID || (allowMissingRelationship && dexId === null);
}

function buildDiscoveredPool(pool: GeckoPoolResource, address: string): DiscoveredPool {
  const attributes = pool.attributes;
  return {
    address,
    name: stringValue(attributes?.name) ?? "",
    createdAtMs: parseCreatedAtMs(attributes?.pool_created_at),
    token0Mint: tokenMint(relationshipId(pool, "base_token")),
    token1Mint: tokenMint(relationshipId(pool, "quote_token")),
    geckoReserveUsd: positiveNumberValue(attributes?.reserve_in_usd),
    geckoVolume24hUsd: numericValue(attributes?.volume_usd?.h24),
  };
}

/** Parse a DAMM v2 GeckoTerminal pool resource; rejects other dex identities. */
export function parseGeckoPool<T>(
  raw: T,
  allowMissingDexRelationship = false,
): DiscoveredPool | null {
  const pool = decodeGeckoPool(raw);
  if (pool === null || !hasDammV2Identity(pool, allowMissingDexRelationship)) return null;
  const address = poolAddress(pool);
  if (address === null) return null;
  return buildDiscoveredPool(pool, address);
}

export function parseGeckoPoolPage<T>(
  raw: T,
  allowMissingDexRelationship = false,
): DiscoveredPool[] {
  try {
    const payload = Schema.decodeUnknownSync(GeckoPoolPageSchema)(raw);
    return (payload.data ?? []).flatMap((resource) => {
      const pool = parseGeckoPool(resource, allowMissingDexRelationship);
      return pool === null ? [] : [pool];
    });
  } catch {
    return [];
  }
}

function validTimestamp(tsSec: number | null): tsSec is number {
  return tsSec !== null && Number.isInteger(tsSec) && tsSec > 0;
}

function validPriceSet(
  prices: [number | null, number | null, number | null, number | null],
): prices is [number, number, number, number] {
  const [open, high, low, close] = prices;
  return (
    open !== null &&
    high !== null &&
    low !== null &&
    close !== null &&
    open > 0 &&
    high > 0 &&
    low > 0 &&
    close > 0 &&
    high >= low
  );
}

function parseOhlcvRow<T>(raw: T): OhlcvBar | null {
  let row: ReadonlyArray<number | string>;
  try {
    row = Schema.decodeUnknownSync(OhlcvRowSchema)(raw);
  } catch {
    return null;
  }
  if (row.length < 6) return null;
  const tsSec = numericValue(row[0]);
  const prices: [number | null, number | null, number | null, number | null] = [
    positiveNumberValue(row[1]),
    positiveNumberValue(row[2]),
    positiveNumberValue(row[3]),
    positiveNumberValue(row[4]),
  ];
  const volumeUsd = numericValue(row[5]);
  if (!validTimestamp(tsSec) || !validPriceSet(prices)) return null;
  if (volumeUsd === null || volumeUsd < 0) return null;
  const [open, high, low, close] = prices;
  return { tsSec, open, high, low, close, volumeUsd };
}

/** Parse GeckoTerminal OHLCV `ohlcv_list` rows, deduping by timestamp. */
export function parseOhlcvBars<T>(raw: T): OhlcvBar[] {
  let payload: OhlcvPayload;
  try {
    payload = Schema.decodeUnknownSync(OhlcvPayloadSchema)(raw);
  } catch {
    return [];
  }
  const rows = payload.data?.attributes?.ohlcv_list ?? [];
  const byTimestamp = new Map<number, OhlcvBar>();
  for (const row of rows) {
    const parsed = parseOhlcvRow(row);
    if (parsed !== null && !byTimestamp.has(parsed.tsSec)) byTimestamp.set(parsed.tsSec, parsed);
  }
  return [...byTimestamp.values()].sort((left, right) => right.tsSec - left.tsSec);
}

function parseDexPair(value: DexPairResource): DexPairObservation | null {
  const address = stringValue(value.pairAddress);
  if (address === null || value.chainId !== "solana") return null;
  if (value.labels && !value.labels.includes("DYN2")) return null;
  const liquidity = positiveNumberValue(value.liquidity?.usd);
  const price = positiveNumberValue(value.priceUsd);
  if (liquidity === null && price === null) return null;
  return { address, liquidityUsd: liquidity, priceUsd: price };
}

/** Parse DexScreener pair rows for Solana pool addresses. */
export function parseDexPairs<T>(raw: T): DexPairObservation[] {
  let payload: Schema.Schema.Type<typeof DexPairsPayloadSchema>;
  try {
    payload = Schema.decodeUnknownSync(DexPairsPayloadSchema)(raw);
  } catch {
    return [];
  }
  const byAddress = new Map<string, DexPairObservation>();
  for (const pair of payload.pairs ?? []) {
    const parsed = parseDexPair(pair);
    if (parsed !== null) byAddress.set(parsed.address, parsed);
  }
  return [...byAddress.values()];
}

function validFeeRatePpm(baseFeePct: number | null): number | null {
  if (baseFeePct === null || baseFeePct < 0 || baseFeePct > 100) return null;
  return Math.round(baseFeePct * 10_000);
}

function validFees1hUsd(fees1hUsd: number | null): number | null {
  return fees1hUsd !== null && Number.isFinite(fees1hUsd) && fees1hUsd >= 0 ? fees1hUsd : null;
}

type DammPoolJsonValue = Schema.Schema.Type<typeof Schema.Json>;

const DammPoolConfigSchema = Schema.Struct({
  base_fee_pct: Schema.optional(Schema.Unknown),
  has_fee_scheduler: Schema.optional(Schema.Unknown),
  is_fee_scheduler_active: Schema.optional(Schema.Unknown),
  base_fee_mode: Schema.optional(Schema.Unknown),
  activation_type: Schema.optional(Schema.Unknown),
  activation_point: Schema.optional(Schema.Unknown),
});

type DammPoolConfig = Schema.Schema.Type<typeof DammPoolConfigSchema>;

function decodePoolConfig<T>(raw: T): DammPoolConfig | null {
  try {
    return Schema.decodeUnknownSync(DammPoolConfigSchema)(raw);
  } catch {
    return null;
  }
}

function booleanValue<T>(value: T): boolean | null {
  return Schema.is(Schema.Boolean)(value) ? value : null;
}

function integerValue<T>(value: T): number | null {
  const parsed = numericValue(value);
  return parsed !== null && Number.isSafeInteger(parsed) ? parsed : null;
}

function nonNegativeInteger(value: number | null): number | null {
  return value !== null && value >= 0 ? value : null;
}

function validBaseFeeMode(value: number | null): number | null {
  return value !== null && value >= 0 && value <= 4 ? value : null;
}

function validActivationType(value: number | null): number | null {
  return value === 0 || value === 1 ? value : null;
}

function activationAgeSeconds(
  activationType: number | null,
  activationPoint: number | null,
  observedAtMs: number,
): number | null {
  if (activationType !== 1 || activationPoint === null || !Number.isFinite(observedAtMs)) {
    return null;
  }
  const observedSeconds = Math.floor(observedAtMs / 1_000);
  return observedSeconds >= activationPoint ? observedSeconds - activationPoint : null;
}

function steadyStateRateFromFlags(
  currentFeeRatePpm: number | null,
  hasFeeScheduler: boolean | null,
  feeSchedulerActive: boolean | null,
): number | null {
  if (feeSchedulerActive === true) return null;
  if (feeSchedulerActive === null && hasFeeScheduler === true) return null;
  return currentFeeRatePpm;
}

interface DammPoolFeeFacts {
  readonly feeRatePpm: number | null;
  readonly feeRateSteadyStatePpm: number | null;
  readonly hasFeeScheduler: boolean | null;
  readonly feeSchedulerActive: boolean | null;
  readonly feeSchedulerMode: number | null;
  readonly feeSchedulerActivationType: number | null;
  readonly feeSchedulerActivationPoint: number | null;
  readonly feeSchedulerAgeSeconds: number | null;
  readonly feeSchedulerSniperTax: boolean | null;
}

function nullFeeFacts(): DammPoolFeeFacts {
  return {
    feeRatePpm: null,
    feeRateSteadyStatePpm: null,
    hasFeeScheduler: null,
    feeSchedulerActive: null,
    feeSchedulerMode: null,
    feeSchedulerActivationType: null,
    feeSchedulerActivationPoint: null,
    feeSchedulerAgeSeconds: null,
    feeSchedulerSniperTax: null,
  };
}

/**
 * Observed DAMM v2 fee-scheduler facts. The Data API publishes the CURRENT
 * `base_fee_pct` plus the scheduler flags/mode/activation anchor, but not the
 * configured opening/final bps or curve parameters. A transient print is
 * therefore never promoted to a steady-state rate: while the scheduler is
 * active (or a scheduler-enabled pool's activity is unknown), the steady
 * state stays NULL for the reader to treat as unknown.
 */
function decodePoolFeeFacts(
  poolConfig: DammPoolJsonValue | undefined,
  observedAtMs: number,
): DammPoolFeeFacts {
  const config = decodePoolConfig(poolConfig);
  if (config === null) return nullFeeFacts();
  const feeRatePpm = validFeeRatePpm(numericValue(config.base_fee_pct));
  const hasFeeScheduler = booleanValue(config.has_fee_scheduler);
  const feeSchedulerActive = booleanValue(config.is_fee_scheduler_active);
  const feeSchedulerActivationType = validActivationType(integerValue(config.activation_type));
  const feeSchedulerActivationPoint = nonNegativeInteger(integerValue(config.activation_point));
  return {
    feeRatePpm,
    feeRateSteadyStatePpm: steadyStateRateFromFlags(
      feeRatePpm,
      hasFeeScheduler,
      feeSchedulerActive,
    ),
    hasFeeScheduler,
    feeSchedulerActive,
    feeSchedulerMode: validBaseFeeMode(integerValue(config.base_fee_mode)),
    feeSchedulerActivationType,
    feeSchedulerActivationPoint,
    feeSchedulerAgeSeconds: activationAgeSeconds(
      feeSchedulerActivationType,
      feeSchedulerActivationPoint,
      observedAtMs,
    ),
    feeSchedulerSniperTax: feeSchedulerActive,
  };
}

function decodePoolFees1hUsd(fees: DammPoolJsonValue | undefined): number | null {
  try {
    const decoded = Schema.decodeUnknownSync(DammPoolFeesSchema)(fees);
    return validFees1hUsd(numericValue(decoded["1h"]));
  } catch {
    return null;
  }
}

/**
 * Parse one Meteora DAMM v2 Data API pool payload into the fee observation
 * the recorder persists. Absent or malformed fee fields stay null; nothing is
 * derived from volume or heuristics.
 */
export function parseDammPoolObservation<T>(
  raw: T,
  observedAtMs: number,
): DammPoolObservation | null {
  let payload: Schema.Schema.Type<typeof DammPoolObservationSchema>;
  try {
    payload = Schema.decodeUnknownSync(DammPoolObservationSchema)(raw);
  } catch {
    return null;
  }
  const address = stringValue(payload.address ?? undefined);
  if (address === null) return null;
  const programId = stringValue(payload.programId ?? undefined);
  if (programId !== null && programId !== DAMM_V2_PROGRAM_ID) return null;
  const facts = decodePoolFeeFacts(payload.pool_config, observedAtMs);
  return {
    address,
    programId,
    feeRatePpm: facts.feeRatePpm,
    feeRateSteadyStatePpm: facts.feeRateSteadyStatePpm,
    fees1hUsd: decodePoolFees1hUsd(payload.fees),
    observedAtMs,
    feeSchedulerHas: facts.hasFeeScheduler,
    feeSchedulerActive: facts.feeSchedulerActive,
    feeSchedulerMode: facts.feeSchedulerMode,
    feeSchedulerActivationType: facts.feeSchedulerActivationType,
    feeSchedulerActivationPoint: facts.feeSchedulerActivationPoint,
    feeSchedulerAgeSeconds: facts.feeSchedulerAgeSeconds,
    feeSchedulerSniperTax: facts.feeSchedulerSniperTax,
  };
}

/**
 * Map an observation instant to the hourly bar that just closed, only when
 * the observation lands within `BAR_FEE_ALIGNMENT_TOLERANCE_MS` of the hour
 * boundary. Outside that window the trailing-1h reading straddles two bars,
 * so no bar is credited (returns null).
 */
export function closedBarTimestampForFee(observedAtMs: number): number | null {
  if (!Number.isFinite(observedAtMs) || observedAtMs <= 0) return null;
  const hourStartMs = Math.floor(observedAtMs / HOUR_MS) * HOUR_MS;
  if (observedAtMs - hourStartMs > BAR_FEE_ALIGNMENT_TOLERANCE_MS) return null;
  const closedBarStartSec = hourStartMs / 1_000 - 3_600;
  return closedBarStartSec > 0 ? closedBarStartSec : null;
}

/** Merge duplicate discoveries without erasing known metadata with nulls. */
export function dedupeGeckoPools(pools: ReadonlyArray<DiscoveredPool>): DiscoveredPool[] {
  const byAddress = new Map<string, DiscoveredPool>();
  for (const pool of pools) {
    const previous = byAddress.get(pool.address);
    if (previous === undefined) {
      byAddress.set(pool.address, pool);
      continue;
    }
    byAddress.set(pool.address, {
      address: pool.address,
      name: pool.name.length > 0 ? pool.name : previous.name,
      createdAtMs: pool.createdAtMs ?? previous.createdAtMs,
      token0Mint: pool.token0Mint ?? previous.token0Mint,
      token1Mint: pool.token1Mint ?? previous.token1Mint,
      geckoReserveUsd: pool.geckoReserveUsd ?? previous.geckoReserveUsd,
      geckoVolume24hUsd: pool.geckoVolume24hUsd ?? previous.geckoVolume24hUsd,
    });
  }
  return [...byAddress.values()];
}

export function initializeDatabase(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pools (
      address TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      created_at_ms INTEGER,
      token0_mint TEXT,
      token1_mint TEXT,
      first_seen_ms INTEGER NOT NULL,
      last_seen_ms INTEGER NOT NULL,
      gecko_reserve_usd REAL,
      gecko_volume24h_usd REAL,
      dex_liquidity_usd REAL,
      dex_price_usd REAL,
      fee_rate_ppm INTEGER,
      fee_rate_current_ppm INTEGER,
      fee_scheduler_has INTEGER,
      fee_scheduler_active INTEGER,
      fee_scheduler_mode INTEGER,
      fee_scheduler_activation_type INTEGER,
      fee_scheduler_activation_point INTEGER,
      fee_scheduler_age_seconds INTEGER,
      fee_scheduler_sniper_tax INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_damm_pools_created ON pools(created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_damm_pools_last_seen ON pools(last_seen_ms DESC);
    CREATE TABLE IF NOT EXISTS bars (
      pool TEXT NOT NULL REFERENCES pools(address) ON DELETE CASCADE,
      ts_sec INTEGER NOT NULL,
      open REAL NOT NULL,
      high REAL NOT NULL,
      low REAL NOT NULL,
      close REAL NOT NULL,
      volume_usd REAL NOT NULL,
      fees_usd REAL,
      PRIMARY KEY (pool, ts_sec)
    );
    CREATE INDEX IF NOT EXISTS idx_damm_bars_ts ON bars(ts_sec DESC);
    CREATE TABLE IF NOT EXISTS pending_bar_fees (
      pool TEXT NOT NULL REFERENCES pools(address) ON DELETE CASCADE,
      ts_sec INTEGER NOT NULL,
      fees_usd REAL NOT NULL,
      observed_at_ms INTEGER NOT NULL,
      PRIMARY KEY (pool, ts_sec)
    );
  `);
  migrateFeeColumns(db);
}

interface ColumnInfoRow {
  readonly name: string;
}

function tableHasColumn(db: Database, table: "pools" | "bars", column: string): boolean {
  const rows = db.query<ColumnInfoRow, []>(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => row.name === column);
}

function addColumnIfMissing(
  db: Database,
  table: "pools" | "bars",
  column: string,
  definition: string,
): void {
  if (tableHasColumn(db, table, column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (error) {
    if (tableHasColumn(db, table, column)) return;
    throw error;
  }
}

/** Additive migration for captures created before fee columns existed. */
function migrateFeeColumns(db: Database): void {
  addColumnIfMissing(db, "pools", "fee_rate_ppm", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_rate_current_ppm", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_has", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_active", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_mode", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_activation_type", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_activation_point", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_age_seconds", "INTEGER");
  addColumnIfMissing(db, "pools", "fee_scheduler_sniper_tax", "INTEGER");
  addColumnIfMissing(db, "bars", "fees_usd", "REAL");
}

/** Upsert de-duplicated discoveries, preserving each pool's first-seen time. */
export function upsertDiscoveredPools(
  db: Database,
  pools: ReadonlyArray<DiscoveredPool>,
  seenAtMs: number,
): number {
  const statement = db.query(`
    INSERT INTO pools (
      address, name, created_at_ms, token0_mint, token1_mint,
      first_seen_ms, last_seen_ms, gecko_reserve_usd, gecko_volume24h_usd
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET
      name = CASE WHEN excluded.name = '' THEN pools.name ELSE excluded.name END,
      created_at_ms = COALESCE(excluded.created_at_ms, pools.created_at_ms),
      token0_mint = COALESCE(excluded.token0_mint, pools.token0_mint),
      token1_mint = COALESCE(excluded.token1_mint, pools.token1_mint),
      last_seen_ms = excluded.last_seen_ms,
      gecko_reserve_usd = COALESCE(excluded.gecko_reserve_usd, pools.gecko_reserve_usd),
      gecko_volume24h_usd = COALESCE(excluded.gecko_volume24h_usd, pools.gecko_volume24h_usd)
  `);
  for (const pool of pools) {
    statement.run(
      pool.address,
      pool.name,
      pool.createdAtMs,
      pool.token0Mint,
      pool.token1Mint,
      seenAtMs,
      seenAtMs,
      pool.geckoReserveUsd,
      pool.geckoVolume24hUsd,
    );
  }
  return pools.length;
}

function updateDexObservations(
  db: Database,
  observations: ReadonlyArray<DexPairObservation>,
): number {
  const update = db.query(`
    UPDATE pools SET
      dex_liquidity_usd = COALESCE(?, dex_liquidity_usd),
      dex_price_usd = COALESCE(?, dex_price_usd)
    WHERE address = ?
  `);
  let updated = 0;
  for (const observation of observations) {
    const result = update.run(observation.liquidityUsd, observation.priceUsd, observation.address);
    if (result.changes > 0) updated += 1;
  }
  return updated;
}

function isValidFeeRatePpm(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1_000_000;
}

function isValidMeasuredFeeUsd(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

/**
 * Persist DAMM v2 fee observations: `pools.fee_rate_ppm` takes the latest
 * STEADY-STATE/floor base fee rate (absent or transient observations never
 * erase a recorded value), `pools.fee_rate_current_ppm` takes the current
 * published rate (which may be a launch sniper-tax print), the scheduler
 * metadata columns take the observed decay state, and `bars.fees_usd` takes
 * the measured trailing-hour fee only for the bar that just closed inside the
 * alignment window. Existing bar fees are kept. Aligned observations whose
 * target bar is not stored yet are queued in `pending_bar_fees` so the
 * measurement survives an OHLCV fetch failure and lands once the bar exists.
 */
export function applyDammPoolObservations(
  db: Database,
  observations: ReadonlyArray<DammPoolObservation>,
): FeeObservationSummary {
  const poolsRateMatched = persistPoolFeeRates(db, observations);
  const barFees = persistMeasuredBarFees(db, observations);
  return {
    poolsRateMatched,
    barsNewlyFilled: barFees.filled,
    barFeesPending: barFees.pending,
  };
}

function booleanToSqlInt(value: boolean | null | undefined): number | null {
  return value === true ? 1 : value === false ? 0 : null;
}

/**
 * The steady-state rate an observation may write. Explicitly-null
 * `feeRateSteadyStatePpm` (a transient sniper-tax observation) stays null;
 * legacy manually-built observations without the field fall back to the old
 * current-rate behavior, except when an active scheduler proves the rate is
 * transient.
 */
function observationSteadyStateFeeRatePpm(observation: DammPoolObservation): number | null {
  if (observation.feeRateSteadyStatePpm !== undefined) return observation.feeRateSteadyStatePpm;
  if (observation.feeSchedulerActive === true) return null;
  if (observation.feeSchedulerActive === null && observation.feeSchedulerHas === true) return null;
  return observation.feeRatePpm;
}

function persistOnePoolFeeRate(update: Statement, observation: DammPoolObservation): boolean {
  const { feeRatePpm } = observation;
  if (feeRatePpm === null || !isValidFeeRatePpm(feeRatePpm)) return false;
  const steadyState = observationSteadyStateFeeRatePpm(observation);
  const result = update.run(
    steadyState !== null && isValidFeeRatePpm(steadyState) ? steadyState : null,
    feeRatePpm,
    booleanToSqlInt(observation.feeSchedulerHas),
    booleanToSqlInt(observation.feeSchedulerActive),
    observation.feeSchedulerMode ?? null,
    observation.feeSchedulerActivationType ?? null,
    observation.feeSchedulerActivationPoint ?? null,
    observation.feeSchedulerAgeSeconds ?? null,
    booleanToSqlInt(observation.feeSchedulerSniperTax),
    observation.address,
  );
  return result.changes > 0;
}

function persistPoolFeeRates(
  db: Database,
  observations: ReadonlyArray<DammPoolObservation>,
): number {
  const updateFeeRate = db.query(`
    UPDATE pools SET
      fee_rate_ppm = COALESCE(?, fee_rate_ppm),
      fee_rate_current_ppm = COALESCE(?, fee_rate_current_ppm),
      fee_scheduler_has = COALESCE(?, fee_scheduler_has),
      fee_scheduler_active = COALESCE(?, fee_scheduler_active),
      fee_scheduler_mode = COALESCE(?, fee_scheduler_mode),
      fee_scheduler_activation_type = COALESCE(?, fee_scheduler_activation_type),
      fee_scheduler_activation_point = COALESCE(?, fee_scheduler_activation_point),
      fee_scheduler_age_seconds = COALESCE(?, fee_scheduler_age_seconds),
      fee_scheduler_sniper_tax = COALESCE(?, fee_scheduler_sniper_tax)
    WHERE address = ?
  `);
  let poolsRateMatched = 0;
  for (const observation of observations) {
    if (persistOnePoolFeeRate(updateFeeRate, observation)) poolsRateMatched += 1;
  }
  return poolsRateMatched;
}

function persistMeasuredBarFees(
  db: Database,
  observations: ReadonlyArray<DammPoolObservation>,
): BarFeePersistence {
  const barExists = db.query<{ readonly present: number }, [string, number]>(
    "SELECT 1 AS present FROM bars WHERE pool = ? AND ts_sec = ?",
  );
  const updateBarFees = db.query(
    "UPDATE bars SET fees_usd = ? WHERE pool = ? AND ts_sec = ? AND fees_usd IS NULL",
  );
  const insertPending = db.query(
    "INSERT OR IGNORE INTO pending_bar_fees (pool, ts_sec, fees_usd, observed_at_ms) VALUES (?, ?, ?, ?)",
  );
  let filled = 0;
  let pending = 0;
  for (const observation of observations) {
    const { fees1hUsd } = observation;
    if (fees1hUsd === null || !isValidMeasuredFeeUsd(fees1hUsd)) continue;
    const barTsSec = closedBarTimestampForFee(observation.observedAtMs);
    if (barTsSec === null) continue;
    if (barExists.get(observation.address, barTsSec) === null) {
      const result = insertPending.run(
        observation.address,
        barTsSec,
        fees1hUsd,
        observation.observedAtMs,
      );
      if (result.changes > 0) pending += 1;
      continue;
    }
    const result = updateBarFees.run(fees1hUsd, observation.address, barTsSec);
    if (result.changes > 0) filled += 1;
  }
  return { filled, pending };
}

/**
 * Drain queued measured fees into bars that arrived after the observation
 * (for example after a transient OHLCV fetch failure). Existing bar fees are
 * never overwritten and matched queue rows are removed.
 */
export function drainPendingBarFees(db: Database): number {
  const fill = db.run(`
    UPDATE bars SET fees_usd = (
      SELECT pending.fees_usd FROM pending_bar_fees pending
      WHERE pending.pool = bars.pool AND pending.ts_sec = bars.ts_sec
    )
    WHERE fees_usd IS NULL AND EXISTS (
      SELECT 1 FROM pending_bar_fees pending
      WHERE pending.pool = bars.pool AND pending.ts_sec = bars.ts_sec
    )
  `);
  db.run(`
    DELETE FROM pending_bar_fees WHERE EXISTS (
      SELECT 1 FROM bars
      WHERE bars.pool = pending_bar_fees.pool
        AND bars.ts_sec = pending_bar_fees.ts_sec
        AND bars.fees_usd IS NOT NULL
    )
  `);
  return fill.changes;
}

function takeValue(argv: ReadonlyArray<string>, index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.startsWith("--")) throw new Error(`${flag} requires a value`);
  return next;
}

function parsePositiveInt(raw: string, flag: string): number {
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

function parseArgs(argv: ReadonlyArray<string>): CliArgs {
  let dbPath = process.env.PRISM_DAMM_RECORDER_DB ?? "./damm-recorder.db";
  let statusOnly = false;
  let pruneOnly = false;
  let retentionDays = DEFAULT_RETENTION_DAYS;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--status") {
      statusOnly = true;
      continue;
    }
    if (arg === "--prune") {
      pruneOnly = true;
      continue;
    }
    if (arg === "--retention-days") {
      retentionDays = parsePositiveInt(takeValue(argv, index, arg), arg);
      index += 1;
      continue;
    }
    if (arg === "--once") continue;
    if (arg === "--db") {
      dbPath = takeValue(argv, index, arg);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { dbPath, statusOnly, pruneOnly, retentionDays };
}

function deleteChunked(
  db: Database,
  table: string,
  where: string,
  params: ReadonlyArray<number>,
): number {
  let deleted = 0;
  for (;;) {
    const result = db.run(
      `DELETE FROM ${table} WHERE rowid IN (
         SELECT rowid FROM ${table} WHERE ${where} LIMIT ${PRUNE_CHUNK_SIZE}
       )`,
      [...params],
    );
    deleted += result.changes;
    if (result.changes < PRUNE_CHUNK_SIZE) return deleted;
  }
}

/**
 * Delete recorder rows older than the retention horizon in bounded chunks:
 * bars by timestamp first, then pools created AND last seen before the
 * cutoff (their remaining bars cascade). Recent pools/bars are untouched.
 */
export function pruneOldRecorderRows(
  db: Database,
  nowMs: number,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
): PruneResult {
  const cutoffMs = nowMs - retentionDays * 86_400_000;
  const cutoffSec = Math.floor(cutoffMs / 1_000);
  const prunedBars = deleteChunked(db, "bars", "ts_sec < ?", [cutoffSec]);
  deleteChunked(db, "pending_bar_fees", "ts_sec < ?", [cutoffSec]);
  const prunedPools = deleteChunked(
    db,
    "pools",
    "COALESCE(created_at_ms, first_seen_ms) < ? AND last_seen_ms < ?",
    [cutoffMs, cutoffMs],
  );
  return { prunedBars, prunedPools };
}

function errorMessage<T>(error: T): string {
  return error instanceof Error ? error.message : "non-Error failure";
}

async function fetchGeckoResponse(url: string, label: string): Promise<Response | null> {
  try {
    const response = await geckoClient.get(url, label);
    if (response === null) return null;
    if (!response.ok) {
      console.warn(`[damm-recorder] ${label}: HTTP ${response.status}`);
      return null;
    }
    return response;
  } catch (error) {
    console.warn(`[damm-recorder] ${label}: ${errorMessage(error)}`);
    return null;
  }
}

async function fetchGeckoPoolsPage(
  url: string,
  label: string,
  allowMissingDexRelationship = false,
): Promise<DiscoveredPool[]> {
  const response = await fetchGeckoResponse(url, label);
  if (response === null) return [];
  try {
    return parseGeckoPoolPage(await response.json(), allowMissingDexRelationship);
  } catch (error) {
    console.warn(`[damm-recorder] ${label}: ${errorMessage(error)}`);
    return [];
  }
}

async function fetchGeckoOhlcvPage(url: string, label: string): Promise<OhlcvBar[]> {
  const response = await fetchGeckoResponse(url, label);
  if (response === null) return [];
  try {
    return parseOhlcvBars(await response.json());
  } catch (error) {
    console.warn(`[damm-recorder] ${label}: ${errorMessage(error)}`);
    return [];
  }
}

async function discoverPools(): Promise<DiscoveredPool[]> {
  const discoveries: DiscoveredPool[] = [];
  for (let page = 1; page <= MAX_DISCOVERY_PAGES; page += 1) {
    const url = `${GECKO_BASE}/networks/solana/new_pools?page=${page}`;
    discoveries.push(...(await fetchGeckoPoolsPage(url, `new pools page ${page}`)));
  }
  const topPoolsUrl = `${GECKO_BASE}/networks/solana/dexes/${DAMM_V2_DEX_ID}/pools?page=1`;
  discoveries.push(...(await fetchGeckoPoolsPage(topPoolsUrl, "DAMM v2 top-volume pools", true)));
  return dedupeGeckoPools(discoveries);
}

function baseOhlcvUrl(address: string): string {
  return `${GECKO_BASE}/networks/solana/pools/${encodeURIComponent(address)}/ohlcv/hour?aggregate=1&currency=usd&limit=${OHLCV_LIMIT}`;
}

function oldestBarTimestamp(bars: ReadonlyArray<OhlcvBar>): number | null {
  let oldest: number | null = null;
  for (const bar of bars) {
    oldest = oldest === null ? bar.tsSec : Math.min(oldest, bar.tsSec);
  }
  return oldest;
}

function getLastStoredTimestamp(db: Database, address: string): number | null {
  const row = db
    .query<MaxBarRow, [string]>("SELECT MAX(ts_sec) AS max_ts_sec FROM bars WHERE pool = ?")
    .get(address);
  return row?.max_ts_sec ?? null;
}

async function fetchOhlcvPages(address: string, lowerBoundSec: number): Promise<OhlcvBar[]> {
  const bars: OhlcvBar[] = [];
  let beforeTimestamp: number | null = null;
  for (let page = 0; page < MAX_OHLCV_PAGES; page += 1) {
    const pagination = beforeTimestamp === null ? "" : `&before_timestamp=${beforeTimestamp}`;
    const pageBars = await fetchGeckoOhlcvPage(
      `${baseOhlcvUrl(address)}${pagination}`,
      `OHLCV ${address} page ${page + 1}`,
    );
    if (pageBars.length === 0) break;
    for (const bar of pageBars) {
      if (bar.tsSec >= lowerBoundSec) bars.push(bar);
    }
    const oldest = oldestBarTimestamp(pageBars);
    if (oldest === null || oldest <= lowerBoundSec) break;
    beforeTimestamp = oldest - 1;
  }
  return bars;
}

function insertBars(db: Database, address: string, bars: ReadonlyArray<OhlcvBar>): number {
  const insert = db.query(`
    INSERT OR IGNORE INTO bars (pool, ts_sec, open, high, low, close, volume_usd)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  for (const bar of bars) {
    const result = insert.run(
      address,
      bar.tsSec,
      bar.open,
      bar.high,
      bar.low,
      bar.close,
      bar.volumeUsd,
    );
    inserted += result.changes;
  }
  return inserted;
}

async function recordPoolBars(db: Database, pool: PoolSweepRow): Promise<number> {
  const lastStoredSec = getLastStoredTimestamp(db, pool.address);
  const createdAtSec = Math.floor(pool.created_at_ms / 1_000);
  const lowerBoundSec = lastStoredSec ?? createdAtSec;
  if (lowerBoundSec <= 0 || createdAtSec <= 0) return 0;
  const bars = await fetchOhlcvPages(pool.address, lowerBoundSec);
  return insertBars(db, pool.address, bars);
}

function eligiblePools(db: Database, nowMs: number): PoolSweepRow[] {
  const cutoffMs = nowMs - MAX_AGE_MS;
  return db
    .query<PoolSweepRow, [number]>(`
    SELECT address, COALESCE(created_at_ms, first_seen_ms) AS created_at_ms
    FROM pools
    WHERE COALESCE(created_at_ms, first_seen_ms) >= ?
    ORDER BY COALESCE(created_at_ms, first_seen_ms) DESC
    LIMIT ${MAX_TRACKED_POOLS}
  `)
    .all(cutoffMs);
}

function chunk<T>(values: ReadonlyArray<T>, size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function fetchDexScreenerBatch(
  addresses: ReadonlyArray<string>,
): Promise<DexPairObservation[]> {
  if (addresses.length === 0) return [];
  const response = await dexScreenerClient.get(
    `${DEXSCREENER_BASE}/${addresses.join(",")}`,
    "DexScreener batch",
  );
  if (response === null) return [];
  if (!response.ok) {
    console.warn(`[damm-recorder] DexScreener batch: HTTP ${response.status}`);
    return [];
  }
  return parseDexPairs(await response.json());
}

async function fetchDammPoolObservation(address: string): Promise<DammPoolObservation | null> {
  const url = `${DAMM_V2_API_BASE}/pools/${encodeURIComponent(address)}`;
  const label = `DAMM v2 pool ${address}`;
  try {
    const response = await dammApiClient.get(url, label);
    if (response === null) return null;
    if (!response.ok) {
      console.warn(`[damm-recorder] ${label}: HTTP ${response.status}`);
      return null;
    }
    const observation = parseDammPoolObservation(await response.json(), Date.now());
    if (observation === null || observation.address !== address) {
      console.warn(`[damm-recorder] ${label}: unparseable pool payload`);
      return null;
    }
    return observation;
  } catch (error) {
    console.warn(`[damm-recorder] ${label}: ${errorMessage(error)}`);
    return null;
  }
}

async function collectDammObservations(
  pools: ReadonlyArray<PoolSweepRow>,
): Promise<DammPoolObservation[]> {
  const observations: DammPoolObservation[] = [];
  for (const pool of pools) {
    const observation = await fetchDammPoolObservation(pool.address);
    if (observation !== null) observations.push(observation);
  }
  return observations;
}

async function recordDexScreener(
  db: Database,
  pools: ReadonlyArray<PoolSweepRow>,
): Promise<number> {
  const observations: DexPairObservation[] = [];
  for (const batch of chunk(
    pools.map((pool) => pool.address),
    DEXSCREENER_BATCH_SIZE,
  )) {
    try {
      observations.push(...(await fetchDexScreenerBatch(batch)));
    } catch (error) {
      console.warn(`[damm-recorder] DexScreener batch: ${errorMessage(error)}`);
    }
  }
  return updateDexObservations(db, observations);
}

function poolAndBarCounts(db: Database): DbCounts {
  const pools = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM pools").get();
  const bars = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM bars").get();
  return { poolCount: pools?.count ?? 0, barCount: bars?.count ?? 0 };
}

const AGE_BUCKETS = ["<1d", "1-7d", "7-30d", ">30d", "unknown"] as const;

function statusBuckets(db: Database, nowMs: number): StatusBucket[] {
  const dayMs = 24 * 60 * 60 * 1_000;
  const rows = db
    .query<StatusRow, []>(`
    SELECT CASE
      WHEN p.created_at_ms IS NULL THEN 'unknown'
      WHEN p.created_at_ms >= ${nowMs - dayMs} THEN '<1d'
      WHEN p.created_at_ms >= ${nowMs - 7 * dayMs} THEN '1-7d'
      WHEN p.created_at_ms >= ${nowMs - 30 * dayMs} THEN '7-30d'
      ELSE '>30d'
    END AS age_bucket,
    COUNT(DISTINCT p.address) AS pool_count,
    COUNT(b.ts_sec) AS bar_count
    FROM pools p
    LEFT JOIN bars b ON b.pool = p.address
    GROUP BY age_bucket
  `)
    .all();
  const byLabel = new Map(rows.map((row) => [row.age_bucket, row]));
  return AGE_BUCKETS.map((label) => {
    const row = byLabel.get(label);
    return { label, poolCount: row?.pool_count ?? 0, barCount: row?.bar_count ?? 0 };
  });
}

function printStatus(db: Database, nowMs: number): void {
  const totals = poolAndBarCounts(db);
  console.log(`DAMM recorder: ${totals.poolCount} pools, ${totals.barCount} hourly bars`);
  console.log("age bucket | pools | bars");
  for (const bucket of statusBuckets(db, nowMs)) {
    console.log(
      `${bucket.label.padEnd(10)} | ${String(bucket.poolCount).padStart(5)} | ${bucket.barCount}`,
    );
  }
}

async function runSweep(db: Database, nowMs: number): Promise<void> {
  const discoveries = await discoverPools();
  const upserted = upsertDiscoveredPools(db, discoveries, nowMs);
  const pools = eligiblePools(db, nowMs);
  // Observe DAMM v2 fees before the slower OHLCV loop so the trailing-1h
  // reading lands inside the post-close alignment window of the last bar.
  const feeObservations = await collectDammObservations(pools);
  const dexUpdated = await recordDexScreener(db, pools);
  let barsInserted = 0;
  for (const pool of pools) {
    barsInserted += await recordPoolBars(db, pool);
  }
  const drained = drainPendingBarFees(db);
  const fees = applyDammPoolObservations(db, feeObservations);
  const totals = poolAndBarCounts(db);
  console.log(
    `[damm-recorder] sweep complete: discoveries=${upserted} ` +
      `tracked=${pools.length} dex_updated=${dexUpdated} bars_inserted=${barsInserted} ` +
      `fee_rates=${fees.poolsRateMatched} bar_fees=${fees.barsNewlyFilled} ` +
      `pending_fees_drained=${drained} bar_fees_pending=${fees.barFeesPending} ` +
      `total_pools=${totals.poolCount} total_bars=${totals.barCount}`,
  );
}

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2));
  const db = new Database(args.dbPath, { create: true, readwrite: true });
  try {
    initializeDatabase(db);
    if (args.statusOnly) {
      printStatus(db, Date.now());
      return;
    }
    if (args.pruneOnly) {
      const result = pruneOldRecorderRows(db, Date.now(), args.retentionDays);
      console.log(
        `[damm-recorder] prune complete: bars=${result.prunedBars} pools=${result.prunedPools} ` +
          `retention_days=${args.retentionDays}`,
      );
      return;
    }
    await runSweep(db, Date.now());
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`[damm-recorder] fatal: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
