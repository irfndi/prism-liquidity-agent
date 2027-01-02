import type * as Effect from "effect/Effect";

/**
 * Meteora Data API contract: the per-pool stats row and the service surface.
 *
 * Extracted from `engine/services.ts` (Phase 1 contract slimming) so the
 * service hub stays under its file-size ratchet. `services.ts` re-exports the
 * shapes consumers already import from there.
 */

/** Real pool statistics from the Meteora Data API (dlmm.datapi.meteora.ag). */
export interface MeteoraPoolStats {
  readonly address: string;
  readonly name: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  /**
   * Data API rolling 1h volume in USD (`volume["1h"]`). Optional: absent rows
   * (legacy fixtures, a payload that omits the window) are UNKNOWN, never
   * zero — the volume-acceleration ENTER gate (`ENTRY_MIN_VOLUME_ACCEL_RATIO`)
   * fails open on unknown 1h volume instead of rejecting a cold pool.
   */
  readonly volume1hUsd?: number | null;
  /**
   * Pool LP-wallet count when a provider supplies one. The Meteora list and
   * detail payloads carry NO LP-wallet count today, so this is normally
   * absent and the `ENTRY_LP_WALLET_TIERING_ENABLED` tier stays inert
   * (strict fail-open). Never fabricate it from holders or another proxy.
   */
  readonly lpWalletCount?: number | null;
  readonly fees24hUsd: number;
  readonly apr: number;
  readonly apy: number;
  readonly currentPrice: number;
  readonly feeTvlRatio24h: number | null;
  readonly feeTvlRatio12h: number | null;
  readonly feeTvlRatio4h: number | null;
  readonly feeTvlRatio2h: number | null;
  readonly feeTvlRatio1h: number | null;
  /**
   * Live fee/TVL over the last 30 minutes, as a PERCENT (the Data API's own
   * unit for `fee_tvl_ratio`). The hot-pool scanners key on this window: a
   * pool printing here is earning now, not over a day.
   */
  readonly feeTvlRatio30m: number | null;
  readonly dynamicFeePct: number | null;
  readonly baseFeePct: number | null;
  readonly hasFarm: boolean | null;
  /**
   * Farm reward APR from the Data API (`farm_apr`), annualized percent — the
   * same convention as the engine's enriched `PoolState.apr`. Null when the
   * API omits it (schema drift) or the pool has no farm.
   */
  readonly farmApr: number | null;
  /** Farm reward APY from the Data API (`farm_apy`), annualized percent. */
  readonly farmApy: number | null;
  readonly isBlacklisted: boolean | null;
  readonly tokenXFreezeAuthorityDisabled: boolean | null;
  readonly tokenYFreezeAuthorityDisabled: boolean | null;
  /**
   * Jupiter verification status per token leg (`token_x/y.is_verified`). The
   * disambiguator between "risky freeze authority" and a legitimate
   * freeze-authority token (USDC/USDT/cbBTC report `is_verified: true` while
   * keeping freeze authority set). Read directly by the safety screener from
   * `datapiStats` — deliberately NOT lifted onto `PoolState` by
   * `enrichPoolWithDatapi`. Null when the API omits it (schema drift).
   */
  readonly tokenXVerified: boolean | null;
  readonly tokenYVerified: boolean | null;
  /** Data API token symbols (`token_x/y.symbol`); null when the payload
   *  omits them. Used by enrichment to replace mint-prefix fallback symbols
   *  on PoolState. Required: both production constructors always set them. */
  readonly tokenXSymbol: string | null;
  readonly tokenYSymbol: string | null;
  /** Data API token mint addresses (`token_x/y.address`); null when omitted. */
  readonly tokenXMint: string | null;
  readonly tokenYMint: string | null;
  /** Data API token decimals (`token_x/y.decimals`); null when omitted or
   *  invalid. Consumed to hydrate the adapter token-metadata cache. */
  readonly tokenXDecimals: number | null;
  readonly tokenYDecimals: number | null;
  /** Per-token USD prices (`token_x/y.price`, #325); null when the payload
   *  omits them or they are not finite-positive. The Y price is the quote
   *  price paper marks convert with. Required: both production constructors
   *  (detail parse, discovered-row synthesis) always set them. */
  readonly tokenXPriceUsd: number | null;
  readonly tokenYPriceUsd: number | null;
  /**
   * Per-token market caps (USD) from the Data API (`token_x/y.market_cap`),
   * e.g. the ENTER stamp and current print for the market-cap thesis-break
   * stop. Optional so legacy fixtures compile; absent/null = unknown, never
   * fabricated.
   */
  readonly tokenXMarketCapUsd?: number | null;
  readonly tokenYMarketCapUsd?: number | null;
}

/**
 * One `getPoolDataObservation` result: the stats plus the print identity a
 * confirmation ring dedupes on.
 */
export interface MeteoraDatapiObservation {
  readonly stats: MeteoraPoolStats;
  /**
   * The row's fetch time when the read was served from the client cache (a
   * REPEATED read of one Data API print), or null when this call fetched from
   * the API (a fresh print). A fast scan cadence must not count one cached
   * print as several observations.
   */
  readonly observedAtMs: number | null;
}

export interface MeteoraDatapiApi {
  /**
   * Fetch real stats for one pool. Never fails: on any network/HTTP/schema
   * error it logs a warning and returns null so callers fall back to
   * heuristic metrics without crashing the scan cycle.
   */
  readonly getPoolData: (poolAddress: string) => Effect.Effect<MeteoraPoolStats | null, never>;
  /**
   * Non-fetching cache peek: fresh cached stats when a prior read in this TTL
   * window populated the row, else null. Never triggers network I/O. Used by
   * cycle-top prefetch to classify Data API misses without extra writes.
   */
  readonly peekPoolData?: (poolAddress: string) => MeteoraPoolStats | null;
  /**
   * Observation-time variant of `getPoolData`: the same stats plus the print
   * identity (cache fetch time for a cached row, null for a fresh fetch).
   * Confirmation rings (dynamic-fee regime, runner APR persistence) dedupe on
   * it so a repeated 30s-cached read is not a new tick. Optional so test
   * doubles stay valid; absent → callers treat every read as a fresh print.
   */
  readonly getPoolDataObservation?: (
    poolAddress: string,
  ) => Effect.Effect<MeteoraDatapiObservation | null, never>;
  /**
   * Batch-fetch detail stats for up to 100 pools per request via the Data
   * API's server-side `filter_by=pool_address=[a,b,...]` filter. Warms the
   * per-pool stats cache so subsequent `getPoolData` calls hit it. Missing
   * addresses are not breaker failures; a failed batch falls back to
   * single-pool fetches. Never fails; optional so test doubles stay valid.
   */
  readonly getPoolsData?: (
    addresses: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, MeteoraPoolStats>, never>;
}
