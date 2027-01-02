import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type { DiscoverPoolsError } from "../errors.js";
import type { ExplorerPositionDetail, PoolPositionSlice } from "../explorer-service.js";
import type {
  BinArray,
  DirectLegAtomics,
  EntryDepositMode,
  EntrySingleSidedSide,
  EntryStrategySpec,
  FeeConversionLegResult,
  JsonValue,
  PoolState,
} from "../types.js";
import type { ClaimedReward } from "../rewards.js";
import type { ValuedBinUsd } from "../fee-capture.js";
import type { WashEvidence } from "../wash-forensics.js";
import type { RpcEndpointMetrics } from "../rpc-scale-resilience.js";
import type {
  AtaRentReclaimOptions,
  AtaRentReclaimResult,
  DiscoveredPool,
  PreparedSwap,
  SwapQuote,
  SwapRequest,
  SwapSimulation,
  SwapStatus,
  TokenMetadataHint,
  TokenPriceEvidence,
  WalletValuationSnapshot,
} from "./adapter-types.js";

export type {
  AtaRentReclaimOptions,
  AtaRentReclaimResult,
  DiscoveredPool,
  DiscoveredWindow,
  PreparedSwap,
  SwapQuote,
  SwapRequest,
  SwapSimulation,
  SwapStatus,
  TokenMetadataHint,
  TokenPriceEvidence,
  WalletValuationSnapshot,
} from "./adapter-types.js";
export type { FeeConversionLegResult } from "../types.js";

// ─── Adapter capabilities ────────────────────────────────────────────────────

/** Wallet balance/holdings plus on-chain position reads and valuation. */
export interface AdapterWalletPositionsApi {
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
   * semantics); idle-capital consumers catch it fail-open and treat the SPL
   * portion as 0 for the cycle (a known native-SOL balance still counts).
   * Native SOL is not included.
   */
  readonly getWalletHoldings: () => Effect.Effect<
    ReadonlyMap<string, { readonly amountAtomic: bigint; readonly decimals: number }>,
    Error
  >;

  readonly getNativeSolBalance: () => Effect.Effect<bigint, Error>;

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
    options?: { readonly bypassCache?: boolean },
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
   * Reclaim rent from empty SPL / Token-2022 ATAs owned by the wallet.
   * No-op in paper mode / walletless mode. Never books reclaimed rent into
   * trading PnL or loss halts (dedicated rent_reclaim audit/log events only).
   * Optional so legacy test doubles compile unchanged.
   */
  readonly reclaimAtaRent?: (
    options?: AtaRentReclaimOptions,
  ) => Effect.Effect<AtaRentReclaimResult, Error>;
}

/** Pool/binary-array reads, discovery, prefetch, and wash forensics. */
export interface AdapterMarketApi {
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

  /**
   * Share of the read pool's daily RPC allowance still unspent (`1` =
   * untouched, `0` = spent); `null` when no allowance is configured or a leg
   * is unlimited. Observation only — it never dispatches or charges. The scan
   * cycle reads it to stop NEW-pool evaluations once the remaining allowance
   * drops to `RPC_HELD_RESERVE_PCT`, so the reserve is left for held-position
   * reads. Optional so test mocks stay valid; absent reads as "no reserve".
   */
  readonly getRpcBudgetRemainingFraction?: () => number | null;

  /**
   * Per-endpoint read-path circuit-breaker and rotation metrics (redacted
   * URLs). Observation only — never dispatches. Optional so test mocks stay
   * valid; absent reads as "no RPC metrics".
   */
  readonly getRpcPoolMetrics?: () => ReadonlyArray<RpcEndpointMetrics>;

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

  readonly discoverPools: (
    scanOrdinal?: number,
  ) => Effect.Effect<ReadonlyArray<DiscoveredPool>, DiscoverPoolsError>;

  /** Wash forensics: one Helius enhanced-API call on the pool's recent txs →
   *  a wash evidence score (wallet concentration / burst density). Null on
   *  any fetch/parse failure or when the RPC host is not Helius (fail-open).
   *  Optional so legacy mocks compile unchanged; only called when
   *  config.launchWashForensicsEnabled is true. */
  readonly getPoolWashEvidence?: (poolAddress: string) => Effect.Effect<WashEvidence | null, never>;
}

/** Quote, build, simulate, submit, and confirm Jupiter swap legs. */
export interface AdapterSwapsApi {
  readonly swapUSDCForSOL: (
    minSolThreshold?: number,
    swapAmountUSDC?: number,
  ) => Effect.Effect<void, never>;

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
    onBroadcast?: (signature: string) => Effect.Effect<void, never>,
  ) => Effect.Effect<string, Error>;

  readonly quoteSwap?: (request: SwapRequest) => Effect.Effect<SwapQuote, Error>;

  readonly prepareSwap?: (quote: SwapQuote) => Effect.Effect<PreparedSwap, Error>;

  readonly simulateSwap?: (prepared: PreparedSwap) => Effect.Effect<SwapSimulation, Error>;

  readonly submitSwap?: (
    prepared: PreparedSwap,
    onBroadcast?: (signature: string) => Effect.Effect<void, Error>,
  ) => Effect.Effect<string, Error>;

  readonly getSwapStatus?: (signature: string) => Effect.Effect<SwapStatus, Error>;

  /**
   * Coherent blockhash-expiry proof from ONE RPC connection: the finalized
   * block height AND a history-searched signature status read on the same
   * provider, so a lagging pool member can never combine a caught-up height
   * with a stale `not_found` status. Used with a persisted
   * `lastValidBlockHeight` to prove a broadcast blockhash can no longer land.
   */
  readonly getBlockhashExpiryProof?: (signature: string) => Effect.Effect<
    {
      readonly finalizedBlockHeight: number;
      readonly signatureStatus: SwapStatus["state"];
    },
    Error
  >;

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

/** Forward-economics context for a live rebalance simulation. */
export interface RebalanceForwardContext {
  /** Conservative daily pool fees USD used to price forward capture. */
  readonly dailyFeesUsd: number;
  /** Pool TVL USD for the capped-concentration fallback share. */
  readonly poolTvlUsd: number;
  /** Rebalance dwell horizon in days. */
  readonly holdingDays: number;
  /** USD-valued bin reserves from the already-fetched cycle bin array. */
  readonly valuedBins?: ReadonlyArray<ValuedBinUsd> | null | undefined;
  /** Entry distribution shape for active-bin weighting. */
  readonly entryDistribution?: string | null | undefined;
  /** Position size override in USD; defaults to the on-chain position value. */
  readonly positionSizeUsd?: number | undefined;
  /** Rebalance transaction gas cost, USD. */
  readonly gasCostUsd?: number | undefined;
  /** Crystallized IL the range move would lock in, USD. */
  readonly crystallizedIlUsd?: number | undefined;
  /** Crystallization debit factor (0-2); defaults to 1. */
  readonly crystallizationFactor?: number | undefined;
}

/** Position lifecycle execution: enter, exit, simulate, and atomic rebalance. */
export interface AdapterExecutionApi {
  /**
   * Estimate the forward benefit of rebalancing `positionPubKey` into a new
   * range. Live mode runs the Meteora SDK's atomic-rebalance simulation against
   * the real on-chain position: `estimatedCostUsd` is the quoted bin-array/
   * bitmap rent (+ gas when supplied), and with `forwardContext` the
   * incremental forward fee capture (`forwardCapture(newRange) −
   * forwardCapture(currentRange)` over the dwell horizon) is priced net of
   * rent, gas and crystallized IL. `estimatedFeesUsd` is the position's real
   * PENDING (past, uncollected) fees — claim/fill telemetry only, never the
   * rebalance benefit. Paper mode has no on-chain position to simulate, so it
   * reports a pool-level heuristic (`source: "pool-heuristic"`).
   */
  readonly simulateRebalance: (
    poolAddress: string,
    positionPubKey: string,
    newLowerBinId: number,
    newUpperBinId: number,
    strategySpec?: EntryStrategySpec,
    forwardContext?: RebalanceForwardContext,
  ) => Effect.Effect<
    {
      /** Real pending (past, uncollected) claimable fees, USD — telemetry only. */
      estimatedFeesUsd: number;
      /** Incremental forward fee capture over the dwell horizon, USD. */
      forwardFeesUsd?: number | undefined;
      /** Rent + gas (and any supplied crystallization debit) costs, USD. */
      estimatedCostUsd: number;
      /** Forward net benefit; never derived from past pending fees. */
      netBenefitUsd: number;
      /** Crystallized IL debited from the net benefit, USD. */
      crystallizedIlDebitUsd?: number | undefined;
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
      /**
       * Durable intent hook invoked with the freshly generated position
       * pubkey BEFORE the entry transaction is broadcast, so a crash after
       * broadcast still reconciles the position with its real cost basis.
       */
      onPositionIntent?: (positionPubKey: string) => Effect.Effect<void, Error>;
    },
  ) => Effect.Effect<
    {
      positionPubKey: string;
      txSignature: string;
      depositMode: EntryDepositMode;
      amountXUsd: number;
      amountYUsd: number;
      /**
       * Execution-time active bin observed by the adapter when the entry was
       * built (fresher than the cycle's pool snapshot). Callers persist this
       * as the position's entry anchor so legacy single-sided re-clamping
       * never shrinks freshly opened bounds. Absent on legacy/paper mocks —
       * callers fall back to the cycle pool state.
       */
      activeBinId?: number | undefined;
      /**
       * Effective funded bounds actually opened on-chain (single-sided
       * deposits clamp to the active bin so empty bins are never rented).
       * Absent on legacy/paper mocks — callers re-derive from `depositMode`.
       */
      lowerBinId?: number | undefined;
      upperBinId?: number | undefined;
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
   * Count the DLMM bin-array accounts the supplied range needs that do not
   * exist on-chain yet — exactly the accounts `initializePositionAndAddLiquidityByStrategy`
   * would initialize (and whose rent-exempt reserve the entry would pay,
   * never refunded on close). One batched `getMultipleAccountsInfo` read.
   *
   * `known:false` means the read could not answer (bad range/address or RPC
   * failure) and the caller must NOT abort: only a CONFIRMED new array may
   * block an ENTER. Optional so legacy test doubles stay valid; absent reads
   * as unknown. EXIT/reclaim paths never consult this.
   */
  readonly countMissingBinArrays?: (
    poolAddress: string,
    lowerBinId: number,
    upperBinId: number,
  ) => Effect.Effect<
    {
      readonly known: boolean;
      readonly missingCount: number;
      readonly indices: readonly number[];
    },
    never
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
}

/** Fee/reward claims, conversion, and revenue reporting. */
export interface AdapterClaimsApi {
  readonly claimFees: (
    poolAddress: string,
    positionPubKey: string,
    platformFeeRate?: number,
    revenueShareEnabled?: boolean,
    revenueShareOperatorPct?: number,
    feeWalletAddress?: string,
    options?: {
      /** Durable intent hook called with the pending claim amounts before broadcast. */
      onFeeClaimIntent?: (input: {
        readonly feeX: number;
        readonly feeY: number;
      }) => Effect.Effect<void, Error>;
      /** Called immediately after submission, before confirmation. */
      onFeeClaimBroadcast?: (signature: string) => Effect.Effect<void, Error>;
    },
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
      /**
       * Destination-mint total ACTUALLY received, or null when any converted
       * leg's receipt could not be measured: pricing the measured subtotal as
       * complete understates proceeds and the engine would book the difference
       * as a conversion loss.
       */
      outputAtomic: bigint | null;
      outputUsd: number | null;
      txSignatures: ReadonlyArray<string>;
      /** Per-leg outcomes when the adapter reports them (new adapters). */
      legResults?: ReadonlyArray<FeeConversionLegResult>;
    },
    Error
  >;

  /**
   * Convert one previously-claimed fee token amount already sitting in the
   * wallet (from a failed earlier conversion) into the destination mint.
   * Used by the durable fee-conversion retry queue with bigint-exact atomic
   * amounts; the adapter's quote validation keeps the same Jupiter impact
   * bound as `convertClaimedFees`. Optional so legacy mocks compile unchanged.
   */
  readonly convertFeeTokenAmount?: (input: {
    readonly mint: string;
    readonly amountAtomic: bigint;
    readonly destination: "accumulate-quote" | "accumulate-sol";
    /** Called with the broadcast swap signature before output resolution. */
    readonly onBroadcast?: (signature: string) => Effect.Effect<void, never>;
  }) => Effect.Effect<
    {
      readonly mint: string;
      readonly amountAtomic: string;
      readonly destination: "accumulate-quote" | "accumulate-sol";
      readonly targetMint: string;
      readonly signature: string | null;
      readonly outputAtomic: bigint | null;
      readonly outputUsd: number | null;
    },
    Error
  >;

  /**
   * Confirmed output amount for an already-broadcast swap signature, used by
   * the fee-conversion retry queue to resolve a crashed broadcast without
   * re-selling the same tokens.
   */
  readonly getConfirmedSwapTokenOutput?: (
    signature: string,
    mint: string,
  ) => Effect.Effect<bigint | null, never>;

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
}

/** Token metadata, balances, prices, decimals, and mint authorities. */
export interface AdapterMetadataApi {
  /**
   * Hydrate the adapter token-metadata cache from already-fetched Meteora
   * Data API rows (`symbol` + `decimals`). Known mints then resolve through
   * the cache and skip DefiLlama/RPC single-mint metadata probes. Optional so
   * legacy test doubles stay valid; invalid entries are ignored fail-open.
   */
  readonly hydrateTokenMetadata?: (
    entries: ReadonlyArray<TokenMetadataHint>,
  ) => Effect.Effect<void, never>;

  readonly getTokenBalance: (mintAddress: string) => Effect.Effect<bigint, Error>;

  readonly getTokenPrices: (
    mints: ReadonlyArray<string>,
    opts?: { readonly useFallback?: boolean; readonly bypassCache?: boolean },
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
  /**
   * Cycle-top batched mint-authority prefetch: warms the same 1h authority
   * cache (and short failure negative cache) with one getMultipleAccountsInfo
   * per ≤100 mints instead of one single-account RPC per mint per pool.
   * Never fails; batch failures leave the per-mint path unchanged. Optional so
   * test doubles stay valid.
   */
  readonly prefetchMintAuthorities?: (
    mintAddresses: readonly string[],
  ) => Effect.Effect<void, never>;
}

export interface AdapterApi
  extends
    AdapterMarketApi,
    AdapterWalletPositionsApi,
    AdapterSwapsApi,
    AdapterExecutionApi,
    AdapterClaimsApi,
    AdapterMetadataApi {}

export class AdapterService extends Context.Service<AdapterService, AdapterApi>()(
  "AdapterService",
) {}
