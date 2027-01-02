import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { EnterEligibility, FeeSchedule } from "../pool-kind.js";
import type { JsonValue, RaydiumSnapshotToken, RaydiumVenue } from "../types.js";
import type { MeteoraDatapiApi } from "../datapi-contract.js";

export type {
  MeteoraDatapiApi,
  MeteoraDatapiObservation,
  MeteoraPoolStats,
} from "../datapi-contract.js";

// ─── Meteora Data API Service ────────────────────────────────────────────────

export class MeteoraDatapiService extends Context.Service<MeteoraDatapiService, MeteoraDatapiApi>()(
  "MeteoraDatapiService",
) {}

// ─── GeckoTerminal Service ───────────────────────────────────────────────────

/** Real pool stats resolved from GeckoTerminal. `tvlUsd` is null when the pool
 *  has no usable reserve — the caller treats that as "unavailable" and falls
 *  through to the next source rather than enriching with garbage. */
export interface GeckoPoolStats {
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly basePriceUsd: number | null;
  readonly quotePriceUsd: number | null;
  /** 24h buy transaction count (non-negative integer); absent = unknown. */
  readonly txns24hBuys?: number | null;
  /** 24h sell transaction count (non-negative integer); absent = unknown. */
  readonly txns24hSells?: number | null;
  /** 5-minute price change in PERCENT points (1.5 = +1.5%); absent = unknown. */
  readonly priceChange5mPct?: number | null;
  /** 1-hour price change in PERCENT points (-3.5 = -3.5%); absent = unknown. */
  readonly priceChange1hPct?: number | null;
}

export interface GeckoTerminalApi {
  /**
   * Fetch real stats for one pool from GeckoTerminal. Never fails: on any
   * network/HTTP/schema error the underlying client logs a warning and returns
   * null so callers fall through to the heuristic without crashing the scan
   * cycle. `baseFeeRate` is the pool's binStep-derived base-fee fraction
   * (the consumer computes `0.0025 + binStep / 1e4`) used to price REAL volume
   * into fees — gecko's own `pool_fee_percentage` is null for every CL pool.
   * The ≥2.1s request pacing is an HTTP-client concern that correctly stays in
   * the live layer, not here.
   */
  readonly getPoolStats: (
    poolAddress: string,
    baseFeeRate: number,
  ) => Effect.Effect<GeckoPoolStats | null, never>;
  /**
   * Batch-fetch stats for several pools via `/networks/solana/pools/multi/`
   * (chunked, mapped by `solana_<pool>` ID, ETag/304 revalidation). Optional so
   * test doubles stay valid.
   */
  readonly getPoolsStats?: (
    addresses: readonly string[],
    baseFeeRates?: Readonly<Record<string, number>>,
  ) => Effect.Effect<ReadonlyMap<string, GeckoPoolStats>, never>;
}

export class GeckoTerminalService extends Context.Service<GeckoTerminalService, GeckoTerminalApi>()(
  "GeckoTerminalService",
) {}

// ─── DexScreener Service ─────────────────────────────────────────────────────

/** Real pool stats resolved from DexScreener. Reuses the same shape as the
 *  gecko service (`GeckoPoolStats`) so the resolver and enricher treat both
 *  secondary sources uniformly. `tvlUsd` is null when the pool has no usable
 *  liquidity — the caller treats that as "unavailable" and falls through. */
export type DexscreenerPoolStats = GeckoPoolStats;

export interface DexScreenerApi {
  /**
   * Fetch real stats for one pool from DexScreener. Never fails: on any
   * network/HTTP/schema error the underlying client logs a warning and returns
   * null so callers fall through to the heuristic without crashing the scan
   * cycle. `baseFeeRate` is the pool's binStep-derived base-fee fraction (the
   * consumer computes `0.0025 + binStep / 1e4`) used to price REAL volume into
   * fees — DexScreener exposes NO fee field, so the modeled rate is always used.
   * The ~120ms request pacing is an HTTP-client concern that correctly stays in
   * the live layer, not here.
   */
  readonly getPoolStats: (
    poolAddress: string,
    baseFeeRate: number,
  ) => Effect.Effect<DexscreenerPoolStats | null, never>;
  /**
   * Batch-fetch stats for several pools via `/latest/dex/pairs/solana/{a,b,...}`
   * (chunked, mapped by pairAddress, ETag/304 revalidation). Optional so test
   * doubles stay valid.
   */
  readonly getPoolsStats?: (
    addresses: readonly string[],
    baseFeeRates?: Readonly<Record<string, number>>,
  ) => Effect.Effect<ReadonlyMap<string, DexscreenerPoolStats>, never>;
}

export class DexScreenerService extends Context.Service<DexScreenerService, DexScreenerApi>()(
  "DexScreenerService",
) {}

// ─── Raydium Market Service (read-only) ──────────────────────────────────────

export interface RaydiumTokenInfo extends RaydiumSnapshotToken {
  readonly name: string;
  readonly tokenProgram: string | null;
  readonly tags: ReadonlyArray<string>;
}

export type RaydiumPoolTypeFilter = "all" | "concentrated" | "standard";

export interface RaydiumPoolObservation {
  readonly protocol: "raydium";
  readonly venue: RaydiumVenue;
  readonly poolAddress: string;
  readonly poolType: string;
  readonly programId: string;
  readonly poolTypes: ReadonlyArray<string>;
  readonly pairName: string;
  readonly tokenA: RaydiumTokenInfo;
  readonly tokenB: RaydiumTokenInfo;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly feeAprPct: number | null;
  readonly aprPct: number | null;
  readonly rewardAprPct: number | null;
  readonly feeRate: number | null;
  readonly tradeFeeRate: number | null;
  readonly protocolFeeRate: number | null;
  readonly fundFeeRate: number | null;
  readonly tickSpacing: number | null;
  readonly configId: string | null;
  readonly hasDynamicFee: boolean | null;
  readonly feeOn: string | null;
  readonly marketId: string | null;
  readonly priceNative: number | null;
  readonly tokenAPriceUsd: number | null;
  readonly tokenBPriceUsd: number | null;
  readonly poolCreatedAtMs: number | null;
  readonly poolAgeHours: number | null;
  readonly poolAgeSource: "raydium-open-time" | "dexscreener-pair-created-at" | null;
  readonly observedAt: number;
  readonly statsSource: "raydium-api-v3";
}

export interface RaydiumMarketApi {
  readonly getPool: (poolAddress: string) => Effect.Effect<RaydiumPoolObservation | null, never>;
  readonly getTopPools: (
    limit: number,
    poolType?: RaydiumPoolTypeFilter,
  ) => Effect.Effect<ReadonlyArray<RaydiumPoolObservation>, never>;
}

export class RaydiumMarketService extends Context.Service<RaydiumMarketService, RaydiumMarketApi>()(
  "RaydiumMarketService",
) {}

// ─── Orca Market Service (read-only) ─────────────────────────────────────────

export interface OrcaPoolTokenInfo {
  readonly mint: string;
  readonly symbol: string | null;
  readonly decimals: number | null;
}

export interface OrcaPoolObservation {
  readonly protocol: "orca";
  readonly venue: "orca-whirlpool";
  readonly poolAddress: string;
  readonly pairName: string;
  readonly tokenX: OrcaPoolTokenInfo;
  readonly tokenY: OrcaPoolTokenInfo;
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly feeAprPct: number | null;
  /** Real fee tier in parts-per-million (Orca `feeRate` is already ppm). */
  readonly feeRatePpm: number | null;
  readonly tickSpacing: number | null;
  readonly currentTick: number | null;
  readonly sqrtPriceX64: string | null;
  readonly activeLiquidity: string | null;
  readonly adaptiveFee: boolean | null;
  readonly hasWarning: boolean | null;
  readonly warnings: ReadonlyArray<string>;
  /** tokenY per tokenX (human units), tick-derived; null when unknowable. */
  readonly priceNative: number | null;
  readonly tokenXPriceUsd: number | null;
  readonly tokenYPriceUsd: number | null;
  readonly poolCreatedAtMs: number | null;
  readonly poolAgeHours: number | null;
  readonly observedAt: number;
  readonly statsSource: "orca-api-v2";
}

export interface OrcaMarketApi {
  readonly getPool: (poolAddress: string) => Effect.Effect<OrcaPoolObservation | null, never>;
  readonly getTopPools: (limit: number) => Effect.Effect<ReadonlyArray<OrcaPoolObservation>, never>;
}

export class OrcaMarketService extends Context.Service<OrcaMarketService, OrcaMarketApi>()(
  "OrcaMarketService",
) {}

// ─── Meteora DLMM Pro Market Service (read-only) ────────────────────────────

export type DlmmProPoolTokenInfo = OrcaPoolTokenInfo;

export interface DlmmProPoolObservation {
  readonly protocol: "dlmm-pro";
  readonly venue: "meteora-dlmm-pro";
  readonly poolAddress: string;
  readonly pairName: string;
  readonly tokenX: DlmmProPoolTokenInfo;
  readonly tokenY: DlmmProPoolTokenInfo;
  /** tokenY per tokenX (human units); null when unknowable. */
  readonly priceNative: number | null;
  readonly currentTick: number | null;
  readonly tickSpacing: number | null;
  readonly spacingBps: number | null;
  readonly tvlUsd: number | null;
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  /** Windowed fee prints from the DLMM Pro API; optional/absent = unmeasured. */
  readonly fees1hUsd?: number | null;
  readonly fees4hUsd?: number | null;
  readonly fees12hUsd?: number | null;
  /** Short-window volume prints (`volume.{30m,1h}` USD); absent = unmeasured. */
  readonly volume30mUsd?: number | null;
  readonly volume1hUsd?: number | null;
  /** Measured fee/TVL ratio prints (`fee_tvl_ratio.{30m,1h}`, percent). */
  readonly feeTvlRatio30mPct?: number | null;
  readonly feeTvlRatio1hPct?: number | null;
  /** Provider fee-scheduler flags (`pool_config.has_fee_scheduler` etc.). */
  readonly hasFeeScheduler?: boolean | null;
  readonly feeSchedulerActive?: boolean | null;
  /** Launchpad provenance (`launchpad`, e.g. pump.fun); absent = none. */
  readonly launchpad?: string | null;
  /** Measured per-pool base fee percent (never synthesized); absent = unknown. */
  readonly baseFeePct?: number | null;
  /**
   * Provider fee-collection mode (`pool_config.collect_fee_mode`): `0`
   * OutputToken (fees are taken in each swap's output token) or `1` OnlyY
   * (always token Y). Null/absent = unknown, never assumed.
   */
  readonly collectFeeMode?: number | null;
  readonly feeSchedule: FeeSchedule | null;
  readonly activationTimeMs: number | null;
  readonly isActive: boolean | null;
  /** Per-action access switches when the source carries them (all required). */
  readonly actionFlags?:
    | {
        readonly addLiquidity: boolean | null;
        readonly removeLiquidity: boolean | null;
        readonly swap: boolean | null;
      }
    | undefined;
  /** Token-safety projection from the read-only API; absent = unknown. */
  readonly safety?:
    | {
        readonly blacklisted: boolean | null;
        readonly verifiedX: boolean | null;
        readonly verifiedY: boolean | null;
        readonly freezeDisabledX: boolean | null;
        readonly freezeDisabledY: boolean | null;
      }
    | undefined;
  readonly circuitBreakerTripped: boolean | null;
  readonly actionsDisabled: boolean | null;
  readonly poolEnterEligibility: EnterEligibility;
  readonly supportsNativeLimitOrders: boolean;
  readonly feePctNow: number | null;
  readonly expectedAverageFeePct: number | null;
  readonly expectedFeeAprPct: number | null;
  readonly expectedFees24hUsd: number | null;
  readonly tokenXPriceUsd: number | null;
  readonly tokenYPriceUsd: number | null;
  readonly poolCreatedAtMs: number | null;
  readonly poolAgeHours: number | null;
  readonly observedAt: number;
  readonly holdHorizonMs: number;
  readonly statsSource: "dlmm-pro-api";
  readonly warnings: ReadonlyArray<string>;
}

export interface DlmmProMarketApi {
  readonly getPool: (poolAddress: string) => Effect.Effect<DlmmProPoolObservation | null, never>;
  readonly getTopPools: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<DlmmProPoolObservation>, never>;
}

export class DlmmProMarketService extends Context.Service<DlmmProMarketService, DlmmProMarketApi>()(
  "DlmmProMarketService",
) {}

// ─── Alert Service (proactive Telegram push alerts) ─────────────────────────

export type AlertType =
  | "position_out_of_range"
  | "range_warning"
  | "exit_executed"
  | "exit_failed"
  | "risk_rejection"
  | "fee_milestone"
  | "stablecoin_depeg"
  | "liquidity_drain"
  | "il_dominance"
  | "epoch_regression"
  | "engine_cycle_failed"
  | "engine_heartbeat_stale"
  | "safety_pause"
  | "settlement_failed"
  | "settlement_actualization_skipped"
  | "pnl_audit"
  | "test";

export type AlertSeverity = "info" | "warning" | "critical";

export interface EngineAlert {
  readonly type: AlertType;
  readonly severity: AlertSeverity;
  readonly message: string;
  readonly poolAddress?: string;
  /**
   * Position identity for position-originated alerts (OOR, range warning,
   * per-position exits). Included in the cooldown key so two positions on
   * the same pool throttle independently.
   */
  readonly positionId?: string;
  readonly data?: JsonValue;
}

export interface AlertApi {
  /**
   * Send an alert through every configured sink (local-first direct sinks and
   * the optional Prism Cloud relay). Applies per-rule cooldowns (persisted in
   * SQLite) and never fails: delivery errors are logged and swallowed so a
   * scan cycle is never blocked on alerts.
   */
  readonly sendAlert: (alert: EngineAlert) => Effect.Effect<void, never>;
  /**
   * Accumulate claimed fees (USD) and emit a fee_milestone alert each time the
   * running total crosses the next configured milestone. State is persisted.
   */
  readonly recordFeeClaim: (poolAddress: string, feeUsd: number) => Effect.Effect<void, never>;
}

export class AlertService extends Context.Service<AlertService, AlertApi>()("AlertService") {}

// ─── Copy-trading signals ───────────────────────────────────────────────────

export type CopySignalObservation = {
  readonly wallet: string;
  readonly poolAddress: string;
  readonly action: "ENTER" | "HOLD" | "REBALANCE";
  readonly confidence: number;
  readonly observedAt: number;
  readonly signature?: string;
};

export type CopySignalApi = {
  readonly getBoost: (poolAddress: string, now: number) => Effect.Effect<CopySignalResult, never>;
};

export type CopySignalResult = {
  readonly boost: number;
  readonly wallets: ReadonlyArray<string>;
  readonly ignored: number;
  /**
   * Verified copy-signal v2 summary for the queried pool. Present only when
   * the feed payload carried `v2Signals`; absent for v1-only feeds so legacy
   * consumers see an unchanged result shape. `action: null` with
   * `effectiveCapUsd: 0` is the fail-open/fail-closed outcome: no v2 signal
   * was trusted for this pool (invalid, expired, replayed, unbound, or no
   * pinned trust configured) and `reason` says why — never a silent no-op.
   */
  readonly v2?: CopySignalV2Result;
  /**
   * Allowlisted wallets whose Blizz verdict (`do_not_copy`) removed them
   * from this pool's boost set. Present only when the opt-in Blizz overlay
   * filtered a contributing wallet for this pool; absent otherwise (overlay
   * disabled, unknown/failing verdicts fail open, or no contributing wallet
   * was disqualified). Advisory only: local EXIT, v2 cap clamp, and replay
   * consumption are unaffected.
   */
  readonly blizzDisqualifiedWallets?: ReadonlyArray<string>;
};

/** Per-pool outcome of live copy-signal v2 verification (advisory only). */
export type CopySignalV2Result = {
  /** Newest verified envelope action for the pool, or null when none trusted. */
  readonly action: "ENTER" | "HOLD" | "REBALANCE" | "EXIT" | null;
  readonly confidence: number;
  /** Creator weight fraction in (0, 1]; 0 when no envelope was trusted. */
  readonly weight: number;
  /** `min(localCapUsd, localCapUsd * weight)` for ENTER; 0 otherwise. */
  readonly effectiveCapUsd: number;
  readonly seq: number | null;
  readonly creatorWallet: string | null;
  readonly creatorHandle: string | null;
  /** True when the newest verified envelope is a creator EXIT (hint only). */
  readonly creatorExitHint: boolean;
  /** Verified envelopes seen for this pool in the current feed batch. */
  readonly verified: number;
  /** Envelopes rejected in the current feed batch (all pools, fail-closed). */
  readonly rejected: number;
  /** First rejection code in the batch (e.g. `expired`), when any. */
  readonly rejectionCode: string | null;
  readonly reason: string;
};

export class CopySignalService extends Context.Service<CopySignalService, CopySignalApi>()(
  "CopySignalService",
) {}
