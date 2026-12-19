import { Context, Effect } from "effect";
import type {
  ActionType,
  AgentDecision,
  AgentPolicySnapshot,
  AgentProposal,
  BinArray,
  DirectLegAtomics,
  EntryDepositMode,
  EntrySingleSidedSide,
  EntryStrategySpec,
  JsonValue,
  MemoryCategory,
  MemoryEntry,
  PoolCooldown,
  PoolMetrics,
  PoolSnapshot,
  OrcaPaperPositionRecord,
  PoolState,
  RaydiumPaperPositionRecord,
  RaydiumPoolSnapshot,
  Position,
  PrismStateSnapshot,
  PriceDriftContext,
  SignalSnapshot,
  SignalWeights,
  ExecutionOperationRecord,
  SafetyPauseRecord,
  SettlementJobRecord,
  TokenCandidateRecord,
  SystemOneBudgetReservationInput,
  SystemOneBudgetReservationRecord,
  SystemOneVerdictInput,
  SystemOneVerdictRecord,
} from "./types.js";
import type { HarnessPositionSnapshot } from "./db-service.js";
import type { GeckoPoolStats } from "./gecko-terminal-service.js";
import type { DexscreenerPoolStats } from "./dexscreener-service.js";
import type { RaydiumPoolObservation, RaydiumPoolTypeFilter } from "./raydium-market-service.js";
import type { OrcaPoolObservation } from "./orca-market-service.js";
import type { EvolvableThresholds, LaneOutcomeRecord } from "./strategy-service.js";
import type { ClaimedReward } from "./rewards.js";
import type { DiscoverPoolsError, EntryPrepError } from "./errors.js";
import type { CopySignalApi } from "./copy-trading-signals.js";
import type { WashEvidence } from "./wash-forensics.js";
import type { PnlAudit } from "./pnl-audit.js";
import type { ExplorerPositionDetail, PoolPositionSlice } from "./explorer-service.js";
import type { PoolKind } from "./pool-kind.js";

/**
 * A JSON-serializable value graph. Canonical definition lives in types.ts so
 * lower modules (logger.ts) can name it without importing the service layer;
 * re-exported here because most callers import it from this boundary.
 */
export type { JsonValue } from "./types.js";

// ─── Adapter Service ─────────────────────────────────────────────────────────

/** Data API fee/volume window labels (rolling windows over the last N). */
export type DiscoveredWindow = "30m" | "1h" | "2h" | "4h" | "12h" | "24h";

export interface DiscoveredPool {
  readonly address: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly apr: number;
  readonly binStep: number;
  /** Venue kind when the discovery source reports one. Absent = unknown;
   *  the market gate rejects known non-dlmm rows fail-closed (shadow-only
   *  until a venue adapter exists) instead of feeding them to bin math. */
  readonly poolKind?: PoolKind | undefined;
  /** Unified spacing in bps (binStep for dlmm, tickSpacing for CLMM venues). */
  readonly spacingBps?: number | undefined;
  /** 1h fee/volume/ratio from the Data API list payload. Optional so legacy
   *  mappers/tests compile unchanged; the launch radar gate needs them. */
  readonly volume1hUsd?: number;
  readonly fees1hUsd?: number;
  readonly feeYield1hPct?: number;
  /** Rolling-window fee-yield curves (fee_tvl_ratio per window), for the
   *  radar's multi-timeframe probes (30m/1h/2h/4h/12h/24h). Optional;
   *  absent when the payload carries no windows. */
  readonly feeYieldWindows?: Readonly<Partial<Record<DiscoveredWindow, number>>>;
  /** Rolling-window volume curves, same labels. Optional. */
  readonly volumeWindows?: Readonly<Partial<Record<DiscoveredWindow, number>>>;
  readonly baseFeePct?: number;
  /** Farm/dynamic-fee fields from the list payload (BR7: universe-row reuse
   *  for per-pool datapi stats needs farm parity with the detail payload). */
  readonly hasFarm?: boolean;
  readonly farmAprPct?: number;
  readonly dynamicFeePct?: number;
  /** List-row blacklist flag (BR10 review): carried verbatim because a
   *  custom METEORA_POOLS_URL may omit the server-side blacklist filter —
   *  synthesizing stats must never launder a blacklisted row to clean. */
  readonly isBlacklisted?: boolean;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly createdAtMs?: number;
  // Token-safety metadata straight from the Data API list payload. Optional
  // so legacy mappers/tests compile unchanged; the market gate uses it to
  // pre-filter risky legs (unverified, freeze-enabled, dust holder counts)
  // BEFORE they burn scan cycles. Absent fields fail open — the per-pool
  // safety screen (blacklist/freeze/token-risk overlay) still runs on ENTER.
  readonly tokenXSymbol?: string;
  readonly tokenYSymbol?: string;
  /** Token decimals from the list payload; optional so legacy fixtures keep
   *  compiling. Used to hydrate the adapter metadata cache without probes. */
  readonly tokenXDecimals?: number;
  readonly tokenYDecimals?: number;
  readonly tokenXVerified?: boolean;
  readonly tokenYVerified?: boolean;
  readonly tokenXFreezeDisabled?: boolean;
  readonly tokenYFreezeDisabled?: boolean;
  readonly tokenXHolders?: number;
  readonly tokenYHolders?: number;
  /** Per-token USD prices from the list payload (`token_x/y.price`, #325).
   *  Optional so legacy mappers/tests compile unchanged; absent = unknown. */
  readonly tokenXPriceUsd?: number;
  readonly tokenYPriceUsd?: number;
  /** Leg market caps (USD) from the Data API list payload. Optional so
   *  legacy mappers/tests compile unchanged; the market gate's established-
   *  coin floor (bear lane) reads them. Absent/zero fails open there. */
  readonly tokenXMarketCapUsd?: number;
  readonly tokenYMarketCapUsd?: number;
  /** True when the leg mint carries a Token-2022 transfer-fee extension with
   *  a non-zero fee (Robinhood rule 4 tax screen). Optional so legacy
   *  mappers/tests compile unchanged; absent fails open (no fee assumed) and
   *  the per-pool screen still gates ENTER. */
  readonly tokenXTransferFeeEnabled?: boolean;
  readonly tokenYTransferFeeEnabled?: boolean;
}

export interface SwapRequest {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly amountAtomic: bigint;
  readonly slippageBps: number;
  /** Jupiter traffic lane: advisory probes must not trip the execution breaker. */
  readonly jupiterLane?: "advisory" | "execution";
}

export interface SwapQuote {
  readonly request: SwapRequest;
  readonly outAmountAtomic: bigint;
  readonly minimumOutAmountAtomic: bigint;
  readonly priceImpactBps: number;
  readonly quotedAt: number;
  readonly route: ReadonlyArray<{
    readonly inputMint: string;
    readonly outputMint: string;
  }>;
  readonly rawQuote: JsonValue;
}

export interface PreparedSwap {
  readonly quote: SwapQuote;
  readonly transactionBase64: string;
  readonly transactionFormat: "legacy" | "versioned";
  readonly preparedAt: number;
  /** Jupiter-reported blockhash expiry (used to fail fast on expired swaps). */
  readonly lastValidBlockHeight?: number;
}

export interface AtaRentReclaimOptions {
  readonly dryRun?: boolean;
  readonly includeWsol?: boolean;
  readonly batchSize?: number;
}

export interface AtaRentReclaimResult {
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly dryRun: boolean;
  readonly includeWsol: boolean;
  readonly candidateCount: number;
  readonly reclaimedAccounts: ReadonlyArray<{
    readonly address: string;
    readonly mint: string;
    readonly programId: "token" | "token-2022";
    readonly lamports: number;
  }>;
  readonly skippedAccounts: ReadonlyArray<{
    readonly address: string;
    readonly mint: string;
    readonly programId: "token" | "token-2022";
    readonly reason: string;
  }>;
  readonly batchCount: number;
  readonly txSignatures: ReadonlyArray<string>;
  readonly reclaimedLamports: number;
}

export interface SwapSimulation {
  readonly successful: true;
  readonly logs: ReadonlyArray<string>;
  readonly unitsConsumed: number | null;
}

export interface SwapStatus {
  readonly state: "not_found" | "processed" | "confirmed" | "finalized" | "failed";
  readonly error: string | null;
}

export interface TokenPriceEvidence {
  readonly mint: string;
  readonly priceUsd: number;
  readonly observedAt: number;
  readonly fallbackUsed: false;
}

export interface WalletValuationSnapshot {
  readonly walletBalanceUsd: number;
  /**
   * Live SOL price (USD/SOL) from the SAME cached wallet snapshot observation
   * as walletBalanceUsd (never the config fallback, never the 1h last-known
   * wallet grace price); null when SOL was not live-priced in that snapshot.
   */
  readonly solPriceUsd: number | null;
}

/** One token-metadata hint derived from a Data API pool row. */
export interface TokenMetadataHint {
  readonly mint: string;
  readonly symbol: string;
  readonly decimals: number;
}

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
   * Pre-swap USD value of this leg's claimed amount, priced on the shared
   * conversion-time basis for every leg. The engine subtracts conversion
   * slippage only against the legs that actually converted, so a failed leg
   * still sitting in the wallet is never booked as a loss. null = unpriceable
   * (the shortfall is then not booked).
   */
  readonly inputUsd?: number | null;
}

export interface AdapterApi {
  readonly hasWallet: () => boolean;
  readonly getWalletAddress: () => string | null;
  readonly getWalletBalanceUsd: () => Effect.Effect<number, Error>;
  /**
   * Coherent wallet valuation: USD balance and live SOL price from one cached
   * wallet snapshot observation. SOL-equity conversion uses this pair so the
   * numerator and denominator can never come from different cache ages.
   * Optional so legacy test doubles stay valid; the live adapter implements it.
   */
  readonly getWalletValuation?: () => Effect.Effect<WalletValuationSnapshot, Error>;
  /**
   * Per-mint SPL holdings the wallet-balance read already scans (Token
   * Program + Token-2022, zero-amount ATAs skipped). Served from the SAME
   * 30s cached snapshot as getWalletBalanceUsd — identical TTL, cleared by
   * the same post-transaction invalidation — so the two reads never
   * disagree and a holdings read costs no extra RPC. Empty map in paper
   * mode (no wallet). A live read failure FAILS the Effect (the balance
   * semantics); idle-capital consumers catch it fail-open and treat the
   * cycle as having no idle capital. Native SOL is not included.
   */
  readonly getWalletHoldings: () => Effect.Effect<
    ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
    Error
  >;
  readonly getNativeSolBalance: () => Effect.Effect<bigint, Error>;
  /**
   * BR19b: warm the 6-byte active-bin slice memo for the scan set with one
   * batched getMultipleAccounts read per ≤100 pools at the top of a cycle.
   * Fail-open (never errors): missing/invalid entries or a batch failure fall
   * back to individual active-slice reads. Optional so test mocks stay valid.
   */
  readonly prefetchActiveSlices?: (poolAddresses: readonly string[]) => Effect.Effect<void, never>;
  /**
   * Batch-prefetch cold DLMM clients for the scan set via the SDK's
   * `DLMM.createMultiple` (chunked), populating the adapter's client cache in
   * a handful of RPC round-trips instead of one `DLMM.create` per pool.
   * Fail-open: any batch failure falls back to single `DLMM.create` per pool;
   * optional so test mocks stay valid.
   */
  readonly prefetchDlmms?: (poolAddresses: readonly string[]) => Effect.Effect<void, never>;
  readonly getPoolState: (
    poolAddress: string,
    // skipStats: datapi-hit path — tvl/volume/fees get overwritten by the
    // overlay, so the adapter skips its reserve + price reads entirely.
    opts?: { readonly skipStats?: boolean },
  ) => Effect.Effect<PoolState, Error>;
  readonly getBinArray: (poolAddress: string) => Effect.Effect<BinArray, Error>;
  /**
   * Legacy raw-price → real-price scale factor for a pool (pricePerToken /
   * price = 10^(decX - decY)). Constant per pool; used only by the one-time
   * price-scale backfill so existing raw `entry_price_usd` / `current_price`
   * rows can be rescaled to the units `getPoolState` now reports. Optional so
   * test mocks compile unchanged; the backfill treats its absence as a factor
   * of 1 (no-op).
   */
  readonly getPriceScale?: (poolAddress: string) => Effect.Effect<number, Error>;
  /**
   * Hydrate the adapter token-metadata cache from already-fetched Meteora
   * Data API rows (`symbol` + `decimals`). Known mints then resolve through
   * the cache and skip DefiLlama/RPC single-mint metadata probes. Optional so
   * legacy test doubles stay valid; invalid entries are ignored fail-open.
   */
  readonly hydrateTokenMetadata?: (
    entries: ReadonlyArray<TokenMetadataHint>,
  ) => Effect.Effect<void, never>;
  /**
   * Fetch the top-N pages (1000 pools each) of the TVL-ranked Meteora
   * universe in ONE call — the market-scan universe refresh. Unlike the
   * rotating single-page `discoverPools`, this returns every pool from
   * pages 1..N (no 50-row slice) with the Data API's token-safety metadata
   * attached, so the market gate can rank the whole liquid universe. Never
   * fails: any page/network/parse error logs a warning and returns [] —
   * the market scan falls back to its last ranked set. Optional so test
   * mocks compile unchanged.
   */
  readonly discoverPoolsTopPages?: (
    pages: number,
    pageSize?: number,
    minTvlUsd?: number,
  ) => Effect.Effect<ReadonlyArray<DiscoveredPool>, never>;
  /**
   * Discover the hottest DLMM pools for the launch radar — the top of the
   * fee-yield-ranked universe (1h fee/TVL ratio). Never fails: any
   * page/network/parse error logs a warning and returns [] (fail-open,
   * exactly like discoverPoolsTopPages) so the radar falls back to its
   * last ranked set. Optional so test mocks compile unchanged.
   */
  readonly discoverHotPools?: (
    candidateLimit: number,
  ) => Effect.Effect<ReadonlyArray<DiscoveredPool>, never>;
  readonly getPositions: (
    poolAddress: string,
    walletAddress: string,
  ) => Effect.Effect<ReadonlyArray<{ readonly id: string }>, Error>;
  /**
   * BR25a: one wallet-wide position-head read shared by the per-cycle
   * external-close reconcile (replaces one getProgramAccounts per held pool).
   * Optional so test doubles stay valid; the loop falls back to getPositions.
   */
  readonly getWalletPositionHeads?: (walletAddress: string) => Effect.Effect<
    ReadonlyArray<{
      readonly poolAddress: string;
      readonly positionPubKey: string;
    }>,
    Error
  >;
  readonly getAllWalletPositions: (walletAddress: string) => Effect.Effect<
    ReadonlyArray<{
      poolAddress: string;
      positionPubKey: string;
      lowerBinId: number | null;
      upperBinId: number | null;
    }>,
    Error
  >;
  /**
   * Direct single-account probe whether a position account still exists on
   * chain (owned by the DLMM program). Used to resolve pending closes even
   * when the wallet-wide getProgramAccounts crawl fails. Optional so test
   * mocks compile unchanged.
   */
  readonly getPositionAccountExists?: (positionPubKey: string) => Effect.Effect<boolean, Error>;
  /**
   * Explorer read: every open DLMM position in a pool, any owner (ownerless
   * sliced crawl — the lb_pair memcmp only). `discovered` is the full count
   * found on-chain at `fetchedSlot`; callers cap detail reads and must label
   * truncation. Optional so loop test mocks compile unchanged.
   */
  readonly listPoolPositions?: (poolAddress: string) => Effect.Effect<
    {
      readonly fetchedSlot: number;
      readonly discovered: number;
      readonly positions: ReadonlyArray<PoolPositionSlice>;
    },
    Error
  >;
  /**
   * Explorer read: full detail for one position (owner, feeOwner, lifetime
   * claimed-fee counters, per-bin amounts) via the SDK's position read.
   * Never fails the caller: null on any read problem. Optional so loop test
   * mocks compile unchanged.
   */
  readonly getPositionDetail?: (
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<ExplorerPositionDetail | null, never>;
  /**
   * Keyless fallback for `getAllWalletPositions` via the Meteora Data API
   * (`/portfolio/open`). Crawled, not chained — gives the reconcile path a
   * source of truth when the aggregate on-chain position read 429s/times out
   * under Helius rate-limits. Fails with an Error on network/parse failure so
   * the caller can distinguish a real empty wallet from a transient outage.
   *
   * SAFETY CONTRACT: the Data API is a DELAYED, THIRD-PARTY view of the
   * wallet's positions (it can lag on-chain state and omit a position on a
   * stale/partial response). A reconcile driven by this feed must therefore be
   * ADD-ONLY — it may discover and add new external positions, but it must
   * NEVER remove or mutate an existing tracked position. The chain
   * (`getAllWalletPositions`) remains the only source that can delete.
   * Optional so loop test mocks that do not care compile unchanged.
   */
  readonly getWalletPositionsFromDatapi?: (walletAddress: string) => Effect.Effect<
    ReadonlyArray<{
      poolAddress: string;
      positionPubKey: string;
      lowerBinId: number;
      upperBinId: number;
    }>,
    Error
  >;
  /**
   * Real USD value of a live on-chain position (principal only — pending
   * swap fees and LM rewards are accounted by the claim paths, never by the
   * mark). Computed from the position's ACTUAL bin holdings
   * (`totalXAmount`/`totalYAmount`) priced at the pool's token mints, so it
   * captures genuine impermanent loss (an out-of-range position holds mostly
   * one side) instead of the old bin-drift heuristic that fabricated ±20-40%
   * "drawdowns" from sub-1% price moves — the root cause of the trailing-stop
   * exit churn seen on live deployments. Never fails the caller: a
   * position/price read problem logs nothing and returns null (fail-open),
   * and the caller falls back to the HODL-anchored mark. Optional so loop
   * test mocks that do not care about marks compile unchanged.
   */
  readonly getPositionValueUsd?: (
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<number | null, never>;
  /**
   * Atomic X/Y holdings of a live on-chain position (principal only, gross
   * `totalXAmount`/`totalYAmount`). This is the FILL PROOF for single-sided
   * positions: a below-market single-sided-Y dip deposit holds Y (quote)
   * while unfilled and converts to X on a fill. `null` on any read failure —
   * consumers that need proof (runner chase-up) fail closed on null. Never
   * fails the caller. Optional so loop test mocks that do not care compile
   * unchanged.
   */
  readonly getPositionTokenAmounts?: (
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<{ amountXAtomic: bigint; amountYAtomic: bigint } | null, never>;
  /**
   * Estimate the benefit of rebalancing `positionPubKey` into a new range.
   * Live mode runs the Meteora SDK's atomic-rebalance simulation against the
   * real on-chain position: `estimatedFeesUsd` is the position's real
   * claimable fees and `estimatedCostUsd` is the quoted bin-array/bitmap
   * rent for the target range. Paper mode has no on-chain position to
   * simulate, so it reports a pool-level heuristic (`source:
   * "pool-heuristic"`) that only shapes simulated decisions.
   */
  readonly simulateRebalance: (
    poolAddress: string,
    positionPubKey: string,
    newLowerBinId: number,
    newUpperBinId: number,
    strategySpec?: EntryStrategySpec,
  ) => Effect.Effect<
    {
      estimatedFeesUsd: number;
      estimatedCostUsd: number;
      netBenefitUsd: number;
      source: "sdk-simulation" | "pool-heuristic";
      /**
       * Raw claimable-fee atomics from the simulation's fresh position read
       * (sdk-simulation only). `estimatedFeesUsd` reads 0 for an unpriceable
       * leg, so fill proofs key on these instead.
       */
      claimableFeeXAtomic?: bigint;
      claimableFeeYAtomic?: bigint;
    },
    Error
  >;
  /**
   * Open a live position and deposit liquidity by strategy. The deposit
   * distribution comes from `options.strategySpec` (resolved per pool by the
   * decision loop) falling back to the configured `ENTRY_STRATEGY_TYPE`
   * (`auto` falls back to `spot` here — the adapter has no volatility
   * context). When the wallet can fund only one of the pool's tokens, the
   * adapter takes the SDK single-sided deposit path
   * (`StrategyParameters.singleSidedX`, full position size in the held leg)
   * instead of failing; `depositMode`/`amountXUsd`/`amountYUsd` report what
   * was actually deposited so entry accounting stays exact.
   */
  readonly enterPosition: (
    poolAddress: string,
    lowerBinId: number,
    upperBinId: number,
    positionSizeUsd: number,
    options?: {
      strategySpec?: EntryStrategySpec;
      /** Dip-band mode: force a full-size single-sided deposit in the given
       *  leg. Below-market bands need "y" (quote); above-market sell bands
       *  need "x". The adapter refuses a range whose active bin cannot fill
       *  that leg (on-chain zero-fill). */
      forceSingleSided?: EntrySingleSidedSide;
    },
  ) => Effect.Effect<
    {
      positionPubKey: string;
      txSignature: string;
      depositMode: EntryDepositMode;
      amountXUsd: number;
      amountYUsd: number;
      /**
       * Cash spent beyond the deposit (rent + entry fee + wrap), measured from
       * the wallet delta around the entry tx. `null` when unmeasurable.
       */
      entryOverheadUsd?: number | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
      /**
       * Post-mutation fill proof: true only when a fresh position read
       * verified the deposit landed; false when the read stayed unverified
       * after bounded retries (fail-open — the entry already landed).
       * Absent on legacy/paper mocks that never verify.
       */
      fillVerified?: boolean | undefined;
    },
    Error
  >;
  /**
   * Close a live position via the SDK's `removeLiquidity` (full-withdraw +
   * `shouldClaimAndClose`, which claims accrued swap fees AND LM rewards
   * on-chain in the same batch). All accounting fields are OPTIONAL so the
   * ~16 loop-level mocks that return bare `{txSignature}` compile unchanged —
   * absent amounts mean "unresolved" to the caller, which records a NULL
   * realized PnL rather than a fabricated value.
   *
   * - `withdrawnXAtomic`/`withdrawnYAtomic`: withdrawn principal + swept fees,
   *   read from the pre-close position snapshot (the `*ExcludeTransferFee`
   *   variants — identical to gross for plain SPL, correct for token-2022).
   * - `withdrawnUsd`: mint-based USD of the withdrawn legs; `null` when ANY
   *   leg is unpriceable (fail-closed — never 0, never the last mark).
   * - `pendingFeeXAtomic`/`pendingFeeYAtomic`/`pendingFeeUsd`: the unclaimed
   *   swap fees the close batch sweeps, priced the same all-or-nothing way.
   * - `sweptRewards`: LM rewards the close batch claims, priced per
   *   `claimRewards` semantics (unpriceable slot → `amountUsd: null`).
   *
   * Pricing runs under `catch → null` and must NEVER abort or delay the
   * removeLiquidity transactions — closing bleeding liquidity outranks the
   * ledger. Atomic amounts are always returned even when USD pricing fails.
   *
   * - `isEmptyReap`: TRUE when the position proved empty on-chain
   *   (totalX == totalY == 0). The SDK's `removeLiquidity` dereferences
   *   `activeBins[0]` and throws for a zero-liquidity account, so an empty
   *   position is reaped instead: the account is best-effort closed for rent
   *   via `closePositionIfEmpty`, atomics are reported as `0` and USD as `0`,
   *   and the caller must settle the ledger row WITHOUT booking a fabricated
   *   loss (the heuristic mark on an empty account is phantom value). Callers
   *   MUST treat `isEmptyReap` as a no-op ledger cleanup, not a trade exit: no
   *   realization against the (suspect) deposited basis and no rug-blocking.
   */
  readonly exitPosition: (
    poolAddress: string,
    positionPubKey: string,
    options?: {
      /**
       * Cash spent at entry beyond the deposit (rent + entry fee + wrap). It
       * returns inside the measured withdrawal delta as a rent refund, so the
       * adapter subtracts it to keep realized PnL deposit-only. Absent → no
       * subtraction (legacy rows).
       */
      entryOverheadUsd?: number | undefined;
    },
  ) => Effect.Effect<
    {
      txSignature: string;
      /** Every confirmed close transaction, in broadcast order. */
      txSignatures?: ReadonlyArray<string> | undefined;
      withdrawnXAtomic?: string | undefined;
      withdrawnYAtomic?: string | undefined;
      /**
       * Authoritative on-chain lbPair mints the withdrawn atomics were
       * measured against. Settlement attribution keys jobs by THESE mints and
       * fails closed to the plain ledger close when a positive leg's adapter
       * mint is absent or disagrees with the scan pool mint (field forensic
       * 2026-12-13: scan-minted jobs substituted GM8Eys… for the withdrawn
       * STONK/BP legs). Absent only in legacy mocks that return bare results.
       */
      tokenXMint?: string | undefined;
      tokenYMint?: string | undefined;
      /** Deposit-only realized value: gross measured withdrawal − entry overhead. */
      withdrawnUsd?: number | null | undefined;
      /** The raw measured withdrawal before the entry-overhead subtraction. */
      grossWithdrawnUsd?: number | null | undefined;
      /**
       * Direct-leg cash proceeds returned by the close tx that settlement
       * jobs will NOT sell: native SOL delta (SOL unwrap + rent refund −
       * exit fees) valued at the exit SOL price, plus each allowlisted
       * stablecoin withdrawn leg (and stablecoin swept reward) at exit
       * pricing. `null` when any direct component is unmeasurable/unpriceable
       * (both-legs-or-NULL); absent only on legacy mocks / empty reaps.
       */
      directLegProceedsUsd?: number | null | undefined;
      /** Raw direct-leg atomics behind `directLegProceedsUsd` (for repricing). */
      directLegAtomics?: DirectLegAtomics | null | undefined;
      /** Measured entry overhead subtracted, or null/undefined when unknown. */
      entryOverheadUsd?: number | null | undefined;
      pendingFeeXAtomic?: string | undefined;
      pendingFeeYAtomic?: string | undefined;
      pendingFeeUsd?: number | null | undefined;
      sweptRewards?: ReadonlyArray<ClaimedReward> | undefined;
      isEmptyReap?: boolean | undefined;
    },
    Error
  >;
  /**
   * Atomically rebalance a position into a new range via the Meteora SDK's
   * `rebalancePosition` instruction. The position account — and therefore its
   * identity (`positionPubKey`), entry accounting and accrued-fee history — is
   * preserved; there is no close+reopen exposure window. The reshaped size is
   * the position's current on-chain liquidity plus the optional `topUp`
   * amounts (used by auto-compound to redeposit just-claimed fees); it is
   * never derived from paper-trading config.
   */
  readonly rebalancePosition: (
    poolAddress: string,
    positionPubKey: string,
    newLowerBinId: number,
    newUpperBinId: number,
    topUp?: { amountXAtomic: bigint; amountYAtomic: bigint },
    strategySpec?: EntryStrategySpec,
  ) => Effect.Effect<
    {
      positionPubKey: string;
      txSignatures: ReadonlyArray<string>;
    },
    Error
  >;
  readonly claimFees: (
    poolAddress: string,
    positionPubKey: string,
    platformFeeRate?: number,
    revenueShareEnabled?: boolean,
    revenueShareOperatorPct?: number,
    feeWalletAddress?: string,
  ) => Effect.Effect<
    {
      txSignature: string;
      feeX: number;
      feeY: number;
      platformFeeX: number;
      platformFeeY: number;
      netFeeX: number;
      netFeeY: number;
      feeTransferTxSignature?: string;
      operatorFeeX?: number;
      operatorFeeY?: number;
      /**
       * Mint-based USD value of the NET claimed fees (the adapter has dlmm +
       * mints + decimals in scope — mirrors simulateRebalance). `null` when
       * either leg is unpriceable (fail-closed); the zero-fee shortcut returns
       * 0. Callers consume `netFeesUsd ?? 0` so an unpriceable claim fails the
       * compound gate closed instead of booking a symbol-based mis-estimate.
       * Optional so existing claimFees mocks compile unchanged; callers read
       * `netFeesUsd ?? 0`.
       */
      netFeesUsd?: number | null;
    },
    Error
  >;
  /**
   * Economic harvest gate input (Robinhood rule 10 — never spend $0.80 to
   * realize $1.00): the position's PENDING claimable swap fees priced in USD,
   * read BEFORE any claim tx so the engine can skip uneconomic claims.
   * `null` when either leg is unpriceable; the effect fails when the
   * position read fails. Callers treat both as "pending amount genuinely
   * unavailable" and FAIL CLOSED (skip this cycle — unswept fees still
   * credit at exit, and a blind claim on an unpriceable thin pool can cost
   * more than it chases). Optional so existing claimFees mocks compile
   * unchanged; when the method itself is absent the gate fails open.
   */
  readonly getClaimableFeesUsd?: (
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<number | null, Error>;
  /**
   * Pending LM farm rewards priced in USD, read before the TA-exhaustion P&L
   * projection. The close sweeps `rewardOne`/`rewardTwo` and the ledger counts
   * their priced value, so the projection must include them. `null` when any
   * pending reward slot is unpriceable (unknown mint, missing price/decimals);
   * callers treat null as unknown, never zero. Optional so existing mocks
   * compile unchanged; a live position whose adapter lacks it projects unknown.
   */
  readonly getClaimableRewardsUsd?: (
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<number | null, Error>;
  /**
   * One fee-conversion leg outcome (Token-X / Token-Y → destination mint).
   * Reported per leg so a partial harvest is visible: a failed leg still
   * leaves the other leg's proceeds converted, and the engine records a
   * structured warning + audit event instead of silently swallowing it.
   */
  readonly convertClaimedFees?: (
    poolAddress: string,
    destination: "accumulate-quote" | "accumulate-sol",
    feeX: number,
    feeY: number,
  ) => Effect.Effect<
    {
      destination: "accumulate-quote" | "accumulate-sol";
      outputAtomic: bigint;
      outputUsd: number | null;
      txSignatures: ReadonlyArray<string>;
      /** Per-leg outcomes when the adapter reports them (new adapters). */
      legResults?: ReadonlyArray<FeeConversionLegResult>;
    },
    Error
  >;
  /**
   * Claim LM farm rewards for a position via the SDK's claimAllLMRewards
   * (LM-only — never the combined fee+reward claim, which would move swap
   * fees outside the engine's own fee accounting). Rides the same periodic
   * cadence as claimFees. Skip semantics (not errors): the pool's function
   * type is LimitOrder with nothing pending, or the position has no pending
   * rewards — claiming when nothing is claimable is a no-op by construction,
   * which is what keeps repeated cycles idempotent. Amounts are the position's
   * pending rewardOne/rewardTwo read immediately before the claim; a reward
   * whose mint price is unavailable is recorded with amountUsd null and never
   * blocks the claim.
   */
  readonly claimRewards: (
    poolAddress: string,
    positionPubKey: string,
  ) => Effect.Effect<
    {
      skipped: boolean;
      skipReason: string | null;
      txSignatures: ReadonlyArray<string>;
      rewards: ReadonlyArray<ClaimedReward>;
    },
    Error
  >;
  readonly discoverPools: (
    scanOrdinal?: number,
  ) => Effect.Effect<ReadonlyArray<DiscoveredPool>, DiscoverPoolsError>;
  readonly reportFeeCollection: (event: {
    poolAddress: string;
    positionPubkey?: string;
    feeX: number;
    feeY: number;
    platformFeeX: number;
    platformFeeY: number;
    operatorFeeX?: number;
    operatorFeeY?: number;
    tier: string;
    txSignature: string;
    feeTransferTxSignature?: string;
  }) => Effect.Effect<void, never>;
  readonly swapUSDCForSOL: (
    minSolThreshold?: number,
    swapAmountUSDC?: number,
  ) => Effect.Effect<void, never>;
  readonly getTokenBalance: (mintAddress: string) => Effect.Effect<bigint, Error>;
  readonly getTokenPrices: (
    mints: ReadonlyArray<string>,
    opts?: { readonly useFallback?: boolean },
  ) => Effect.Effect<Record<string, number>, Error>;
  readonly getTokenPriceEvidence?: (
    mints: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<TokenPriceEvidence>, Error>;
  readonly getTokenDecimals: (mintAddress: string) => Effect.Effect<number, Error>;
  /**
   * On-chain mint/freeze authority for a token mint, from the parsed mint
   * account. The mint authority doubles as the documented deployer fallback
   * for the deployer blacklist; the freeze authority feeds the safety
   * screening (freeze-authority-enabled tokens are rejected). Callers treat
   * RPC failures as fail-open. `transferFeeEnabled` is true when the mint
   * carries a Token-2022 transfer-fee extension with a non-zero fee (the
   * Robinhood rule 4 tax screen). Optional so legacy mocks compile
   * unchanged — absent means "not known", which the gate treats as no fee.
   */
  readonly getMintAuthorities: (mintAddress: string) => Effect.Effect<
    {
      mintAuthority: string | null;
      freezeAuthority: string | null;
      transferFeeEnabled?: boolean;
      /** Owning token program decoded from the raw mint account. */
      tokenProgram?: "token" | "token-2022";
      /** Deterministic raw-TLV Token-2022 safety verdict (false = reject ENTER). */
      token2022Safe?: boolean;
      token2022RejectReasons?: ReadonlyArray<string>;
      token2022Extensions?: ReadonlyArray<string>;
    },
    Error
  >;
  /** Wash forensics: one Helius enhanced-API call on the pool's recent txs →
   *  a wash evidence score (wallet concentration / burst density). Null on
   *  any fetch/parse failure or when the RPC host is not Helius (fail-open).
   *  Optional so legacy mocks compile unchanged; only called when
   *  config.launchWashForensicsEnabled is true. */
  readonly getPoolWashEvidence?: (poolAddress: string) => Effect.Effect<WashEvidence | null, never>;
  /**
   * Reclaim rent from empty SPL / Token-2022 ATAs owned by the wallet.
   * No-op in paper mode / walletless mode. Never books reclaimed rent into
   * trading PnL or loss halts (dedicated rent_reclaim audit/log events only).
   * Optional so legacy test doubles compile unchanged.
   */
  readonly reclaimAtaRent?: (
    options?: AtaRentReclaimOptions,
  ) => Effect.Effect<AtaRentReclaimResult, Error>;
  readonly quoteSwapUSDCForToken: (
    outputMint: string,
    amountAtomic: bigint,
  ) => Effect.Effect<JsonValue, Error>;
  readonly swapUSDCForToken: (
    outputMint: string,
    amountAtomic: bigint,
    quoteData?: JsonValue,
  ) => Effect.Effect<string, Error>;
  readonly swapToken?: (
    inputMint: string,
    outputMint: string,
    amountAtomic: bigint,
    quoteData?: JsonValue,
  ) => Effect.Effect<string, Error>;
  readonly quoteSwap?: (request: SwapRequest) => Effect.Effect<SwapQuote, Error>;
  readonly prepareSwap?: (quote: SwapQuote) => Effect.Effect<PreparedSwap, Error>;
  readonly simulateSwap?: (prepared: PreparedSwap) => Effect.Effect<SwapSimulation, Error>;
  readonly submitSwap?: (
    prepared: PreparedSwap,
    onBroadcast?: (signature: string) => Effect.Effect<void, Error>,
  ) => Effect.Effect<string, Error>;
  readonly getSwapStatus?: (signature: string) => Effect.Effect<SwapStatus, Error>;
  readonly getConfirmedSwapOutput?: (
    signature: string,
  ) => Effect.Effect<{ outputAtomic: bigint; feeAtomic: bigint } | null, Error>;
  /**
   * On-chain tx fee (`meta.fee`, incl. priority fee) for a confirmed swap,
   * independent of the wallet's native-SOL delta. Required for swaps whose
   * output is NOT SOL (e.g. entry-prep buys pool tokens), where the native
   * delta is non-positive and `getConfirmedSwapOutput` returns null.
   */
  readonly getConfirmedSwapFee?: (
    signature: string,
  ) => Effect.Effect<{ feeAtomic: bigint } | null, Error>;
}

export class AdapterService extends Context.Service<AdapterService, AdapterApi>()(
  "AdapterService",
) {}

// ─── Entry Prep Service ───────────────────────────────────────────────────────

export interface EntryPrepApi {
  readonly prepareEntryTokens: (
    poolAddress: string,
    positionSizeUsd: number,
    opts?: { readonly onlySide?: EntrySingleSidedSide },
  ) => Effect.Effect<EntryPreparationOutcome | undefined, EntryPrepError>;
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

export interface EntryPreparationOutcome {
  readonly status: "complete" | "partial";
  readonly receipts: ReadonlyArray<EntryPreparationReceipt>;
}

export class EntryPrepService extends Context.Service<EntryPrepService, EntryPrepApi>()(
  "EntryPrepService",
) {}

// ─── Strategy Service ────────────────────────────────────────────────────────

export interface StrategyApi {
  readonly computeMetrics: (
    pool: PoolState,
    binArray: BinArray,
    previousTvlUsd: number,
    priceDrift?: PriceDriftContext,
    previousStatsSource?: PoolState["statsSource"],
  ) => PoolMetrics;
  readonly checkVolumeAuthenticity: (
    pool: PoolState,
    feesMeasured: boolean,
  ) => {
    score: number;
    flags: ReadonlyArray<string>;
  };
  readonly computeBinUtilization: (binArray: BinArray) => number;
  readonly computeFeeIlRatio: (
    pool: PoolState,
    binArray: BinArray,
    priceDrift?: PriceDriftContext,
  ) => number;
  readonly recommendBinRange: (
    activeBinId: number,
    binStep: number,
    halfWidthOverride?: number,
    dipOffsetBins?: number,
  ) => { lowerBinId: number; upperBinId: number };
  readonly passesPreFilter: (
    pool: PoolState,
    authScore: number,
    binUtilization: number,
    minTvlUsd: number,
    minAuthScore: number,
    minBinUtilization: number,
    authKnown?: boolean,
    binUtilizationKnown?: boolean,
  ) => boolean;
}

export class StrategyService extends Context.Service<StrategyService, StrategyApi>()(
  "StrategyService",
) {}

// ─── Meteora Data API Service ────────────────────────────────────────────────

/** Real pool statistics from the Meteora Data API (dlmm.datapi.meteora.ag). */
export interface MeteoraPoolStats {
  readonly address: string;
  readonly name: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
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
}

export interface MeteoraDatapiApi {
  /**
   * Fetch real stats for one pool. Never fails: on any network/HTTP/schema
   * error it logs a warning and returns null so callers fall back to
   * heuristic metrics without crashing the scan cycle.
   */
  readonly getPoolData: (poolAddress: string) => Effect.Effect<MeteoraPoolStats | null, never>;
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

export class MeteoraDatapiService extends Context.Service<MeteoraDatapiService, MeteoraDatapiApi>()(
  "MeteoraDatapiService",
) {}

// ─── GeckoTerminal Service ───────────────────────────────────────────────────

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

/**
 * Read-only Raydium market-data surface. Consumed ONLY by the opt-in
 * observability radar (snapshot persistence) and `prism raydium`; never read
 * by Meteora DLMM decision/risk/execution code. Both methods fail open to
 * null/[] on any network/parse/provider error.
 */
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

/**
 * Read-only Orca Whirlpool market-data surface. Consumed ONLY by the opt-in
 * paper-only Orca lane; never read by Meteora DLMM decision/risk/execution
 * code. Both methods fail open to null/[] on any provider error.
 */
export interface OrcaMarketApi {
  readonly getPool: (poolAddress: string) => Effect.Effect<OrcaPoolObservation | null, never>;
  readonly getTopPools: (limit: number) => Effect.Effect<ReadonlyArray<OrcaPoolObservation>, never>;
}

export class OrcaMarketService extends Context.Service<OrcaMarketService, OrcaMarketApi>()(
  "OrcaMarketService",
) {}

// ─── Memory Service ──────────────────────────────────────────────────────────

export interface MemoryApi {
  readonly initialize: () => Effect.Effect<void, Error>;
  readonly upsert: (
    entry: Omit<MemoryEntry, "id" | "createdAt" | "expiresAt">,
  ) => Effect.Effect<void, Error>;
  readonly getRelevantContext: (
    query: string,
    topK?: number,
    poolAddress?: string,
  ) => Effect.Effect<ReadonlyArray<MemoryEntry>, Error>;
  readonly pruneExpired: () => Effect.Effect<number, Error>;
  readonly recordOutcome: (
    poolAddress: string,
    action: string,
    pnlUsd: number,
    context: string,
  ) => Effect.Effect<void, Error>;
}

export class MemoryService extends Context.Service<MemoryService, MemoryApi>()("MemoryService") {}

// ─── Risk Service ────────────────────────────────────────────────────────────

export interface RiskContext {
  readonly openPositions: ReadonlyArray<Position>;
  readonly portfolioValueUsd: number;
  readonly recentPnlUsd: number;
  readonly poolAddress: string;
  readonly originalDecision?: AgentDecision;
  /** Current pool active bin; used to reject REBALANCE ranges that miss the market. */
  readonly activeBinId?: number;
  /**
   * Identity of the position the decision targets (Position.id). When set,
   * position-bound gates (stop-loss) match it instead of falling back to the
   * first position on the pool — required when a pool holds multiple
   * positions.
   */
  readonly positionId?: string | undefined;
  /**
   * Per-call override for the global MAX_OPEN_POSITIONS cap. The launch lane
   * (Launch Mode v2) passes Infinity — its own launchMaxOpenPositions counter
   * governs, and launch entries must not consume normal slots or be blocked
   * by the normal cap. Normal decisions omit it (config default applies).
   */
  readonly maxOpenPositions?: number | undefined;
  /**
   * Per-cycle rolling realized-PnL halt (REALIZED_PNL_HALT_*). When true (and
   * the halt is enabled in config), every new-capital ENTER across ALL lanes
   * (normal, market, runner, launch, idle-redeploy, fallen-angel, proposals) is
   * rejected at the execution gate — the engine stops deploying capital while
   * its trailing realized PnL nets below the halt threshold. EXIT and REBALANCE
   * are never blocked (capital protection / position management stay free).
   * Recomputed each cycle from the DB; auto-lifts on recovery. Optional so
   * legacy/backtest callers fail open to NOT halted.
   */
  readonly rollingRealizedPnlHalted?: boolean | undefined;
}

export interface RiskResult {
  readonly approved: boolean;
  readonly reason: string;
  readonly adjustedSizeUsd?: number;
}

export interface RiskApi {
  readonly evaluate: (decision: AgentDecision, ctx: RiskContext) => RiskResult;
}

export class RiskService extends Context.Service<RiskService, RiskApi>()("RiskService") {}

// ─── Blacklist Service ───────────────────────────────────────────────────────

export interface BlacklistApi {
  readonly isDeployerBlacklisted: (deployer: string) => boolean;
  readonly isTokenBlacklisted: (mint: string) => boolean;
  readonly checkPool: (
    poolAddress: string,
    tokenXMint: string,
    tokenYMint: string,
    tokenXDeployer?: string,
    tokenYDeployer?: string,
  ) => Effect.Effect<void, Error>;
}

export class BlacklistService extends Context.Service<BlacklistService, BlacklistApi>()(
  "BlacklistService",
) {}

// ─── Audit Service ───────────────────────────────────────────────────────────

export interface DecisionRecord {
  readonly timestamp: number;
  readonly cycleId: string;
  readonly poolAddress: string;
  readonly action: string;
  readonly confidence: number;
  readonly reasoning: string;
  readonly metrics?: PoolMetrics | undefined;
  readonly riskResult: RiskResult;
  readonly executed: boolean;
  readonly paperTrading: boolean;
  readonly txSignature?: string | undefined;
  readonly error?: string | undefined;
  readonly ruleIds?: readonly string[] | undefined;
  readonly policyVersion?: string | undefined;
  readonly positionId?: string | null | undefined;
}

export interface AuditApi {
  readonly recordDecision: (record: DecisionRecord) => Effect.Effect<void, Error>;
  readonly getRecentDecisions: (
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<DecisionRecord>, Error>;
}

export class AuditService extends Context.Service<AuditService, AuditApi>()("AuditService") {}

// ─── Screener Service ────────────────────────────────────────────────────────

export interface ScreenedPool {
  readonly address: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number;
  readonly apr: number;
  readonly feeIlRatio: number;
  readonly volumeAuth: number;
  readonly binUtilization: number;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly createdAtMs?: number;
}

export interface ScreenerApi {
  readonly screenPools: (scanOrdinal?: number) => Effect.Effect<ReadonlyArray<ScreenedPool>, Error>;
}

export class ScreenerService extends Context.Service<ScreenerService, ScreenerApi>()(
  "ScreenerService",
) {}

// ─── Database Service ────────────────────────────────────────────────────────

export interface DbApi {
  readonly db: unknown;
  /**
   * Positions are keyed by position identity, not pool address: the on-chain
   * position pubkey for live positions, a stable synthetic `paper-…` id for
   * paper positions. A pool may hold multiple positions; every per-position
   * method below takes the position id.
   */
  readonly savePosition: (pos: {
    positionId: string;
    poolAddress: string;
    positionPubKey: string | null;
    depositedUsd: number;
    currentValueUsd: number;
    tokenXSymbol: string;
    tokenYSymbol: string;
    tokenXMint?: string | null | undefined;
    tokenYMint?: string | null | undefined;
    activeBinId: number;
    lowerBinId: number;
    upperBinId: number;
    timestamp: number;
    outOfRangeSince: number | null;
    oorCycleCount: number;
    lastFeeClaimAt: number;
    trailingStopThreshold: number | null;
    highestValueUsd: number | null;
    lastRebalanceAt: number;
    paperExitedAt: number | null;
    entrySignalTimestamp: number | null;
    entrySignalSnapshotId: number | null;
    entryPriceUsd: number | null;
    entryAmountXUsd: number | null;
    entryAmountYUsd: number | null;
    cumulativeFeesClaimedUsd: number;
    cumulativeRewardsClaimedUsd: number;
    closedAt: number | null;
    realizedPnlUsd: number | null;
    /** SOL price captured at ENTER; null/legacy = unknown. */
    entrySolPriceUsd?: number | null;
    /** Realized PnL denominated in SOL; null when unpriced or SOL price unknown. */
    realizedPnlSol?: number | null;
    /** Fallen-angel lifecycle state (Wave 19); optional so legacy callers compile. */
    positionMode?: string | null;
    tpLadderJson?: string | null;
    invalidationStopPrice?: number | null;
    /** Runner-mode entry (Heart Attack); optional so legacy callers compile. */
    launchRunner?: boolean | null;
    /** Runner scale-in state; optional so legacy callers compile. */
    launchRunnerSteps?: number | null;
    launchRunnerAnchorPrice?: number | null;
    valuationAnchorPriceUsd?: number | null;
    valuationAnchorBinId?: number | null;
    valuationAnchorValueUsd?: number | null;
    /** Quote-token (token Y) USD price at the valuation-anchor print (#325). */
    valuationAnchorQuotePriceUsd?: number | null;
    /** Cash spent beyond the deposit (rent + entry fee + wrap). */
    entryOverheadUsd?: number | null | undefined;
    settlementCloseSolProceedsUsd?: number | null | undefined;
    settlementDirectLegProceedsUsd?: number | null | undefined;
    settlementDirectLegAtomicsJson?: string | null | undefined;
    entryDistribution?: string | null | undefined;
    redistributionAnchorBinId?: number | null | undefined;
  }) => Effect.Effect<void, Error>;
  readonly getPosition: (positionId: string) => Effect.Effect<
    {
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
      oorCycleCount: number;
      lastFeeClaimAt: number;
      trailingStopThreshold: number | null;
      highestValueUsd: number | null;
      lastRebalanceAt: number;
      paperExitedAt: number | null;
      entrySignalTimestamp: number | null;
      entrySignalSnapshotId: number | null;
      entryPriceUsd: number | null;
      entryAmountXUsd: number | null;
      entryAmountYUsd: number | null;
      cumulativeFeesClaimedUsd: number;
      cumulativeRewardsClaimedUsd: number;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
      entryDistribution?: string | null | undefined;
      redistributionAnchorBinId?: number | null | undefined;
    } | null,
    Error
  >;
  readonly getAllPositions: () => Effect.Effect<
    ReadonlyArray<{
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
      oorCycleCount: number;
      lastFeeClaimAt: number;
      trailingStopThreshold: number | null;
      highestValueUsd: number | null;
      lastRebalanceAt: number;
      paperExitedAt: number | null;
      entrySignalTimestamp: number | null;
      entrySignalSnapshotId: number | null;
      entryPriceUsd: number | null;
      entryAmountXUsd: number | null;
      entryAmountYUsd: number | null;
      cumulativeFeesClaimedUsd: number;
      cumulativeRewardsClaimedUsd: number;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
    }>,
    Error
  >;
  readonly getPaperExitedPositions: () => Effect.Effect<
    ReadonlyArray<{
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
      oorCycleCount: number;
      lastFeeClaimAt: number;
      trailingStopThreshold: number | null;
      highestValueUsd: number | null;
      lastRebalanceAt: number;
      paperExitedAt: number | null;
      entrySignalTimestamp: number | null;
      entrySignalSnapshotId: number | null;
      entryPriceUsd: number | null;
      entryAmountXUsd: number | null;
      entryAmountYUsd: number | null;
      cumulativeFeesClaimedUsd: number;
      cumulativeRewardsClaimedUsd: number;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
    }>,
    Error
  >;
  readonly deletePosition: (positionId: string) => Effect.Effect<void, Error>;
  readonly markPaperExited: (positionId: string) => Effect.Effect<void, Error>;
  readonly closePosition: (
    positionId: string,
    realizedPnlUsd: number | null,
    realizedPnlSol?: number | null,
    /**
     * Settlement mark to persist on the closed row (paper cost-basis close
     * during a pool-read outage). Omitted/null keeps the stored value.
     */
    currentValueUsd?: number | null,
  ) => Effect.Effect<void, Error>;
  readonly markClosePendingVerification: (
    positionId: string,
    at: number,
  ) => Effect.Effect<void, Error>;
  readonly clearClosePendingVerification: (positionId: string) => Effect.Effect<void, Error>;
  readonly getPendingCloseVerificationPositions: () => Effect.Effect<ReadonlyArray<string>, Error>;
  readonly finalizeSettlementGroup: (input: {
    readonly positionId: string;
    readonly realizedPnlUsd: number | null;
    readonly realizedPnlSol?: number | null;
    readonly jobIds: ReadonlyArray<string>;
    readonly finalizedAt: number;
    readonly signalSnapshotId: number | null;
    /** Repriced direct-leg USD (from persisted atomics) to persist alongside finalize. */
    readonly settlementDirectLegProceedsUsd?: number | null | undefined;
    /**
     * Settlement actualization: the fully-confirmed group repriced a
     * non-null booked realized by more than the audit epsilon.
     * `realizedPnlUsd`/`realizedPnlSol` carry the ACTUAL figures; the db
     * layer rewrites the EXIT event's modeledCostsUsd to the residual that
     * keeps the audit identity exact, stamps provenance, and appends a
     * CLAIM/`settlement_actualized` adjustment event.
     */
    readonly settlementActualization?:
      | {
          readonly fromUsd: number;
          readonly toUsd: number;
          readonly fromSol: number | null;
          readonly toSol: number | null;
          readonly residualModeledCostsUsd: number;
          readonly negativeResidual: boolean;
        }
      | undefined;
  }) => Effect.Effect<void, Error>;
  /**
   * Projected closed-position PnL observations (position id, pool, realized
   * USD only) ordered newest-first. Bounded read for the pool kill switches
   * and System One loss-streak input; callers fall back to getClosedPositions
   * when an older layer lacks it.
   */
  readonly getClosedPnlObservations?: () => Effect.Effect<
    ReadonlyArray<{
      readonly positionId: string;
      readonly poolAddress: string;
      readonly realizedPnlUsd: number | null;
    }>,
    Error
  >;
  readonly getClosedPositions: () => Effect.Effect<
    ReadonlyArray<{
      positionId: string;
      poolAddress: string;
      positionPubKey: string | null;
      depositedUsd: number;
      currentValueUsd: number;
      tokenXSymbol: string;
      tokenYSymbol: string;
      tokenXMint?: string | null | undefined;
      tokenYMint?: string | null | undefined;
      activeBinId: number;
      lowerBinId: number;
      upperBinId: number;
      timestamp: number;
      outOfRangeSince: number | null;
      oorCycleCount: number;
      lastFeeClaimAt: number;
      trailingStopThreshold: number | null;
      highestValueUsd: number | null;
      lastRebalanceAt: number;
      paperExitedAt: number | null;
      entrySignalTimestamp: number | null;
      entrySignalSnapshotId: number | null;
      entryPriceUsd: number | null;
      entryAmountXUsd: number | null;
      entryAmountYUsd: number | null;
      cumulativeFeesClaimedUsd: number;
      cumulativeRewardsClaimedUsd: number;
      closedAt: number | null;
      realizedPnlUsd: number | null;
      entrySolPriceUsd?: number | null;
      realizedPnlSol?: number | null;
      positionMode?: string | null;
      tpLadderJson?: string | null;
      invalidationStopPrice?: number | null;
      launchRunner?: boolean | null;
      launchRunnerSteps?: number | null;
      launchRunnerAnchorPrice?: number | null;
      valuationAnchorPriceUsd?: number | null;
      valuationAnchorBinId?: number | null;
      valuationAnchorValueUsd?: number | null;
      valuationAnchorQuotePriceUsd?: number | null;
      entryOverheadUsd?: number | null | undefined;
      settlementCloseSolProceedsUsd?: number | null | undefined;
      settlementDirectLegProceedsUsd?: number | null | undefined;
      settlementDirectLegAtomicsJson?: string | null | undefined;
      closePendingVerificationAt?: number | null | undefined;
    }>,
    Error
  >;
  /**
   * Newest-first realized-PnL entries for the rolling halt window (AX-PERF):
   * SQL-side equivalent of filtering `getClosedPositions()` to known
   * (finite, non-null) realizations for the active denomination, applying the
   * override baseline (`COALESCE(closed_at, paper_exited_at) > since`), then
   * taking the newest `limit`. Returns at most `limit` light entries instead
   * of materializing the whole closed ledger (~40 columns/row, unbounded).
   */
  readonly getRecentClosedRealizations: (input: {
    readonly limit: number;
    readonly useSol: boolean;
    readonly sinceClosedAtMs?: number | undefined;
  }) => Effect.Effect<
    ReadonlyArray<{
      readonly realizedPnlUsd: number | null;
      readonly realizedPnlSol: number | null;
      readonly closedAt: number | null;
    }>,
    Error
  >;
  /** SUM(realized_pnl_usd) over rows with closed_at >= dayStartMs. */
  readonly getDailyRealizedPnlSum: (dayStartMs: number) => Effect.Effect<number, Error>;
  /**
   * SUM(realized_pnl_usd) over every closed/paper-exited row with a finite
   * known figure. Read-only; optional so lightweight DbApi mocks keep working
   * (the harness read model falls back to summing getClosedPositions).
   */
  readonly getRealizedPnlTotal?: () => Effect.Effect<number, Error>;
  /**
   * Consistent position ledger snapshot (active + pending-close rows and the
   * closed-ledger realized totals) from ONE SQLite read transaction, so a
   * close committing mid-read can neither double-count nor vanish. Optional;
   * the harness read model falls back to separate reads when absent.
   */
  readonly readHarnessPositionSnapshot?: () => Effect.Effect<HarnessPositionSnapshot, Error>;
  /**
   * SUM(realized_pnl_sol) over rows with closed_at >= dayStartMs (SOL twin
   * of getDailyRealizedPnlSum, for the SOL daily baseline seed). Optional so
   * legacy mocks compile unchanged — an absent/failing read leaves the SOL
   * baseline unknown that day (fail-closed for the SOL gate, USD unchanged).
   */
  readonly getDailyRealizedPnlSumSol?:
    | ((dayStartMs: number) => Effect.Effect<number, Error>)
    | undefined;
  /** SUM(realized) over hot-window rows closed in [dayStartMs, +1d) (COALESCE
   *  of closed_at/paper_exited_at; NULL realized counts 0, as SQL SUM does). */
  readonly getHotWindowRealizedSumSince: (dayStartMs: number) => Effect.Effect<number, Error>;
  /**
   * Latest COALESCE(closed_at, paper_exited_at) among hot-window rows for
   * one pool closed at/after `sinceMs` with realized_pnl_usd < 0, or null.
   * Read at hot ENTER time, so settlement-actualized revisions count.
   * Optional so legacy mocks compile unchanged — an absent/failing read is
   * fail-open (no re-entry block).
   */
  readonly getLatestHotWindowLossCloseAt?: (
    poolAddress: string,
    sinceMs: number,
  ) => Effect.Effect<number | null, Error>;
  /** Count of CLOSED non-hot-window rows for one pool opened in
   *  [dayStartMs, +1d) — the closed half of the churn-guard daily entry
   *  count (hot-window positions are exempt from the churn guard). */
  readonly countPoolClosedEntriesOpenedOnDay: (
    poolAddress: string,
    dayStartMs: number,
  ) => Effect.Effect<number, Error>;
  /** SUM(realized_pnl_usd) over closed paper rows (position_pubkey IS NULL). */
  readonly getPaperClosedRealizedSum: () => Effect.Effect<number, Error>;
  /**
   * Snapshot rows WITHOUT bin-array parsing (AX-PERF): same scalar columns as
   * `getSnapshots`, but `binArray` is synthesized light (bins [], bounds =
   * active bin). For consumers that read only scalars (TVL velocity, depeg
   * drain, TA closes, drift anchors, volume spikes) — never for replay.
   */
  readonly getLightSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;
  /**
   * Price-anchor projection (R20): the OLDEST row in [startMs, endMs] plus the
   * newest `recentLimit` rows, deduplicated and ordered oldest-first. Price
   * drift and ~24h change only need the oldest anchor + newest row; W15 drain
   * needs the newest `lookback` rows. This replaces a full 26h light-snapshot
   * scan whose only consumers used those positions.
   */
  readonly getSnapshotPriceAnchors?: (
    poolAddress: string,
    startMs: number,
    endMs: number,
    recentLimit?: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;
  /** True when any snapshot for the pool in [sinceMs, untilMs] has its
   *  active bin inside [lowerBinId, upperBinId] (paper in-range observation). */
  readonly existsSnapshotInBinRange: (
    poolAddress: string,
    sinceMs: number,
    untilMs: number,
    lowerBinId: number,
    upperBinId: number,
  ) => Effect.Effect<boolean, Error>;
  /** Events for ONE position (position_id index), oldest first — the
   *  per-position projection of `getPositionEvents`. */
  readonly getPositionEventsByPosition: (positionId: string) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      poolAddress: string;
      positionPubKey: string | null;
      positionId: string | null;
      event: "ENTER" | "EXIT" | "EXIT_ATTEMPT" | "REBALANCE" | "CLAIM" | "COMPOUND";
      valueUsd: number | null;
      feesUsd: number | null;
      price: number | null;
      metadata: string | null;
      createdAt: number;
    }>,
    Error
  >;
  /** Narrow per-cycle position update (mark + accrued fees + OOR counters):
   *  writes only the columns `refreshPositionValue`/`trackPositionRange`
   *  mutate, instead of the 39-column `savePosition` upsert. */
  readonly updatePositionCycleState: (
    positionId: string,
    state: {
      readonly currentValueUsd: number;
      readonly highestValueUsd: number | null;
      readonly cumulativeFeesClaimedUsd: number;
      readonly outOfRangeSince: number | null;
      readonly oorCycleCount: number;
    },
  ) => Effect.Effect<void, Error>;
  /** True when a warning memory for the pool exists since `sinceMs` —
   *  SQL-side replacement for KNN-recalling warnings just to test existence. */
  readonly hasRecentPoolWarning: (
    poolAddress: string,
    sinceMs: number,
  ) => Effect.Effect<boolean, Error>;
  /**
   * Re-derive realized PnL for positions closed at/after `sinceMs` and report
   * ledger drift / missing rent provenance (the per-cycle runtime invariant;
   * see engine/pnl-audit.ts). Resolves null when the read itself failed —
   * distinguishable from a successful empty audit so the caller can RETAIN
   * its watermark and retry the same window next cycle instead of silently
   * skipping the failed window's closes. Never fails as an Effect. Optional
   * so existing DbApi test doubles stay valid; production DbLive provides it.
   */
  readonly auditRecentCloses?: (sinceMs: number) => Effect.Effect<PnlAudit | null, Error>;
  readonly savePositionEvent: (event: {
    id: string;
    poolAddress: string;
    positionPubKey: string | null;
    positionId: string | null;
    event: "ENTER" | "EXIT" | "EXIT_ATTEMPT" | "REBALANCE" | "CLAIM" | "COMPOUND";
    valueUsd: number | null;
    feesUsd: number | null;
    price: number | null;
    metadata?: JsonValue | null;
    createdAt: number;
  }) => Effect.Effect<void, Error>;
  readonly getPositionEvents: (
    poolAddress: string,
    limit?: number,
  ) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      poolAddress: string;
      positionPubKey: string | null;
      positionId: string | null;
      event: "ENTER" | "EXIT" | "EXIT_ATTEMPT" | "REBALANCE" | "CLAIM" | "COMPOUND";
      valueUsd: number | null;
      feesUsd: number | null;
      price: number | null;
      metadata: string | null;
      createdAt: number;
    }>,
    Error
  >;
  readonly getLatestSnapshotPrice: (poolAddress: string) => Effect.Effect<number | null, Error>;
  /**
   * Latest snapshot row for a pool (newest timestamp), or null when the
   * pool was never snapshotted. Optional so test mocks compile unchanged;
   * read-side consumers (CLI symbol enrichment) fall back gracefully when
   * an implementation omits it.
   */
  readonly getLatestSnapshot?: (poolAddress: string) => Effect.Effect<PoolSnapshot | null, Error>;
  /**
   * Latest snapshot row WITHOUT bin-array parsing (same scalar projection as
   * `getLightSnapshots`). The degraded exit context needs exactly one row and
   * only its scalars — reading the pool's full history or decoding a bin blob
   * on every failed-read cycle is wasted work. Optional so test doubles stay
   * valid; callers fall back to `getLatestSnapshot`/`getLightSnapshots`.
   */
  readonly getLatestLightSnapshot?: (
    poolAddress: string,
  ) => Effect.Effect<PoolSnapshot | null, Error>;
  readonly updatePositionValue: (
    positionId: string,
    currentValueUsd: number,
    highestValueUsd?: number,
  ) => Effect.Effect<void, Error>;
  readonly saveAudit: (record: {
    id: string;
    timestamp: number;
    cycleId: string;
    poolAddress: string;
    action: string;
    confidence: number;
    reasoning: string;
    metricsJson: string | null;
    riskResultJson: string | null;
    executed: boolean;
    paperTrading: boolean;
    txSignature: string | null;
    error: string | null;
    ruleIdsJson: string | null;
    policyVersion: string | null;
    positionId: string | null;
  }) => Effect.Effect<void, Error>;
  readonly getRecentAudit: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      timestamp: number;
      cycleId: string;
      poolAddress: string;
      action: string;
      confidence: number;
      reasoning: string;
      metricsJson: string | null;
      riskResultJson: string | null;
      executed: boolean;
      paperTrading: boolean;
      txSignature: string | null;
      error: string | null;
      ruleIdsJson: string | null;
      policyVersion: string | null;
      positionId: string | null;
    }>,
    Error
  >;
  readonly cacheBlacklist: (
    type: "deployer" | "token",
    values: ReadonlyArray<string>,
  ) => Effect.Effect<void, Error>;
  readonly isBlacklisted: (
    type: "deployer" | "token",
    value: string,
  ) => Effect.Effect<boolean, Error>;
  readonly insertMemory: (entry: {
    content: string;
    category: MemoryCategory;
    poolAddress?: string | undefined;
    outcome?: MemoryEntry["outcome"];
    pnlUsd?: number | undefined;
    confidence?: number | undefined;
  }) => Effect.Effect<void, Error>;
  readonly queryMemory: (
    queryText: string,
    topK: number,
    poolAddress?: string,
  ) => Effect.Effect<ReadonlyArray<MemoryEntry>, Error>;
  readonly pruneMemory: () => Effect.Effect<number, Error>;
  readonly saveSnapshot: (snapshot: PoolSnapshot) => Effect.Effect<void, Error>;
  readonly getSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<ReadonlyArray<PoolSnapshot>, Error>;
  readonly getSnapshotPools: () => Effect.Effect<ReadonlyArray<string>, Error>;
  readonly getSnapshotCount: (poolAddress: string) => Effect.Effect<number, Error>;
  /**
   * Persist one read-only Raydium observation in the isolated
   * `raydium_pool_snapshots` table (never `pool_snapshots`, which feeds
   * Meteora replay/strategy). Keys on (pool_address, timestamp).
   */
  readonly saveRaydiumSnapshot: (snapshot: RaydiumPoolSnapshot) => Effect.Effect<void, Error>;
  /** Latest persisted Raydium snapshot per pool, newest first (bounded by limit). */
  readonly getLatestRaydiumSnapshots: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<RaydiumPoolSnapshot>, Error>;
  /** Upsert one paper-only Raydium CLMM position row (isolated ledger). */
  readonly saveRaydiumPaperPosition: (
    position: RaydiumPaperPositionRecord,
  ) => Effect.Effect<void, Error>;
  /** All paper-only Raydium positions (open + closed), newest opened first. */
  readonly getRaydiumPaperPositions: () => Effect.Effect<
    ReadonlyArray<RaydiumPaperPositionRecord>,
    Error
  >;
  /** Upsert one paper-only Orca Whirlpool position row (isolated ledger). */
  readonly saveOrcaPaperPosition: (position: OrcaPaperPositionRecord) => Effect.Effect<void, Error>;
  /** All paper-only Orca positions (open + closed), newest opened first. */
  readonly getOrcaPaperPositions: () => Effect.Effect<
    ReadonlyArray<OrcaPaperPositionRecord>,
    Error
  >;
  /**
   * Delete pool snapshots (Meteora `pool_snapshots` AND isolated
   * `raydium_pool_snapshots`) older than the cutoff; returns total deleted.
   */
  readonly pruneSnapshots: (olderThanMs: number) => Effect.Effect<number, Error>;
  /** Delete audit decision rows older than the cutoff in bounded chunks. */
  readonly pruneAudit: (olderThanMs: number) => Effect.Effect<number, Error>;
  /** Delete signal_snapshots rows older than the cutoff in bounded chunks. */
  readonly pruneSignalSnapshots: (olderThanMs: number) => Effect.Effect<number, Error>;
  /** Periodic WAL checkpoint + optimize + incremental vacuum (auto_vacuum=2). */
  readonly runLifecycleMaintenance: () => Effect.Effect<void, Error>;
  /**
   * Persist one System One verdict row (fresh call OR cached verdict consumed
   * by ENTER/halve). Returns the inserted row id.
   */
  readonly saveSystemOneVerdict?: (record: SystemOneVerdictInput) => Effect.Effect<number, Error>;
  /** Stamp halve consumption on the saved sizing verdict row. */
  readonly updateSystemOneVerdictConsumption?: (input: {
    readonly verdictId: number;
    readonly halveApplied: boolean;
    readonly stressScore: number | null;
    readonly threshold: number | null;
  }) => Effect.Effect<number, Error>;
  /** Link the saved sizing verdict row to the executed position (and ladder pair). */
  readonly linkSystemOneVerdictsToPosition?: (input: {
    readonly verdictId: number;
    readonly positionId: string;
    readonly ladderPairId?: string | null | undefined;
  }) => Effect.Effect<number, Error>;
  /** Chunked retention pruning for systemone_verdicts (olderThanMs cutoff). */
  readonly pruneSystemOneVerdicts?: (
    olderThanMs: number,
    chunkSize?: number,
  ) => Effect.Effect<number, Error>;
  /** Retention pruning for durable System One budget reservations. */
  readonly pruneSystemOneBudgetReservations?: (olderThanMs: number) => Effect.Effect<number, Error>;
  /** Verdict rows since a cutoff, oldest first (report/status consumers). */
  readonly getSystemOneVerdicts?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<SystemOneVerdictRecord>, Error>;
  /** Fresh-call count + estimated spend since a cutoff (status summary). */
  readonly getSystemOneDailyStats?: (
    sinceMs: number,
  ) => Effect.Effect<{ readonly calls: number; readonly estimatedSpendUsd: number }, Error>;
  /** Durable pre-dispatch budget reservation keyed by provider request id. */
  readonly saveSystemOneBudgetReservation?: (
    record: SystemOneBudgetReservationInput,
  ) => Effect.Effect<void, Error>;
  /** Drop a reservation proven never to have reached the provider. */
  readonly deleteSystemOneBudgetReservation?: (requestId: string) => Effect.Effect<void, Error>;
  /** Reservation rows since a cutoff, oldest first (restart hydration). */
  readonly getSystemOneBudgetReservations?: (
    sinceMs: number,
  ) => Effect.Effect<ReadonlyArray<SystemOneBudgetReservationRecord>, Error>;
  /**
   * One-time price-scale backfill: rescale legacy raw (pricePerLamport)
   * `entry_price_usd` and `current_price` rows to real (pricePerToken) units
   * for the given pools, then mark the migration applied — ALL in a single
   * SQLite transaction so a crash mid-apply rolls back atomically and the
   * next startup retries from scratch (never double-scales). Returns the
   * number of position and snapshot rows rescaled. Optional so test mocks
   * compile unchanged.
   */
  readonly applyPriceScaleMigration?: (
    updates: ReadonlyArray<{ readonly poolAddress: string; readonly factor: number }>,
  ) => Effect.Effect<{ readonly positions: number; readonly snapshots: number }, Error>;
  readonly saveFeedback: (entry: {
    id: string;
    agentId: string;
    category: string;
    severity: string;
    summary: string;
    details: string | null;
    relatedFiles: ReadonlyArray<string>;
    contextJson: string;
    githubIssueNumber: number | null;
    githubIssueUrl: string | null;
    reportedAt: number;
    hash: string;
  }) => Effect.Effect<void, Error>;
  readonly getFeedbackByHash: (
    hash: string,
    agentId: string,
  ) => Effect.Effect<
    {
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    } | null,
    Error
  >;
  readonly getRecentFeedbackForAgent: (
    agentId: string,
    sinceMs: number,
  ) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    }>,
    Error
  >;
  readonly getLastFeedbackForAgent: (agentId: string) => Effect.Effect<
    {
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    } | null,
    Error
  >;
  readonly listFeedbackForAgent: (agentId: string) => Effect.Effect<
    ReadonlyArray<{
      id: string;
      agentId: string;
      category: string;
      severity: string;
      summary: string;
      details: string | null;
      relatedFiles: ReadonlyArray<string>;
      contextJson: string;
      githubIssueNumber: number | null;
      githubIssueUrl: string | null;
      reportedAt: number;
      hash: string;
    }>,
    Error
  >;
  readonly getMetadata: (key: string) => Effect.Effect<string | null, Error>;
  /** Batch metadata lookup by key prefix (single query, e.g. `config.%`). */
  readonly getMetadataByPrefix: (
    prefix: string,
  ) => Effect.Effect<ReadonlyMap<string, string>, Error>;
  readonly setMetadata: (key: string, value: string) => Effect.Effect<void, Error>;
  /** Delete a metadata row if present (used by `prism config unset`). */
  readonly deleteMetadata: (key: string) => Effect.Effect<void, Error>;
  readonly setMetadataBatch: (
    entries: ReadonlyArray<{ key: string; value: string }>,
  ) => Effect.Effect<void, Error>;

  // ─── External-harness proposal queue (DB-backed; CLI/MCP write, daemon reads) ───
  /** Enqueue with the same-pool rules: an approved proposal blocks re-propose
   *  (`approved_exists`); a new pending proposal replaces older pending ones
   *  for the pool; `maxQueueSize` caps non-expired pending+approved rows. */
  readonly insertProposal: (
    proposal: AgentProposal,
    maxQueueSize: number,
    staleMs?: number,
  ) => Effect.Effect<EnqueueProposalResult, Error>;
  readonly listProposals: (filter?: {
    readonly poolAddress?: string;
    readonly statuses?: ReadonlyArray<AgentProposal["status"]>;
    /** Read-only active-queue filter (SQL-side, never mutates expired rows). */
    readonly activeOnly?: { readonly now: number; readonly staleMs: number };
  }) => Effect.Effect<ReadonlyArray<AgentProposal>, Error>;
  readonly getProposal: (proposalId: string) => Effect.Effect<AgentProposal | null, Error>;
  /** Set status (+approved_at when approving). False when the id is unknown
   *  or (with `fromStatuses`) no longer in an expected state. */
  readonly setProposalStatus: (
    proposalId: string,
    status: "approved" | "rejected",
    fromStatuses?: ReadonlyArray<AgentProposal["status"]>,
  ) => Effect.Effect<boolean, Error>;
  /** Consume an applied proposal (executed) — row is deleted. */
  readonly deleteProposal: (proposalId: string) => Effect.Effect<void, Error>;
  /** Delete expired pending rows; approved rows past expiry are rejected (kept
   *  visible in `prism proposals` history until consumed/deleted manually). */
  readonly pruneProposals: (now: number, staleMs: number) => Effect.Effect<void, Error>;

  readonly saveFeeClaim: (claim: {
    id: string;
    poolAddress: string;
    positionPubkey: string;
    feeX: number;
    feeY: number;
    platformFeeX: number;
    platformFeeY: number;
    netFeeX: number;
    netFeeY: number;
    operatorFeeX?: number;
    operatorFeeY?: number;
    txSignature: string | null;
    feeTransferTxSignature: string | null;
    reportedToApi: boolean;
    createdAt: number;
  }) => Effect.Effect<void, Error>;

  readonly getUnreportedFeeClaims: () => Effect.Effect<
    ReadonlyArray<{
      id: string;
      poolAddress: string;
      positionPubkey: string;
      feeX: number;
      feeY: number;
      platformFeeX: number;
      platformFeeY: number;
      txSignature: string | null;
      feeTransferTxSignature: string | null;
      createdAt: number;
    }>,
    Error
  >;

  readonly markFeeClaimReported: (id: string) => Effect.Effect<void, Error>;

  readonly saveSignalSnapshot: (snapshot: SignalSnapshot) => Effect.Effect<number, Error>;
  readonly getSignalSnapshots: (
    poolAddress: string,
    startMs: number,
    endMs: number,
  ) => Effect.Effect<
    ReadonlyArray<
      SignalSnapshot & { outcomePnlUsd: number | null; outcomeRecordedAt: number | null }
    >,
    Error
  >;
  readonly recordSignalOutcome: (snapshotId: number, pnlUsd: number) => Effect.Effect<void, Error>;
  readonly getRecentOutcomes: (limit: number) => Effect.Effect<
    ReadonlyArray<{
      poolAddress: string;
      timestamp: number;
      feeIlRatio: number;
      volumeAuthenticity: number;
      binUtilization: number;
      tvlUsd: number;
      tvlVelocity: number;
      volatilityStddev: number;
      binStep: number;
      action: string;
      confidence: number;
      outcomePnlUsd: number | null;
      outcomeRecordedAt: number | null;
    }>,
    Error
  >;

  readonly getEvolvedThresholds: () => Effect.Effect<EvolvableThresholds | null, Error>;
  readonly saveEvolvedThresholds: (thresholds: EvolvableThresholds) => Effect.Effect<void, Error>;
  readonly getClosedPositionOutcomes: (
    limit: number,
  ) => Effect.Effect<ReadonlyArray<LaneOutcomeRecord>, Error>;

  readonly getSignalWeights: () => Effect.Effect<SignalWeights | null, Error>;
  readonly saveSignalWeights: (weights: SignalWeights) => Effect.Effect<void, Error>;

  readonly getPoolCooldown: (poolAddress: string) => Effect.Effect<PoolCooldown | null, Error>;
  readonly setPoolCooldown: (cooldown: PoolCooldown) => Effect.Effect<void, Error>;
  readonly clearPoolCooldown: (poolAddress: string) => Effect.Effect<void, Error>;

  readonly saveTokenCandidate: (candidate: TokenCandidateRecord) => Effect.Effect<void, Error>;
  readonly getTokenCandidate: (id: string) => Effect.Effect<TokenCandidateRecord | null, Error>;
  readonly listTokenCandidates: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<TokenCandidateRecord>, Error>;

  readonly saveExecutionOperation: (
    operation: ExecutionOperationRecord,
  ) => Effect.Effect<void, Error>;
  readonly getExecutionOperation: (
    id: string,
  ) => Effect.Effect<ExecutionOperationRecord | null, Error>;
  readonly listExecutionOperations: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<ExecutionOperationRecord>, Error>;

  readonly saveSettlementJob: (job: SettlementJobRecord) => Effect.Effect<void, Error>;
  readonly getSettlementJob: (id: string) => Effect.Effect<SettlementJobRecord | null, Error>;
  readonly listSettlementJobs: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<ReadonlyArray<SettlementJobRecord>, Error>;

  readonly saveSafetyPause: (pause: SafetyPauseRecord) => Effect.Effect<void, Error>;
  readonly getSafetyPause: (
    walletAddress: string,
    agentInstanceId: string,
  ) => Effect.Effect<SafetyPauseRecord | null, Error>;
  /**
   * Graceful shutdown hook: run `PRAGMA wal_checkpoint(TRUNCATE)` and close
   * the SQLite handle cleanly. Optional so test mocks stay valid.
   */
  readonly closeCleanly?: () => Effect.Effect<void, never>;
}

export class DbService extends Context.Service<DbService, DbApi>()("DbService") {}

// ─── Feedback Service ───────────────────────────────────────────────────────

export type FeedbackCategory = "friction" | "suggestion" | "observation" | "praise";
export type FeedbackSeverity = "low" | "medium" | "high";

export interface FeedbackContext {
  readonly prismVersion: string;
  readonly installMethod: string;
  readonly platform: string;
  readonly runtime: string;
  readonly nodeVersion?: string;
}

export interface AgentFeedback {
  readonly category: FeedbackCategory;
  readonly severity: FeedbackSeverity;
  readonly summary: string;
  readonly details?: string;
  readonly context?: FeedbackContext;
  readonly relatedFiles?: ReadonlyArray<string>;
}

export type FeedbackResult =
  | { kind: "rate_limited"; reason: string }
  | { kind: "opt_out" }
  | { kind: "local_only"; localId: string }
  | { kind: "cloud"; id: string; duplicate?: boolean }
  | { kind: "error"; error: string };

export interface FeedbackEntry {
  readonly id: string;
  readonly agentId: string;
  readonly category: FeedbackCategory;
  readonly severity: FeedbackSeverity;
  readonly summary: string;
  readonly details: string | null;
  readonly relatedFiles: ReadonlyArray<string>;
  readonly contextJson: string;
  readonly githubIssueNumber: number | null;
  readonly githubIssueUrl: string | null;
  readonly reportedAt: number;
  readonly hash: string;
}

export interface FeedbackApi {
  readonly submit: (feedback: AgentFeedback) => Effect.Effect<FeedbackResult, Error>;
  readonly list: () => Effect.Effect<ReadonlyArray<FeedbackEntry>, Error>;
  readonly listForAgent: (agentId: string) => Effect.Effect<ReadonlyArray<FeedbackEntry>, Error>;
  readonly getByHash: (hash: string) => Effect.Effect<FeedbackEntry | null, Error>;
  readonly setOptOut: (optOut: boolean) => Effect.Effect<void, Error>;
  readonly getOptOut: () => Effect.Effect<boolean, Error>;
}

export class FeedbackService extends Context.Service<FeedbackService, FeedbackApi>()(
  "FeedbackService",
) {}

// ─── Revenue Config Service ─────────────────────────────────────────────────

export interface RevenueConfig {
  readonly tier: string;
  readonly platformFeeRate: number;
  readonly revenueShareEnabled: boolean;
  readonly revenueShareOperatorPct: number;
  readonly feeWalletAddress: string;
}

export interface RevenueConfigApi {
  readonly getConfig: () => Effect.Effect<RevenueConfig, never>;
  readonly refreshConfig: () => Effect.Effect<RevenueConfig, never>;
}

export class RevenueConfigService extends Context.Service<RevenueConfigService, RevenueConfigApi>()(
  "RevenueConfigService",
) {}

// ─── Agent State Service (live snapshot for the read-only HTTP API) ────────

/** Structured conflict metadata for a rejected proposal enqueue. */
export interface ProposalConflict {
  readonly poolAddress: string;
  readonly existingProposalId?: string;
  readonly existingStatus?: AgentProposal["status"];
  readonly existingSource?: AgentProposal["source"];
  readonly existingSourceAgent?: string | null;
  readonly existingAction?: ActionType;
  readonly existingConfidence?: number;
  readonly existingProposedAt?: number;
  readonly existingExpiresAt?: number;
  readonly requestedSource?: AgentProposal["source"];
  readonly requestedSourceAgent?: string | null;
}

/** Result of attempting to enqueue an agent proposal into the DB queue. */
export type EnqueueProposalResult =
  | { readonly status: "enqueued" }
  | { readonly status: "replaced"; readonly replacedIds: ReadonlyArray<string> }
  | { readonly status: "exists" }
  | {
      readonly status: "rejected";
      readonly reason: "queue_full" | "approved_exists";
      /** Present on approved_exists: names the blocking human-approved row. */
      readonly conflict?: ProposalConflict;
    };

export interface AgentStateApi {
  readonly getSnapshot: () => Effect.Effect<PrismStateSnapshot, never>;
  readonly updateSnapshot: (patch: Partial<PrismStateSnapshot>) => Effect.Effect<void, never>;
  readonly setAgentPolicy: (patch: Partial<AgentPolicySnapshot>) => Effect.Effect<void, never>;
}

export class AgentStateService extends Context.Service<AgentStateService, AgentStateApi>()(
  "AgentStateService",
) {}

// ─── Alert Service (proactive Telegram push alerts) ─────────────────────────

export type AlertType =
  | "position_out_of_range"
  | "range_warning"
  | "exit_executed"
  | "risk_rejection"
  | "fee_milestone"
  | "stablecoin_depeg"
  | "liquidity_drain"
  | "il_dominance";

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
   * Send an alert to the user's linked Telegram via Prism Cloud. Applies
   * per-rule cooldowns (persisted in SQLite) and never fails: delivery errors
   * are logged and swallowed so a scan cycle is never blocked on alerts.
   */
  readonly sendAlert: (alert: EngineAlert) => Effect.Effect<void, never>;
  /**
   * Accumulate claimed fees (USD) and emit a fee_milestone alert each time the
   * running total crosses the next configured milestone. State is persisted.
   */
  readonly recordFeeClaim: (poolAddress: string, feeUsd: number) => Effect.Effect<void, never>;
}

export class AlertService extends Context.Service<AlertService, AlertApi>()("AlertService") {}

export class CopySignalService extends Context.Service<CopySignalService, CopySignalApi>()(
  "CopySignalService",
) {}

// ─── HTTP Status Server Service ──────────────────────────────────────────────

export interface HttpStatusServerApi {
  readonly start: () => Effect.Effect<void, Error>;
  readonly stop: () => Effect.Effect<void, Error>;
}

export class HttpStatusServerService extends Context.Service<
  HttpStatusServerService,
  HttpStatusServerApi
>()("HttpStatusServerService") {}
