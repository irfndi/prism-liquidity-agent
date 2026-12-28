import type { VenueId } from "./venue.js";
import type { PoolKind } from "./pool-kind.js";
import type { LedgerKellyInputs } from "./lp-position-sizing.js";

export type AutonomousTokenMode = "off" | "shadow" | "canary" | "live";

/**
 * Where a pool's TVL/volume/fees came from. "datapi" measures real fees;
 * "geckoterminal" (DexScreener/GeckoTerminal overlay) measures real
 * volume/TVL but MODELS fees from volume × base-fee rate; "heuristic"
 * fabricates both. The measured-ness of volume and of fees is DERIVED from
 * this tag (see hasMeasuredVolume/hasMeasuredFees) — it is never stored as
 * separate booleans that could disagree with the source.
 */
export type StatsSource = "datapi" | "geckoterminal" | "heuristic";

/** StatsSource plus the never-recorded case (legacy rows/fixtures). */
export type StatsProvenance = StatsSource | "unknown";

/**
 * The PRODUCER behind a stats tag. `StatsSource` is a trust classification, not
 * a provenance record: its "geckoterminal" member is shared by two providers
 * that measure TVL differently — DexScreener's `liquidity.usd` and
 * GeckoTerminal's `reserve_in_usd`. A series whose provider changed is not
 * comparable (the delta is methodology, not liquidity), so the producer is
 * carried beside the tag and checked by
 * `hasCompatibleMeasuredStatsSource`.
 */
export type StatsProvider = "datapi" | "dexscreener" | "geckoterminal";

export type SettlementAsset = "SOL";

/** One direct-cash leg returned by a close tx (stablecoin leg or reward). */
export interface DirectLegAtomicLeg {
  readonly mint: string;
  readonly amountAtomic: string;
  readonly decimals?: number | undefined;
}

/**
 * Raw atomics behind `directLegProceedsUsd`: native SOL net lamports +
 * allowlisted-stablecoin legs/rewards that settlement jobs never sell. Stored
 * at exit so a transient price outage can be repriced at finalization.
 */
export interface DirectLegAtomics {
  readonly nativeSolAtomic: string;
  readonly legs: ReadonlyArray<DirectLegAtomicLeg>;
  readonly rewards: ReadonlyArray<DirectLegAtomicLeg>;
}

export type TokenCandidateState =
  | "discovered"
  | "observing"
  | "eligible"
  | "entered"
  | "cooling_down"
  | "rejected";

export type ExecutionOperationType = "entry" | "exit" | "rollback" | "settlement";

export type ExecutionOperationStatus =
  | "planned"
  | "prepared"
  | "submitted"
  | "confirmed"
  | "retryable"
  | "failed";

export type SettlementJobStatus =
  | "pending"
  | "prepared"
  | "submitted"
  | "confirmed"
  | "retryable"
  | "terminal";

export interface TokenCandidateRecord {
  readonly id: string;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly state: TokenCandidateState;
  readonly healthyScanCount: number;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly eligibleAt: number | null;
  readonly enteredAt: number | null;
  readonly cooldownUntil: number | null;
  readonly rejectionReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ExecutionOperationRecord {
  readonly id: string;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly candidateId: string | null;
  readonly positionId: string | null;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly operationType: ExecutionOperationType;
  readonly status: ExecutionOperationStatus;
  readonly amountAtomic: string | null;
  readonly txSignature: string | null;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SettlementJobRecord {
  readonly id: string;
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly positionId: string;
  readonly poolAddress: string;
  readonly tokenMint: string;
  readonly amountAtomic: string;
  readonly destinationAsset: SettlementAsset;
  readonly status: SettlementJobStatus;
  readonly attempts: number;
  readonly nextRetryAt: number | null;
  readonly txSignature: string | null;
  readonly confirmedOutputAtomic: string | null;
  readonly outputUsd: number | null;
  readonly executionCostUsd: number | null;
  readonly finalizedAt: number | null;
  readonly realizedPnlUsd: number | null;
  /**
   * Set when an impact-chunked sale's remainder job could not be persisted:
   * the job carries the chunk proceeds but stays unconfirmed until the
   * remainder job is durably queued (prevents premature partial finalization).
   */
  readonly chunkRemainderAtomic?: string | null | undefined;
  /**
   * Atomic claim lease (#615): the worker currently owning quote→submit for
   * this job and its lease expiry (epoch ms). DB-managed by
   * `claimSettlementJob`/`releaseSettlementJobClaim` only — `saveSettlementJob`
   * never writes these; a stale worker's save cannot forge or steal a claim.
   * Absent/null = unclaimed. Legacy rows and rejected claims read null.
   */
  readonly claimOwner?: string | null | undefined;
  readonly claimExpiresAt?: number | null | undefined;
  readonly expiresAt: number;
  readonly error: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SafetyPauseRecord {
  readonly walletAddress: string;
  readonly agentInstanceId: string;
  readonly reason: string;
  readonly triggeredAt: number;
  readonly resolvedAt: number | null;
}

// ─── Pool & Bin ──────────────────────────────────────────────────────────────

export interface BinData {
  binId: number;
  price: number;
  reserveX: bigint;
  reserveY: bigint;
  liquiditySupply: bigint;
}

export interface BinArray {
  lowerBinId: number;
  upperBinId: number;
  bins: BinData[];
  activeBinId: number;
  binStep?: number;
  /**
   * False when per-bin reserves were NOT fetched from on-chain bin arrays
   * (e.g. the SDK call failed). Metrics must treat bin-derived signals as
   * "unknown" rather than fabricating them. Undefined is treated as known
   * for backward compatibility with stored snapshots and test fixtures.
   */
  reservesKnown?: boolean | undefined;
  /**
   * Replay-only captured bin-utilization scalar (schema v30): routine
   * snapshots store `bins: []`, so tick metrics would derive utilization
   * 0 (known-bad) instead of the value live computed from full bins at
   * capture. `snapshotsToTicks` sets this from the persisted scalar;
   * `computeBinUtilization` uses it only when `bins` is empty. Live fetches
   * never set it (real bins always present).
   */
  binUtilizationOverride?: number | undefined;
}

export interface PoolState {
  address: string;
  tokenX: string;
  tokenY: string;
  tokenXSymbol: string;
  tokenYSymbol: string;
  tvlUsd: number;
  /**
   * Fixed-point micro-USD quantization of `tvlUsd` (F8, `engine/fixed-usd.ts`),
   * a safe integer number set once where provider TVL enters the decision path;
   * `tvlUsd` stays for display. Absent on legacy/hydrated rows — the F8 gates
   * re-quantize `tvlUsd` through the same contract.
   */
  tvlUsdMicro?: number | undefined;
  volume24hUsd: number;
  fees24hUsd: number;
  apr: number;
  activeBinId: number;
  binStep: number;
  currentPrice: number;
  timestamp: number;
  /**
   * Venue pool kind (multi-venue seam, engine/pool-kind.ts). Optional so
   * legacy fixtures/mocks compile; absent means unknown, never assumed. The
   * live adapter tags every pool it serves "dlmm" today.
   */
  poolKind?: PoolKind | undefined;
  /**
   * Unified spacing in basis points: DLMM binStep as-is, CLMM tickSpacing
   * (1 tick = 1bp). Optional/unknown where the venue has no spacing.
   */
  spacingBps?: number | undefined;
  /**
   * Where tvl/volume/fees came from, in resolution order:
   * "datapi" > "geckoterminal" > "heuristic". The "geckoterminal" tag covers
   * both measured secondary providers (DexScreener first, GeckoTerminal
   * fallback); "datapi" = real Meteora Data API values (and the only source of
   * safety signals — blacklist/freeze/verified/farm); "geckoterminal" = real
   * 24h volume + reserve TVL with fees derived from real volume × the pool's
   * base-fee rate; "heuristic" = on-chain reserves × price with modeled
   * turnover (FABRICATED volume/fees, last-resort safety net only).
   * Volume-authenticity and the fee/IL ratio are only meaningful for
   * non-heuristic stats; gates skip them when heuristic.
   */
  statsSource?: StatsSource | undefined;
  /**
   * The concrete producer behind `statsSource` (see `StatsProvider`). The shared
   * "geckoterminal" tag is emitted by DexScreener AND GeckoTerminal, so TVL
   * velocity / drain detection compares this too — a provider switch must never
   * read as a real TVL move. Undefined on legacy/heuristic observations.
   */
  statsProvider?: StatsProvider | undefined;
  /**
   * Whether the pool has an LM farm, from the Data API's `has_farm`. Only set
   * when statsSource is "datapi"; undefined otherwise (unknown).
   */
  hasFarm?: boolean | null | undefined;
  /**
   * Farm reward APR (annualized percent) from the Data API's `farm_apr`.
   * Null/undefined when the pool has no farm or the APR is unknown.
   */
  farmAprPct?: number | null | undefined;
  /**
   * Per-pool base fee percent from the Data API (`base_fee_pct`), datapi
   * only. The generic `0.0025 + binStep/1e4` model can overstate this by
   * ~4x; consumers that need the real rate (authenticity fee band, launch
   * base-fee gate on live pools) read it here instead of modeling.
   */
  baseFeePct?: number | null | undefined;
  /**
   * Per-pool VARIABLE fee percent from the Data API (`dynamic_fee_pct`),
   * datapi only. This is the variable component ALONE (R28): the regime load is
   * `dynamicFeePct / baseFeePct`, never `(dynamic − base) / base`. Null/
   * undefined when the API omits it — the dynamic-fee regime gates then report
   * unknown rather than a fabricated ratio.
   */
  dynamicFeePct?: number | null | undefined;
  /**
   * Exact local base-fee fraction from the loaded DLMM client's zero-RPC
   * `getFeeInfo()` (or `DLMM.calculateFeeInfo`). Feeds modeled secondary/
   * heuristic fee estimates instead of the crude `0.0025 + binStep/1e4`
   * fallback. Never marks fees as measured — `hasMeasuredFees` stays
   * Data-API-only.
   */
  baseFeeRate?: number | null | undefined;
  /**
   * Fee/TVL ratio windows (percent per window) from the Data API stats:
   * keys "30m" | "1h" | "2h" | "4h" | "12h" | "24h" when present. Feeds the
   * stable-fee (min-across-windows) computations; absent entries are
   * unassessable, never zero.
   */
  feeYieldWindows?: Readonly<Record<string, number>> | undefined;
  /**
   * Per-token USD prices from the stats source (Data API `token_x/y.price`,
   * or the secondary providers' base/quote prices). Null/undefined = unknown
   * — never fabricated. The Y (quote) price (#325) converts paper CLMM marks
   * from quote units to USD; an unknown quote price falls back to the legacy
   * quote-as-$1 valuation.
   */
  tokenXPriceUsd?: number | null | undefined;
  tokenYPriceUsd?: number | null | undefined;
}

/** A usable USD price is finite and positive; anything else is unknown (null). */
export function positivePriceOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}

/** Current USD price of the pool's quote token (token Y), or null when unknown. */
export function poolQuotePriceUsd(pool: Pick<PoolState, "tokenYPriceUsd">): number | null {
  return positivePriceOrNull(pool.tokenYPriceUsd);
}

/**
 * Whether a pool's TVL/volume came from a MEASURED source. Datapi and the
 * secondary-source tag (DexScreener/GeckoTerminal) carry real volume/TVL;
 * "heuristic" is fabricated and undefined is unknown. Fee measurement is a
 * separate datapi-only contract — secondary fees remain modeled.
 */
export function isMeasuredStatsSource(
  source: PoolState["statsSource"],
): source is "datapi" | "geckoterminal" {
  return source === "datapi" || source === "geckoterminal";
}

/** Fees are measured ONLY by the Data API; modeled secondary/heuristic fees never count. */
export function hasMeasuredFees(metrics: Pick<PoolMetrics, "provenance">): boolean {
  return metrics.provenance === "datapi";
}

/** Volume/TVL are real for datapi and the measured secondary sources. */
export function hasMeasuredVolume(metrics: Pick<PoolMetrics, "provenance">): boolean {
  return metrics.provenance === "datapi" || metrics.provenance === "geckoterminal";
}

/** One observation's stats provenance: the trust tag plus the producer. */
export interface MeasuredStatsProvenance {
  readonly source: StatsSource | undefined;
  readonly provider: StatsProvider | undefined;
}

/**
 * Two observations are source-compatible for TVL velocity / drain detection
 * only when both come from the SAME measured provider. A trust-tag switch, a
 * heuristic/undefined legacy snapshot, or a PRODUCER change under the shared
 * "geckoterminal" tag is never comparable — a methodology change, a provider
 * fail-through or a fetch-failure zero must not read as a real TVL move.
 *
 * The producer is compared only when BOTH sides carry one: a legacy row (and a
 * replayed snapshot captured before v53) has no recorded producer, and the
 * pre-v53 tag comparison is the most we can honestly do there.
 */
export function hasCompatibleMeasuredStatsSource(
  current: MeasuredStatsProvenance,
  reference: MeasuredStatsProvenance,
): boolean {
  if (!isMeasuredStatsSource(current.source) || !isMeasuredStatsSource(reference.source)) {
    return false;
  }
  if (current.source !== reference.source) return false;
  if (current.provider !== undefined && reference.provider !== undefined) {
    return current.provider === reference.provider;
  }
  return true;
}

/**
 * Restore `provenance` on metrics persisted before the provenance field
 * existed (audit-trail JSON rows carry the old boolean pair instead).
 * Derives the tag from those booleans with the same semantics computeMetrics
 * used; rows already carrying provenance pass through untouched.
 */
export function withDerivedProvenance(metrics: PoolMetrics): PoolMetrics {
  if (metrics.provenance !== undefined) return metrics;
  // SAFETY: pre-provenance persisted rows are the only input here; the legacy
  // boolean fields are read defensively (absent = false) and never written.
  const legacy = metrics as PoolMetrics & {
    feeIlRatioKnown?: boolean | undefined;
    volumeAuthenticityKnown?: boolean | undefined;
  };
  const provenance: StatsProvenance =
    legacy.feeIlRatioKnown === true
      ? "datapi"
      : legacy.volumeAuthenticityKnown === true
        ? "geckoterminal"
        : "heuristic";
  return { ...metrics, provenance };
}

export interface PoolSnapshot {
  poolAddress: string;
  /** Venue identity (migration v41); absent/legacy rows read as meteora-dlmm. */
  venue?: VenueId | undefined;
  timestamp: number;
  activeBinId: number;
  tvlUsd: number;
  volume24hUsd: number;
  fees24hUsd: number;
  apr: number;
  currentPrice: number;
  binStep: number;
  tokenXSymbol: string;
  tokenYSymbol: string;
  binArray: BinArray;
  /**
   * Where the snapshot's tvl/volume/fees came from — persisted so a replay tick
   * keeps the live stats-source trust model (a `datapi` snapshot replays as
   * `datapi` and the measured-fee-rate authenticity gate applies; an
   * `heuristic`/unknown snapshot replays gate-off). Optional at the type level
   * because legacy capture sites (and the off-limits live capture in program.ts)
   * may omit it; the DB layer normalizes an omitted value to `"heuristic"` on
   * write and always restores a concrete member, so NO replayed tick is left
   * `undefined`. Conservative fail-closed default: a snapshot whose provenance
   * was never recorded is treated as fabricated (`heuristic`), NOT datapi.
   */
  statsSource?: StatsSource | undefined;
  /**
   * The concrete secondary provider behind `statsSource` (schema v53). Two
   * snapshots whose tags agree but whose providers differ are NOT comparable —
   * DexScreener and GeckoTerminal measure TVL differently — so this is
   * persisted beside the tag and checked by TVL velocity / drain detection.
   * Undefined on legacy rows: an unknown producer on both sides of a
   * comparison is compared as before (the pre-v53 behaviour), never guessed.
   */
  statsProvider?: StatsProvider | undefined;
  /**
   * Capture-time enrichments (schema v30) persisted so replay can reproduce
   * live gates faithfully instead of approximating from 24h aggregates.
   * All optional/null for legacy rows: mints blank, farm/windows unknown,
   * binUtilization unknown (replay tolerates as before). Values are those
   * observed live at capture: leg mints from PoolState, farm + fee windows
   * + base fee from the Data API stats of that cycle, binUtilization
   * computed from the freshly fetched bins (present even when the stored
   * bin_array_json is the lightweight empty-bins form).
   */
  tokenXMint?: string | undefined;
  tokenYMint?: string | undefined;
  hasFarm?: boolean | null | undefined;
  farmAprPct?: number | null | undefined;
  feeTvlRatio30m?: number | null | undefined;
  feeTvlRatio1h?: number | null | undefined;
  feeTvlRatio2h?: number | null | undefined;
  feeTvlRatio4h?: number | null | undefined;
  feeTvlRatio12h?: number | null | undefined;
  feeTvlRatio24h?: number | null | undefined;
  baseFeePct?: number | null | undefined;
  binUtilization?: number | null | undefined;
  reservesKnown?: boolean | null | undefined;
}

/** Narrow projection of `PoolSnapshot` read by the price-drift / ~24h-change /
 *  liquidity-drain anchor query (`getSnapshotPriceAnchors`). */
export type SnapshotAnchor = Pick<
  PoolSnapshot,
  | "poolAddress"
  | "timestamp"
  | "tvlUsd"
  | "volume24hUsd"
  | "currentPrice"
  | "statsSource"
  | "statsProvider"
>;

// ─── Read-only Raydium market observations ───────────────────────────────────
// Raydium pools are OBSERVABILITY ONLY in Prism: they are never added to the
// Meteora DLMM scan set, risk gates, execution paths, or `pool_snapshots`
// replay tables. These types and the dedicated `raydium_pool_snapshots` table
// keep the two venues structurally separated.

export type RaydiumVenue = "raydium-amm-v4" | "raydium-clmm" | "raydium-cpmm";

export interface RaydiumSnapshotToken {
  readonly mint: string;
  readonly symbol: string;
  readonly decimals: number;
}

export interface RaydiumPoolSnapshot {
  readonly poolAddress: string;
  readonly timestamp: number;
  readonly protocol: "raydium";
  readonly venue: RaydiumVenue;
  readonly programId: string;
  readonly poolType: string;
  readonly pairName: string;
  readonly tokenA: RaydiumSnapshotToken;
  readonly tokenB: RaydiumSnapshotToken;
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
  readonly hasDynamicFee: boolean | null;
  readonly feeOn: string | null;
  readonly marketId: string | null;
  readonly configId: string | null;
  readonly priceNative: number | null;
  readonly tokenAPriceUsd: number | null;
  readonly tokenBPriceUsd: number | null;
  readonly poolCreatedAtMs: number | null;
  readonly poolAgeHours: number | null;
  readonly poolAgeSource: string | null;
  readonly statsSource: string;
}

/**
 * Paper-only Orca Whirlpool simulated position (isolated ledger; never live).
 * Symbols/decimals are nullable: the Orca API may omit them, and the lane
 * fails closed (no admission) when decimals are unknown — a fabricated
 * decimal assumption would silently rescale the native price.
 */
export interface OrcaPaperPositionRecord {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly venue: "orca-whirlpool";
  readonly pairName: string;
  readonly tokenXMint: string;
  readonly tokenXSymbol: string | null;
  readonly tokenXDecimals: number | null;
  readonly tokenYMint: string;
  readonly tokenYSymbol: string | null;
  readonly tokenYDecimals: number | null;
  readonly entryPriceNative: number;
  /** Quote-token (tokenY) USD price captured at entry; null when unknown. */
  readonly entryQuotePriceUsd: number | null;
  readonly entryTick: number | null;
  readonly lowerTick: number | null;
  readonly upperTick: number | null;
  readonly tickSpacing: number | null;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesUsd: number;
  readonly entryFeeAprPct: number | null;
  readonly entryTvlUsd: number;
  readonly entryFeeRatePpm: number | null;
  readonly entryPoolAgeHours: number | null;
  readonly openedAt: number;
  readonly lastAccruedAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
}

/**
 * Paper-only Meteora DLMM Pro simulated position (isolated ledger; never live).
 * Mirrors the Orca paper row shape; the venue's own tick grid/activation rules
 * are validated before any row is created (see `engine/dlmm-pro-paper-service.ts`).
 */
export interface DlmmProPaperPositionRecord {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly venue: "meteora-dlmm-pro";
  readonly pairName: string;
  readonly tokenXMint: string;
  readonly tokenXSymbol: string | null;
  readonly tokenXDecimals: number | null;
  readonly tokenYMint: string;
  readonly tokenYSymbol: string | null;
  readonly tokenYDecimals: number | null;
  readonly entryPriceNative: number;
  /** Quote-token (tokenY) USD price captured at entry; null when unknown. */
  readonly entryQuotePriceUsd: number | null;
  readonly entryTick: number | null;
  readonly lowerTick: number | null;
  readonly upperTick: number | null;
  readonly tickSpacing: number | null;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesUsd: number;
  readonly entryFeeAprPct: number | null;
  readonly entryTvlUsd: number;
  readonly entryFeeRatePpm: number | null;
  readonly entryPoolAgeHours: number | null;
  readonly openedAt: number;
  readonly lastAccruedAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
}

/** Paper-only Raydium CLMM simulated position (isolated ledger; never live). */
export interface RaydiumPaperPositionRecord {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly venue: RaydiumVenue;
  readonly pairName: string;
  readonly tokenAMint: string;
  readonly tokenASymbol: string;
  readonly tokenADecimals: number;
  readonly tokenBMint: string;
  readonly tokenBSymbol: string;
  readonly tokenBDecimals: number;
  readonly entryPriceNative: number;
  /** Quote-token (tokenB) USD price captured at entry; null when unknown. */
  readonly entryQuotePriceUsd: number | null;
  readonly lowerPrice: number;
  readonly upperPrice: number;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly cumulativeFeesUsd: number;
  readonly entryFeeAprPct: number | null;
  readonly entryTvlUsd: number;
  readonly entryFeeRate: number | null;
  readonly entryPoolAgeHours: number | null;
  readonly openedAt: number;
  readonly lastAccruedAt: number;
  readonly closedAt: number | null;
  readonly closeReason: string | null;
  readonly realizedPnlUsd: number | null;
}

/** Integer-exact fee/IL model inputs quantized at the ingestion edge
 *  (`engine/fee-il-model.ts`); the `fee-il` Blood kernel and the frozen
 *  replay oracle read these, never the float ratio. */
export interface FeeIlModelFacts {
  readonly feesNano: bigint;
  readonly tvlNano: bigint;
  readonly ratioPpt: bigint;
  readonly elapsedMs: bigint;
  readonly concPpb: bigint;
  readonly hasDrift: boolean;
  readonly binStep: bigint;
}

export interface PoolMetrics {
  pool: PoolState;
  binArray: BinArray;
  tvlVelocity: number; // % change in TVL over last N intervals
  feeIlRatio: number;
  /** Integer model inputs for the fee/IL decision gates (absent on legacy or
   *  hand-built rows; the gates then apply their out-of-domain policy). */
  readonly feeIlModel?: FeeIlModelFacts | null | undefined;
  volumeAuthenticity: number; // 0–1 score (0 when unknown)
  /** Integer milli-unit score (0–1000) the authenticity gates compare without
   *  dividing; absent on legacy/hydrated rows, recovered via volumeAuthMilliOf. */
  readonly volumeAuthenticityMilli?: number | undefined;
  binUtilization: number; // active bins / total bins (0 when unknown)
  /** Integer stocked-bin count and bin-array length the utilization gates
   *  cross-multiply (F7); absent on replay captures that only carry the
   *  scalar `binUtilizationOverride`. */
  readonly binUtilizationActive?: number | undefined;
  readonly binUtilizationTotal?: number | undefined;
  /**
   * Single provenance tag replacing the former volumeAuthenticityKnown /
   * feeIlRatioKnown boolean pair: measured-ness is derived via
   * hasMeasuredVolume()/hasMeasuredFees() so the flags can never disagree
   * with the source. Fees are measured ONLY for "datapi" (secondary fees are
   * a binStep base-rate MODEL on real volume; the modeled fee/IL ratio is
   * excluded from every gate — it can overstate economics). Volume/TVL are
   * real for "datapi" and "geckoterminal"; "heuristic"/"unknown" know
   * nothing and every auth gate skips.
   */
  readonly provenance: StatsProvenance;
  /** False when real per-bin reserves were unavailable — util gates must skip. */
  readonly binUtilizationKnown: boolean;
  /**
   * Farm reward APR (annualized percent) for scoring. Null when the pool has
   * no farm or farm status is unknown (heuristic stats); a farm pool with an
   * unknown APR reports 0 (known farm, no current reward rate).
   */
  readonly farmAprPct: number | null;
  /**
   * Net active-bin drift (bins) across the recent-bin history — positive when
   * price has been rising. Optional: the weightedEntryScore momentum term and
   * the ENTER confidence boost read it only when the caller computed it
   * (program.ts computes it after metrics construction and derives a
   * momentum-aware copy).
   */
  readonly netDriftBins?: number;
}

/** Recent price reference used to estimate impermanent loss from drift. */
export interface PriceDriftContext {
  readonly previousPrice?: number | undefined;
  readonly previousTimestamp?: number | undefined;
}

// ─── Signal Staging ──────────────────────────────────────────────────────────

export interface SignalSnapshot {
  readonly poolAddress: string;
  readonly timestamp: number;
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly tvlUsd: number;
  readonly tvlVelocity: number;
  readonly volatilityStddev: number;
  readonly binStep: number;
  readonly action: ActionType;
  readonly confidence: number;
  /** Lane that produced the decision (positionMode; null = normal lane). */
  readonly positionMode?: string | null | undefined;
  /**
   * Provenance known-flags captured with the signal (schema v34): whether each
   * signal was MEASURED at decision time — fee/IL datapi-only
   * (`hasMeasuredFees`), volume authenticity measured-source
   * (`hasMeasuredVolume`), bin utilization from stocked bins
   * (`binUtilizationKnown`). Evolution training excludes a row per-signal when
   * its flag is not known. Absent = unknown provenance (stored 0, fail-closed).
   */
  readonly feeIlKnown?: boolean | undefined;
  readonly volumeAuthKnown?: boolean | undefined;
  readonly binUtilKnown?: boolean | undefined;
}

// ─── Position ────────────────────────────────────────────────────────────────

export interface Position {
  id: string;
  poolAddress: string;
  poolName: string;
  lowerBinId: number;
  upperBinId: number;
  liquidityShares: bigint;
  depositedUsd: number;
  currentValueUsd: number;
  unrealizedPnlUsd: number;
  feesEarnedUsd: number;
  openedAt: number;
  /** Pool leg mints when persisted (per-token cap); absent/unknown on legacy rows. */
  tokenXMint?: string | null | undefined;
  tokenYMint?: string | null | undefined;
}

// ─── Agent Decision ───────────────────────────────────────────────────────────

export type ActionType = "HOLD" | "REBALANCE" | "EXIT" | "ENTER";

// ─── DLMM entry strategy shapes (Meteora StrategyType) ───────────────────────

/**
 * Concrete Meteora DLMM deposit distribution for position creation:
 * - `spot` — uniform across the range (StrategyType.Spot).
 * - `curve` — concentrated around the active bin (StrategyType.Curve); suits
 *   calm, mean-reverting pools.
 * - `bidask` — weighted toward the range edges (StrategyType.BidAsk); suits
 *   trending / one-sided-leaning deployment.
 */
export type EntryStrategySpec = "spot" | "curve" | "bidask";

/**
 * ENTRY_STRATEGY_TYPE config value. `auto` resolves per pool from recent
 * volatility/trend metrics in the decision loop (see recommendStrategy);
 * anything else is used as-is. Default: `spot`.
 */
export type EntryStrategyType = EntryStrategySpec | "auto";

/** How a live entry was funded, as executed by the adapter. */
export type EntryDepositMode = "two-sided" | "single-sided-x" | "single-sided-y";

export interface RebalanceParams {
  newLowerBinId: number;
  newUpperBinId: number;
  slippageBps: number;
  /** Atomic top-up redeposited with the rebalance (runner scale-in adds fresh
   *  quote capital; the compound path tops up just-claimed fees). */
  topUp?: { amountXAtomic: bigint; amountYAtomic: bigint };
  /** USD value of the top-up (cost-basis bookkeeping — the executor must not
   *  re-derive sizing). */
  topUpUsd?: number;
  /**
   * The band move came from the runner scale-in trigger but carries no top-up,
   * because the capital policy would not fund the increment. The anchor price
   * and step count must still advance — otherwise the same price-step trigger
   * re-fires every cycle and re-issues an identical rebalance for the
   * execution cost. Provenance, not funding.
   */
  launchScaleIn?: boolean;
  /**
   * Deterministic dip-ladder repositioning only (runner chase-up / paper
   * relist): the target range deliberately does NOT contain the active bin.
   * Risk gate 7 honors this flag for engine-originated decisions; agent
   * proposals are still containment-checked unconditionally (gate 8), so an
   * advisor cannot use it to move liquidity out of range.
   */
  allowOutsideActiveBin?: boolean;
  /** Deposit distribution for the redeposit. Unset preserves the position's
   *  entry shape; the reshape edge-flip sets "bidask" near range edges. */
  strategySpec?: EntryStrategySpec | undefined;
}

/** Pool leg a forced single-sided deposit funds ("x" | "y"). */
export type EntrySingleSidedSide = "x" | "y";

/**
 * Explicit below-spot one-sided entry plan: the band sits wholly below the
 * active bin, is funded single-sided in the quote leg (Y), and carries its
 * exact bin bounds so the ENTER gates, the dispatcher (live and paper) and the
 * recorded position all fund the same band. Producers:
 *  - the normal lane's opt-in below-spot BidAsk entry
 *    (`NORMAL_ENTRY_BELOW_SPOT_BIDASK_ENABLED=true`, `strategySpec: "bidask"`,
 *    band width decoupled from dip depth, `engine/normal-bidask-entry.ts`);
 *  - the hot-window lane's opt-in single-sided SOL bid
 *    (`HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED=true`, the lane's configured
 *    `HOT_WINDOW_ENTRY_STRATEGY_TYPE`, upper edge one empty bin under market
 *    and lower edge at the configured depth,
 *    `engine/hot-window-sol-bid.ts`).
 */
export interface BelowSpotBidAskPlan {
  readonly strategySpec: EntryStrategySpec;
  readonly forceSingleSided: "y";
  readonly lowerBinId: number;
  readonly upperBinId: number;
  /** Positive bin depth of the target dip below the active bin. */
  readonly dipOffsetBins: number;
  readonly dipOffsetPct: number;
  readonly bandBins: number;
}

export interface AgentDecision {
  action: ActionType;
  poolAddress: string;
  confidence: number;
  reasoning: string;
  rebalanceParams?: RebalanceParams;
  positionSizeUsd?: number;
  /**
   * Identity of the position this decision targets (live: the on-chain
   * position pubkey; paper: the synthetic `paper-…` id). Undefined for
   * pool-level decisions — ENTERs for a new position and the default
   * positionless HOLD. EXIT/REBALANCE/HOLD decisions on a held position
   * always carry it so execution and accounting hit the right row when a
   * pool holds multiple positions.
   */
  positionId?: string | undefined;
  /** Position lifecycle mode carried on the decision so execution stamps the
   *  row. "fallen-angel" (Wave 19) and "launch" (Launch Mode v2) enter with
   *  lane-specific exits; "normal-bidask" is the opt-in below-spot resting
   *  bid whose lifecycle is `engine/normal-bidask-lifecycle.ts`; undefined
   *  for standard positions. */
  positionMode?: "fallen-angel" | "launch" | "hot-window" | "normal-bidask" | undefined;
  /** Lane-resolved deposit distribution for ENTERs (e.g. launch lane shape
   *  via LAUNCH_ENTRY_STRATEGY_TYPE). Undefined uses the cycle-global
   *  resolution in the execution tail. Recorded on the ENTER event. */
  entryStrategySpec?: EntryStrategySpec | undefined;
  /** Normal-lane TA entry anchoring (bear lane): whole-range dip offset in
   *  bins (support shift or limit-proxy dip). Runner/launch dip derivation
   *  in the execution tail takes precedence when it applies. */
  entryDipOffsetBins?: number | undefined;
  /** Force the below-market range single-sided in the quote leg (tokenY);
   *  a two-sided support shift leaves this unset. */
  entrySingleSidedSide?: EntrySingleSidedSide | undefined;
  /** Opt-in below-spot one-sided plan with explicit bin bounds and a forced
   *  quote leg Y (normal-lane BidAsk or the hot-window single-sided SOL bid).
   *  Execution prefers its bounds/side over the dispatcher defaults. */
  entryBelowSpotBidAsk?: BelowSpotBidAskPlan | undefined;
  /** Serialized TP-ladder JSON (see engine/tp-ladder.ts) for FA positions. */
  tpLadderJson?: string | undefined;
  /** Invalidation stop price for FA positions. */
  invalidationStopPrice?: number | undefined;
  /** Normal-lane support-anchored asymmetric range plan (SUPPORT_RANGE_ENABLED).
   *  Carries the explicit bin bounds, support anchor and 50:50 allocation
   *  target recorded on ENTER + used for support-invalidation/timebox exits. */
  entrySupportRange?: SupportRangePlan | undefined;
}

// ─── Agent Proposals ───────────────────────────────────────────────────────────

/**
 * How an external harness (CLI/MCP) may influence execution:
 * - `autonomous` — the engine trades on its deterministic chain alone;
 *   queued proposals are stored/readable but never applied.
 * - `supervised` — ENTER/REBALANCE execute only with a human-approved queued
 *   proposal; deterministic EXIT stays free. No sync advisor prompts.
 */
export type AgentProposalMode = "autonomous" | "supervised";

export interface AgentProposal extends AgentDecision {
  readonly proposalId: string;
  readonly proposedAt: number;
  readonly expiresAt: number;
  /** Surface that enqueued the proposal (`prism propose` CLI or `prism mcp`). */
  readonly source: "cli" | "mcp";
  /** Harness attribution (T3 Code, OpenCode, Claude Code, Hermes, Muse, ...). */
  readonly sourceAgent?: string;
  readonly originalAction?: ActionType;
  readonly originalConfidence?: number;
  readonly status: "pending" | "approved" | "executing" | "rejected";
}

export interface AgentPolicySnapshot {
  readonly mode: AgentProposalMode;
  readonly proposalsQueued: number;
  readonly lastProposalAt: number | null;
  readonly hardCaps: {
    readonly maxPositionSizePct: number;
    readonly maxRebalanceRangeBins: number;
    readonly minProposalConfidence: number;
    readonly proposalStaleMs: number;
  };
}

export interface ProposalValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
  readonly adjustedDecision?: AgentDecision;
}

// ─── Memory ──────────────────────────────────────────────────────────────────

export type MemoryCategory = "pattern" | "warning" | "outcome";

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  content: string;
  poolAddress?: string | undefined;
  outcome?: "profit" | "loss" | "neutral" | undefined;
  pnlUsd?: number | undefined;
  confidence?: number | undefined;
  createdAt: number;
  expiresAt: number;
}

// ─── Agent Cycle ──────────────────────────────────────────────────────────────

export interface AgentCycle {
  cycleId: string;
  startedAt: number;
  completedAt?: number;
  poolsScanned: number;
  poolsDecided: number;
  poolsExecuted: number;
  poolsFailed: number;
  /** New pools not evaluated this cycle because SCAN_CYCLE_BUDGET_MS was
   * exhausted (held pools are never budget-skipped). Optional so legacy /
   * fixture constructors still typecheck. */
  poolsBudgetSkipped?: number;
  /** New pools skipped because the read pool's remaining daily RPC allowance
   * reached RPC_HELD_RESERVE_PCT (held pools are never reserve-skipped). */
  poolsRpcReserveSkipped?: number;
  decisions: AgentDecision[];
  totalGasCostSol: number;
  paperTrading: boolean;
  /**
   * Per-cycle rolling realized-PnL halt verdict (REALIZED_PNL_HALT_*). Computed
   * once at cycle start from the DB and threaded into the risk context so a
   * single cycle shares one consistent verdict across every ENTER lane
   * (bounded churn, market, runner, launch). Recomputed next
   * cycle — auto-lifts on recovery.
   */
  rollingRealizedPnlHalted: boolean;
  /**
   * Opt-in fractional-Kelly inputs (`KELLY_SIZING_ENABLED`): closed-ledger
   * stats read once at cycle start. Null/unset means Kelly sizing is off or
   * the ledger read failed — sizing stays at the full multiplier.
   */
  readonly kellySizeInputs?: LedgerKellyInputs | null;
}

// ─── Backtest ─────────────────────────────────────────────────────────────────

export interface BacktestResult {
  poolAddress: string;
  startDate: number;
  endDate: number;
  initialValueUsd: number;
  finalValueUsd: number;
  totalFeesUsd: number;
  totalIlUsd: number;
  netPnlUsd: number;
  totalRebalances: number;
  winRate: number;
  sharpeRatio: number;
  /**
   * ENTER attempts: every tick where the replay evaluated an entry (pre-filter
   * rejections, risk rejections, and admits all count, so
   * enterAttempts === admitted + sum(rejectionsByReason)).
   * Optional so legacy/fixture constructors still typecheck;
   * runBacktestFromTicks always populates the census fields.
   */
  readonly enterAttempts?: number;
  readonly admitted?: number;
  readonly rejectionsByReason?: Readonly<Record<string, number>>;
  readonly exitsByReason?: Readonly<Record<string, number>>;
  readonly winrateByExitReason?: Readonly<Record<string, number>>;
  readonly avgHoldHoursByExitReason?: Readonly<Record<string, number>>;
}

// ─── Signal Weights (Darwinian weighting) ────────────────────────────────────

export interface SignalWeights {
  readonly feeIlRatio: number;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly tvlUsd: number;
  readonly tvlVelocity: number;
  readonly updatedAt: number;
}

// ─── Pool Cooldown ──────────────────────────────────────────────────────────

export interface PoolCooldown {
  readonly poolAddress: string;
  readonly cooldownUntil: number;
  readonly reason: string;
  readonly consecutiveOorExits: number;
}

// ─── Agent state snapshots ──────────────────────────────────────────────────

/** Per-position row exposed by the read-only harness status surface. */
export interface PositionSnapshot {
  readonly poolAddress: string;
  /** Position identity (live pubkey / paper synthetic id) — disambiguates multiple positions on one pool. */
  readonly positionId: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly depositedUsd: number;
  readonly currentValueUsd: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly lastAction: "ENTER" | "EXIT" | "REBALANCE" | "HOLD";
  readonly lastActionAt: number;
  readonly hoursHeld: number;
}

export interface DecisionSnapshot {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly executed: boolean;
}

export interface PortfolioSnapshot {
  readonly totalValueUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly realizedPnlUsd: number;
  readonly openPositions: number;
  readonly maxPositions: number;
  readonly walletBalanceUsd: number;
}

/**
 * Point-in-time program state published by AgentStateService and rendered by
 * the HTTP status server. Lives here (not state-service.ts) so services.ts can
 * name it without a type-only edge back into the service implementation.
 */
export interface PrismStateSnapshot {
  readonly programStartTime: number;
  readonly scanCount: number;
  readonly lastCycleAt: number | null;
  readonly portfolio: PortfolioSnapshot;
  readonly positions: ReadonlyArray<PositionSnapshot>;
  readonly recentDecisions: ReadonlyArray<DecisionSnapshot>;
  readonly agentPolicy: AgentPolicySnapshot;
  readonly pendingProposals: ReadonlyArray<AgentProposal>;
}

// ─── Shared JSON value ──────────────────────────────────────────────────────

/**
 * A JSON-serializable value graph. Used where external/opaque JSON payloads
 * (raw swap quotes, claim metadata, alert data, log data) cross a boundary
 * without a fixed schema. Never uses `any`/`unknown` as the value contract.
 *
 * Canonical definition lives here rather than services.ts so logger.ts can
 * name the type without importing the service layer (a type-only edge that
 * completed a logger -> services -> state-service -> logger cycle).
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

// ─── Support range ──────────────────────────────────────────────────────────

/**
 * Why the support-anchored range was (not) widened. Lives here rather than in
 * support-range.ts so the shared `AgentDecision.entrySupportRange` record type
 * has no import edge back into the strategy module (that type-only edge formed
 * a cycle through ta-exhaustion.ts).
 */
export type SupportRangeReason =
  | "default"
  | "support"
  | "support-far-below"
  | "support-far-capped"
  | "extended-peak";

/** Resolved asymmetric range plan persisted on the ENTER decision/position. */
export interface SupportRangePlan {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly lowerBins: number;
  readonly upperBins: number;
  readonly widthBins: number;
  readonly targetLowerPct: number;
  readonly actualLowerDropPct: number;
  readonly actualUpperRisePct: number;
  readonly supportLevel: number | null;
  readonly supportSource: string | null;
  readonly widened: boolean;
  readonly extendedPeak: boolean;
  readonly widthClamped: boolean;
  readonly reason: SupportRangeReason;
  readonly allocation: { readonly basePct: number; readonly quotePct: number };
}

// ─── Revenue ────────────────────────────────────────────────────────────────

export interface FeeWalletResponse {
  address: string;
  source: "kv" | "env";
}

export interface RevenueLogRequest {
  poolAddress: string;
  positionPubkey: string;
  feeX: number;
  feeY: number;
  platformFeeX: number;
  platformFeeY: number;
  tier: string;
  txSignature: string;
  userId?: string;
  installId?: string;
}

export interface RevenueLogResponse {
  id: string;
}

export interface RevenueStatsResponse {
  totalEvents: number;
  totalPlatformFeeUsd: number;
  byTier: Record<string, { count: number; totalFeeUsd: number }>;
  recentEvents: Array<{
    id: string;
    poolAddress: string;
    tier: string;
    platformFeeX: number;
    platformFeeY: number;
    createdAt: string;
  }>;
}

// ─── System One verdict persistence ─────────────────────────────────────────

export interface SystemOneVerdictInput {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly positionId: string | null;
  readonly provider: string;
  readonly model: string;
  readonly contractVersion: string;
  readonly statsSource: string | null;
  readonly feesMeasured: boolean;
  readonly fromCache: boolean;
  readonly cacheAgeMs: number | null;
  readonly judgmentsJson: string;
  readonly failure: string | null;
  readonly estimatedCostUsd: number | null;
  readonly halveApplied: boolean;
  readonly stressScore: number | null;
  readonly threshold: number | null;
  /** True only when a provider request was attempted (not cache/local block).
   *  Omitted on legacy callers defaults to true (a saved verdict normally
   *  represents a provider call); local refusals explicitly record false. */
  readonly providerAttempted?: boolean | undefined;
  /** Distinct provider-request identity shared by batch verdict rows. */
  readonly requestId?: string | null | undefined;
  /** Timestamp when the budget reservation was charged before transport. */
  readonly budgetReservedAtMs?: number | null | undefined;
  /** Shared paper ladder pair id when this verdict is linked to a ladder entry. */
  readonly ladderPairId?: string | null | undefined;
}

export interface SystemOneVerdictRecord extends SystemOneVerdictInput {
  readonly id: number;
}

/** Durable pre-dispatch budget reservation (one row per paid provider call). */
export interface SystemOneBudgetReservationInput {
  readonly requestId: string;
  readonly reservedAtMs: number;
  readonly estimatedCostUsd: number | null;
  readonly loggedAt: number;
}

export interface SystemOneBudgetReservationRecord extends SystemOneBudgetReservationInput {}

// ─── Adapter fee-conversion / entry-prep result contracts ────────────────────

/**
 * One claimed-fee leg's conversion outcome. `skipped` legs (zero amount or the
 * target mint itself) carry `error: null`; a failed swap carries the message so
 * the engine can warn without losing the other leg's proceeds.
 */
export interface FeeConversionLegResult {
  readonly mint: string;
  readonly amountAtomic: string;
  /**
   * `unresolved` = the swap was BROADCAST but its landing could not be
   * established: it may still land, so the leg is neither a known conversion
   * nor a known non-conversion (never booked as a failed leg's retained
   * tokens). `signature` carries the submitted tx when known.
   */
  readonly status: "converted" | "skipped" | "failed" | "unresolved";
  readonly outputAtomic: string | null;
  readonly signature: string | null;
  readonly error: string | null;
  /**
   * The leg's mint was already the destination mint: nothing swapped, so the
   * amount is reported here but excluded from the swap-output total and from
   * the conversion-shortfall book (pricing the same held atomics at two marks
   * fabricated price-drift debits).
   */
  readonly passthrough?: boolean;
  /**
   * Pre-swap USD value of this leg's claimed amount, priced on the shared
   * conversion-time basis for every leg. The engine subtracts conversion
   * slippage only against the legs that actually converted, so a failed leg
   * still sitting in the wallet is never booked as a loss. null = unpriceable
   * (the shortfall is then not booked).
   */
  readonly inputUsd?: number | null;
}

export interface EntryPreparationReceipt {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputAmountAtomic: bigint;
  readonly acquiredAmountAtomic: bigint;
  readonly txSignature: string;
  /**
   * USD value of the swap INPUT at prep-time prices (null/undefined =
   * unpriceable or unrecorded). Paired with acquiredUsd + feeUsd so the
   * caller can book the prep swap's true cost (slippage vs spot + the
   * on-chain tx fee incl. Jupiter priority fee) into entry overhead —
   * previously prep swaps settled before the adapter's overhead snapshot
   * and their cost never entered PnL at all.
   */
  readonly inputUsd?: number | null;
  /** USD value of the ACQUIRED output (balance-delta fill) at prep prices. */
  readonly acquiredUsd?: number | null;
  /** On-chain tx fee (meta.fee, incl. priority) in USD; null = unreadable. */
  readonly feeUsd?: number | null;
}

/** Required receipt view persisted in ENTER metadata (unpriced USD fields materialized as null). */
export type EntryPreparationReceiptView = Required<
  Pick<
    EntryPreparationReceipt,
    | "inputMint"
    | "inputAmountAtomic"
    | "acquiredAmountAtomic"
    | "txSignature"
    | "inputUsd"
    | "acquiredUsd"
    | "feeUsd"
  >
>;

export interface EntryPreparationOutcome {
  readonly status: "complete" | "partial";
  readonly receipts: ReadonlyArray<EntryPreparationReceipt>;
}
